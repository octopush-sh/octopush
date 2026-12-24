//! Provider and model registry with intelligent routing.
//!
//! Providers are loaded from `~/.octopush/providers.json`. If the file
//! doesn't exist, a set of built-in defaults (Anthropic, OpenAI, Ollama)
//! is used and persisted on first run.

use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

// ─── Models ───────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub name: String,
    pub api_base: String,
    /// Name of the env var holding the API key (e.g. `ANTHROPIC_API_KEY`).
    pub api_key_env: String,
    pub models: Vec<ModelInfo>,
    #[serde(default)]
    pub rate_limits: RateLimits,
    #[serde(default)]
    pub enabled: bool,

    /// Wire protocol the provider speaks: "anthropic" or "openai-compatible".
    /// "openai-compatible" covers OpenAI, DeepSeek, Ollama, and any
    /// self-hosted server (vllm, llama.cpp, LMStudio, etc.).
    #[serde(default = "default_protocol")]
    pub protocol: String,

    /// True for providers running on this machine (Ollama, self-hosted).
    /// Affects the UI: no API key field, base URL is editable.
    #[serde(default)]
    pub local: bool,

    /// Builtin model ids the user sends through this provider anyway
    /// (#1337): Settings › Models' "Send them to … instead" on an entry set
    /// aside for the builtin that ships the id. [`ProviderRouter::shadowed_by`]
    /// sets no listed id aside. The user's own choice: no load migration
    /// writes it, so it lasts. Additive: absent in older files, written only
    /// when set.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub routes_builtin_ids: Vec<String>,

    /// Ask Claude Code for uncompressed replies on the Claude CLI stages and
    /// Run sessions whose model this provider carries (#1363), for a proxy
    /// that cuts compressed ones. Settings › Models offers it only where
    /// [`asks_uncompressed_replies`] can honour it. Off by default; additive:
    /// absent in older files, written only when on.
    #[serde(default, skip_serializing_if = "is_false")]
    pub uncompressed_replies: bool,
}

fn default_protocol() -> String {
    "anthropic".into()
}

/// Whether `p` asks for uncompressed replies and can (#1363): the switch is
/// on, and `p` is an Anthropic-protocol provider off this Mac that is either
/// a gateway (any provider but the builtin `anthropic`) or the builtin with a
/// base URL override (`base_url_override`, Settings › Models). The same rule
/// decides where Settings › Models shows the switch (`ModelsPane.tsx`).
pub fn asks_uncompressed_replies(p: &ProviderConfig, base_url_override: Option<&str>) -> bool {
    let custom_base = base_url_override.is_some_and(|u| !u.trim().is_empty());
    p.uncompressed_replies && p.protocol == "anthropic" && !p.local && (p.name != "anthropic" || custom_base)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    /// Cost per million input tokens (USD).
    pub input_cost_per_m: f64,
    /// Cost per million output tokens (USD).
    pub output_cost_per_m: f64,
    /// Cost per million cache-read tokens (USD). 0 = not applicable.
    /// Anthropic: 10% of input cost. Others: 0.
    #[serde(default)]
    pub cache_read_cost_per_m: f64,
    /// Cost per million cache-creation tokens (USD). 0 = not applicable.
    /// Anthropic: 125% of input cost. Others: 0.
    #[serde(default)]
    pub cache_creation_cost_per_m: f64,
    pub max_context: u64,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default)]
    pub supports_tools: bool,
    /// Short curated labels shown next to the model name in the picker, e.g.
    /// "fastest", "largest", "reasoning". Static configuration today — the
    /// model picker UI rests on these to help users choose between options.
    #[serde(default)]
    pub tags: Vec<String>,
    /// The builtin model that replaces this one, e.g. Fable 5.1 → Fable 5.2.
    /// The Direct launcher offers the switch; nothing moves on its own.
    /// Builtin metadata, re-applied on every load ([`backfill_superseded_by`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    /// The most output tokens one request may ask the model for. Every
    /// request's `max_tokens` is clamped to it ([`clamp_output`]); `None` (a
    /// custom model without one, a local server) is sent as asked. Builtin
    /// metadata, re-applied on every load ([`backfill_max_output`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output: Option<u32>,
    /// Octopush has no price for this model (#1319 C3): one the user named
    /// in the connect panel for a provider that isn't local (a server given
    /// a key, off this Mac or on it), whose `$0` columns mean "not set", not
    /// free. [`crate::token_engine::prices_in`] reads it as no price, so the
    /// estimate shows it unpriced and the ledger books its tokens
    /// `'unpriced'`, out of every saving (VISION §3.2). Setting a price
    /// clears it (Settings › Models' model dialog, a LiteLLM refresh).
    /// Additive: absent in older files, so every model stored before keeps
    /// its price, a deliberate `$0` included; written only when set.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unpriced: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// `asked` output tokens bounded by `cap`, the model's
/// [`ModelInfo::max_output`]. No cap (or a zero one) leaves it as asked.
pub fn clamp_output(asked: u32, cap: Option<u32>) -> u32 {
    match cap {
        Some(cap) if cap > 0 => asked.min(cap),
        _ => asked,
    }
}

/// `model`'s output cap in the live catalog, if the catalog knows one.
pub fn model_max_output(model: &str) -> Option<u32> {
    crate::token_engine::catalog().and_then(|r| r.find_model(model).and_then(|(_, m)| m.max_output))
}

/// `asked` clamped to `model`'s output cap in the live catalog.
pub fn clamp_to_model_output(model: &str, asked: u32) -> u32 {
    clamp_output(asked, model_max_output(model))
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RateLimits {
    pub requests_per_minute: Option<u32>,
    pub tokens_per_minute: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "snake_case")]
pub enum TaskType {
    CodeReview,
    Architecture,
    QuickFix,
    Debugging,
    Documentation,
    Testing,
    Refactoring,
    General,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelSuggestion {
    pub model_id: String,
    pub provider: String,
    pub reason: String,
    pub estimated_cost_tier: CostTier,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "snake_case")]
pub enum CostTier {
    Low,
    Medium,
    High,
}

// ─── Router ───────────────────────────────────────────────────────

pub struct ProviderRouter {
    providers: HashMap<String, ProviderConfig>,
}

impl ProviderRouter {
    pub fn load() -> AppResult<Self> {
        let path = config_path();
        let providers = if path.exists() {
            let content = std::fs::read_to_string(&path)?;
            let mut list: Vec<ProviderConfig> = serde_json::from_str(&content)?;

            for p in &mut list {
                if p.protocol.is_empty() || p.protocol == "anthropic" {
                    match p.name.as_str() {
                        "openai" | "deepseek" => p.protocol = "openai-compatible".into(),
                        "ollama" => {
                            p.protocol = "openai-compatible".into();
                            p.local = true;
                        }
                        _ => {}
                    }
                }
            }

            let defaults = builtin_providers();

            // Migration: pre-Phase-8 shipped DeepSeek and Ollama as disabled.
            // If a provider is still in that initial state (matches the old
            // default shape), bring it up to the current default so users get
            // them without manually editing providers.json.
            for p in &mut list {
                if let Some(def) = defaults.get(&p.name) {
                    if p.name == "deepseek" && !p.enabled && p.models.len() == def.models.len() {
                        p.enabled = true;
                    }
                    if p.name == "ollama" && p.models.is_empty() {
                        p.enabled = true;
                        p.models = def.models.clone();
                        p.api_base = def.api_base.clone();
                    }
                }
            }

            // Migration: backfill `tags` on built-in models. Users who upgraded
            // from a pre-tags version have `"tags": []` written to disk and
            // serde happily preserves that empty vec, which would hide the
            // Recommended section + tag pills in the UI. For every on-disk
            // model whose id matches a built-in AND whose tags are empty,
            // copy the curated tags over.
            for p in &mut list {
                let Some(def) = defaults.get(&p.name) else { continue };
                for m in &mut p.models {
                    if m.tags.is_empty() {
                        if let Some(def_model) = def.models.iter().find(|x| x.id == m.id) {
                            m.tags = def_model.tags.clone();
                        }
                    }
                }
            }

            // Migration: backfill `cache_read_cost_per_m` / `cache_creation_cost_per_m`
            // for Anthropic models that were persisted before these fields were added.
            // A value of 0.0 on an Anthropic model means the field is missing — copy
            // it from the builtin definition so cost calculations are correct.
            for p in &mut list {
                let Some(def) = defaults.get(&p.name) else { continue };
                for m in &mut p.models {
                    if m.cache_read_cost_per_m == 0.0 && m.cache_creation_cost_per_m == 0.0 {
                        if let Some(def_model) = def.models.iter().find(|x| x.id == m.id) {
                            m.cache_read_cost_per_m = def_model.cache_read_cost_per_m;
                            m.cache_creation_cost_per_m = def_model.cache_creation_cost_per_m;
                        }
                    }
                }
            }

            // Migration: correct builtin prices earlier releases shipped wrong
            // (left untouched when the user has edited them).
            migrate_stale_builtin_prices(&mut list, &defaults);

            // Migration: builtins that shipped text-only and turned out to
            // take image input (GPT-6.1 Terra, #664).
            backfill_builtin_vision(&mut list);

            // Builtin metadata: which model replaces which (Fable 5.1 → 5.2).
            backfill_superseded_by(&mut list, &defaults);

            // Builtin metadata: each model's output cap (#1157).
            backfill_max_output(&mut list, &defaults);

            // Migration: backfill missing BUILTIN models into an existing
            // provider. The whole-provider append below only fires when the
            // provider is absent, so a pre-existing "anthropic" block would
            // never receive newly-shipped model ids (e.g. Opus 4.8, Sonnet 5,
            // Fable 5) — leaving them unpriced ($0) on upgraded installs. Append
            // any builtin model whose id isn't already present; on-disk prices
            // for models the user already has are left untouched (respecting
            // manual edits).
            for p in &mut list {
                let Some(def) = defaults.get(&p.name) else { continue };
                for (idx, def_model) in def.models.iter().enumerate() {
                    if !p.models.iter().any(|m| m.id == def_model.id) {
                        // Right after the builtin before it (already in the
                        // list: this loop adds them in order), wherever the
                        // user's list has that one; the first builtin leads.
                        // Ties between models (`opus`, `sonnet`, the lighter
                        // tier) go by the saved order, so a position counted
                        // from the top would move those defaults in a list
                        // that starts with anything else: Fable 5.1, which
                        // v0.4.89 to v0.4.118 saved first, or a model of the
                        // user's (#1854).
                        let before = idx.checked_sub(1).map(|i| &def.models[i].id);
                        let at = p.models.iter().position(|m| Some(&m.id) == before).map_or(0, |i| i + 1);
                        p.models.insert(at, def_model.clone());
                    }
                }
            }

            for (name, def) in &defaults {
                if !list.iter().any(|p| p.name == *name) {
                    list.push(def.clone());
                }
            }

            let snapshot: Vec<&ProviderConfig> = list.iter().collect();
            let _ = std::fs::write(&path, serde_json::to_string_pretty(&snapshot)?);

            list.into_iter().map(|p| (p.name.clone(), p)).collect()
        } else {
            let defaults = builtin_providers();
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let list: Vec<&ProviderConfig> = defaults.values().collect();
            let _ = std::fs::write(&path, serde_json::to_string_pretty(&list)?);
            defaults
        };
        Ok(Self { providers })
    }

    /// Construct a router directly from a map — for tests only.
    #[cfg(test)]
    pub(crate) fn from_map(providers: HashMap<String, ProviderConfig>) -> Self {
        Self { providers }
    }

    /// The provider named `name`, if the catalog has one.
    pub fn provider(&self, name: &str) -> Option<&ProviderConfig> {
        self.providers.get(name)
    }

    pub fn list_providers(&self) -> Vec<&ProviderConfig> {
        self.providers.values().collect()
    }

    pub fn list_models(&self) -> Vec<ModelWithProvider> {
        let mut out = Vec::new();
        for p in self.providers.values() {
            if !p.enabled {
                continue;
            }
            for m in &p.models {
                out.push(ModelWithProvider {
                    provider: p.name.clone(),
                    model: m.clone(),
                });
            }
        }
        out.sort_by(|a, b| a.model.input_cost_per_m.partial_cmp(&b.model.input_cost_per_m).unwrap());
        out
    }

    /// Providers in a deterministic lookup order, so an id two providers
    /// both expose always resolves to the same one: enabled before disabled,
    /// the user's own providers before the builtins (a custom gateway entry
    /// reflects what the user is actually billed), then by name. A builtin
    /// id is the exception: its builtin provider comes first
    /// ([`Self::first_match`]).
    fn providers_in_lookup_order(&self) -> Vec<&ProviderConfig> {
        let builtin = ["anthropic", "openai", "deepseek", "ollama"];
        let mut v: Vec<&ProviderConfig> = self.providers.values().collect();
        v.sort_by(|a, b| {
            (!a.enabled, builtin.contains(&a.name.as_str()), &a.name)
                .cmp(&(!b.enabled, builtin.contains(&b.name.as_str()), &b.name))
        });
        v
    }

    pub fn find_model(&self, model_id: &str) -> Option<(&ProviderConfig, &ModelInfo)> {
        // Exact match first; then retry against the normalized id so a dated
        // snapshot / Bedrock- or LiteLLM-prefixed / bracket-suffixed / Ollama-
        // tagged variant still resolves to its base catalog entry instead of
        // falling through to unpriced. Exact-match semantics either way.
        let order = self.providers_in_lookup_order();
        if let Some(hit) = self.first_match(&order, model_id) {
            return Some(hit);
        }
        let normalized = crate::token_engine::normalize_model_id(model_id);
        if normalized != model_id {
            return self.first_match(&order, &normalized);
        }
        None
    }

    /// The first entry in `order` listing `id`, ranking an entry that
    /// [`Self::shadowed_by`] sets aside after every other (#1337), so a
    /// builtin id resolves to its builtin provider and its price.
    fn first_match<'a>(&self, order: &[&'a ProviderConfig], id: &str) -> Option<(&'a ProviderConfig, &'a ModelInfo)> {
        let mut set_aside = None;
        for &p in order {
            for m in &p.models {
                if m.id != id {
                    continue;
                }
                if self.shadowed_by(p, m).is_none() {
                    return Some((p, m));
                }
                set_aside.get_or_insert((p, m));
            }
        }
        set_aside
    }

    /// The builtin provider whose model `m`, listed by `p`, would shadow:
    /// another provider than `p` that ships `m`'s id, is on and lists it.
    /// A custom provider stored before #1335 can list `gpt-4o`; ranked
    /// first, it took OpenAI's calls and kept its own price. Nothing on disk
    /// changes: such an entry is only looked up after the builtin, unless
    /// the user sends the id through `p` ([`ProviderConfig::routes_builtin_ids`],
    /// set from the entry's row in Settings › Models).
    pub fn shadowed_by(&self, p: &ProviderConfig, m: &ModelInfo) -> Option<&str> {
        let owner = self.builtin_rival(p, m)?;
        (!p.routes_builtin_ids.iter().any(|x| *x == m.id)).then_some(owner)
    }

    /// The builtin provider other than `p` that ships `m`'s id, is on and
    /// lists it, whether or not the user sends the id through `p`.
    fn builtin_rival(&self, p: &ProviderConfig, m: &ModelInfo) -> Option<&'static str> {
        let owner = builtin_owner(&m.id)?;
        let o = self.providers.get(owner).filter(|o| o.name != p.name && o.enabled)?;
        o.models.iter().any(|x| x.id == m.id).then_some(owner)
    }

    /// A provider other than `owner` whose entry under `model_id` is set
    /// aside for `owner`: where the user could send that id instead. First
    /// by name, so the answer is stable.
    pub fn set_aside_for(&self, owner: &str, model_id: &str) -> Option<&str> {
        let mut names: Vec<&str> = self
            .providers
            .values()
            .filter(|p| p.name != owner && p.enabled)
            .filter(|p| p.models.iter().any(|m| m.id == model_id && self.shadowed_by(p, m) == Some(owner)))
            .map(|p| p.name.as_str())
            .collect();
        names.sort_unstable();
        names.first().copied()
    }

    /// The provider named by a `provider/model` id prefix (LiteLLM style,
    /// e.g. `ollama/llama3`), if the catalog has one by that name.
    pub fn provider_for_prefix(&self, model_id: &str) -> Option<&ProviderConfig> {
        let (prefix, _) = model_id.split_once('/')?;
        self.providers.get(prefix)
    }

    pub fn suggest_model(&self, task: &TaskType) -> ModelSuggestion {
        let (tag, reason, estimated_cost_tier) = match task {
            TaskType::Architecture | TaskType::Debugging => {
                ("best reasoning", "Deep reasoning needed for complex analysis", CostTier::High)
            }
            TaskType::CodeReview | TaskType::Refactoring | TaskType::General => {
                ("balanced", "Fast, cost-effective for reviews and general work", CostTier::Medium)
            }
            TaskType::QuickFix | TaskType::Documentation | TaskType::Testing => {
                ("fast", "Simple task — minimize cost", CostTier::Low)
            }
        };
        ModelSuggestion {
            model_id: builtin_anthropic_model_tagged(tag),
            provider: "anthropic".into(),
            reason: reason.into(),
            estimated_cost_tier,
        }
    }
}

/// The first builtin Anthropic model carrying `tag`. The builtin list leads
/// with the current lineup, so this follows it when a new generation ships.
/// With no model so tagged it falls back to the first builtin Anthropic model,
/// never to a hardcoded id that can go stale. The built-in crews seed from it
/// too (`db::seed_builtin_pipelines`).
pub(crate) fn builtin_anthropic_model_tagged(tag: &str) -> String {
    builtin_model_tagged("anthropic", tag)
        .or_else(|| builtin_providers().get("anthropic").and_then(|p| p.models.first()).map(|m| m.id.clone()))
        .unwrap_or_default()
}

/// The first builtin model of `provider` carrying `tag`, in builtin order
/// (current lineup first); `None` when the provider has none so tagged, so
/// the caller picks its own fallback (`connection::lineup` goes on to
/// Settings › Models' tiers, then the user's pick).
pub(crate) fn builtin_model_tagged(provider: &str, tag: &str) -> Option<String> {
    let providers = builtin_providers();
    let models = providers.get(provider).map(|p| p.models.as_slice()).unwrap_or_default();
    models.iter().find(|m| m.tags.iter().any(|t| t == tag)).map(|m| m.id.clone())
}

/// Turn `name` on in a provider list, adding it from the builtins when the
/// list lacks it: what the genesis key field does before it stores a key
/// (`lib/providerKey.ts`), for the backend writer (`connect_env_key`).
/// `Ok(true)` when the list changed; an error when there is no such
/// provider anywhere.
pub fn enable_provider(list: &mut Vec<ProviderConfig>, name: &str) -> Result<bool, String> {
    if let Some(p) = list.iter_mut().find(|p| p.name == name) {
        let changed = !p.enabled;
        p.enabled = true;
        return Ok(changed);
    }
    let mut def = builtin_providers().remove(name).ok_or_else(|| format!("No provider named {name}."))?;
    def.enabled = true;
    list.push(def);
    Ok(true)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelWithProvider {
    pub provider: String,
    pub model: ModelInfo,
}

// ─── Defaults ─────────────────────────────────────────────────────

/// Where the provider catalog lives: `$OCTOPUSH_CONFIG_DIR/providers.json`
/// when that variable is set (non-empty), else `~/.octopush/providers.json`.
///
/// Under `cfg(test)` the real home is never used: a test either injects its
/// own directory for the current thread ([`TestConfigDir`]) or falls back to
/// a per-process temp directory, so no test reads or rewrites the owner's
/// catalog.
pub(crate) fn config_path() -> PathBuf {
    config_dir().join("providers.json")
}

#[cfg(not(test))]
fn config_dir() -> PathBuf {
    config_dir_from(std::env::var_os("OCTOPUSH_CONFIG_DIR"), dirs::home_dir())
}

#[cfg(test)]
fn config_dir() -> PathBuf {
    TEST_CONFIG_DIR.with(|d| d.borrow().clone()).unwrap_or_else(|| {
        std::env::temp_dir().join(format!("octopush-test-config-{}", std::process::id()))
    })
}

/// `OCTOPUSH_CONFIG_DIR` (when set and non-empty) wins over `~/.octopush`.
pub(crate) fn config_dir_from(env_dir: Option<std::ffi::OsString>, home: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = env_dir.filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    home.unwrap_or_else(|| PathBuf::from(".")).join(".octopush")
}

#[cfg(test)]
thread_local! {
    static TEST_CONFIG_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Test guard: points this thread's [`config_path`] at a fresh temp
/// directory for its lifetime, then restores the previous one.
#[cfg(test)]
pub(crate) struct TestConfigDir {
    dir: tempfile::TempDir,
    prev: Option<PathBuf>,
}

#[cfg(test)]
impl TestConfigDir {
    pub(crate) fn new() -> Self {
        let dir = tempfile::TempDir::new().expect("temp config dir");
        let prev = TEST_CONFIG_DIR.with(|d| d.replace(Some(dir.path().to_path_buf())));
        Self { dir, prev }
    }

    pub(crate) fn path(&self) -> &std::path::Path {
        self.dir.path()
    }
}

#[cfg(test)]
impl Drop for TestConfigDir {
    fn drop(&mut self) {
        let prev = self.prev.take();
        TEST_CONFIG_DIR.with(|d| *d.borrow_mut() = prev);
    }
}

/// Default providers as a list (for "reset to defaults" in the UI).
pub fn default_providers_list() -> Vec<ProviderConfig> {
    builtin_providers().into_values().collect()
}

/// Write the provider catalog to `~/.octopush/providers.json` (pretty JSON).
pub fn write_providers(list: &[ProviderConfig]) -> AppResult<()> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(list)?)?;
    Ok(())
}

/// Validate a provider list before persisting. Returns Err(message) on the
/// first problem found.
pub fn validate_providers(list: &[ProviderConfig]) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for p in list {
        let name = p.name.trim();
        if name.is_empty() {
            return Err("Provider name cannot be empty".into());
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(format!("Duplicate provider name: {name}"));
        }
        if p.protocol != "anthropic" && p.protocol != "openai-compatible" {
            return Err(format!("Provider {name}: protocol must be 'anthropic' or 'openai-compatible'"));
        }
        if !p.local && p.api_base.trim().is_empty() {
            return Err(format!("Provider {name}: base URL is required"));
        }
        let mut model_ids = std::collections::HashSet::new();
        for m in &p.models {
            if m.id.trim().is_empty() {
                return Err(format!("Provider {name}: a model id is empty"));
            }
            if !model_ids.insert(m.id.trim().to_lowercase()) {
                return Err(format!("Provider {name}: duplicate model id {}", m.id));
            }
        }
    }
    Ok(())
}

/// The builtin provider that ships a model with exactly this id, if any.
pub(crate) fn builtin_owner(model_id: &str) -> Option<&'static str> {
    static OWNERS: std::sync::OnceLock<HashMap<String, String>> = std::sync::OnceLock::new();
    let owners = OWNERS.get_or_init(|| {
        let mut map = HashMap::new();
        for (name, p) in builtin_providers() {
            for m in p.models {
                map.insert(m.id, name.clone());
            }
        }
        map
    });
    owners.get(model_id).map(String::as_str)
}

/// Settings may not add a model under an id a builtin provider other than
/// its own ships (ids compared trimmed, without case): it would take that
/// provider's calls and prices (#1337). An entry `prev` already holds under
/// the same provider and id is kept as it was stored, so a catalog saved
/// before #1335 still saves; [`ProviderRouter::shadowed_by`] sets it aside
/// at lookup instead. Pure.
pub fn refuse_new_builtin_duplicates(prev: &[ProviderConfig], next: &[ProviderConfig]) -> Result<(), String> {
    let mut builtins: Vec<ProviderConfig> = builtin_providers().into_values().collect();
    builtins.sort_by(|a, b| a.name.cmp(&b.name));
    for p in next {
        for m in &p.models {
            let id = m.id.trim();
            let Some(owner) = builtins
                .iter()
                .find(|b| b.name != p.name && b.models.iter().any(|x| x.id.eq_ignore_ascii_case(id)))
            else {
                continue;
            };
            let stored = prev.iter().any(|q| q.name == p.name && q.models.iter().any(|x| x.id == m.id));
            if !stored {
                return Err(format!(
                    "Octopush already has a model named {id}, from {}, and a second by that name would take its calls.",
                    owner.name
                ));
            }
        }
    }
    Ok(())
}

/// Builtin prices earlier releases shipped wrong and wrote to users'
/// `providers.json`: `(model id, [input, output, cache read, cache write])`
/// per million tokens. On load, an on-disk model still carrying exactly one
/// of these is reset to the current builtin price; any other value is a
/// user edit (or a LiteLLM refresh) and is left alone.
pub(crate) const STALE_BUILTIN_PRICES: &[(&str, [f64; 4])] = &[
    // Opus 4.6 was priced like Opus 4.1 ($15/$75); it is $5/$25.
    ("claude-opus-4-6", [15.0, 75.0, 1.5, 18.75]),
    // …and the shape the cache backfill can leave: stale input/output with
    // the current cache prices.
    ("claude-opus-4-6", [15.0, 75.0, 0.5, 6.25]),
    // Sonnet 5 was priced like Sonnet 4.6 ($3/$15); it is $2/$10.
    ("claude-sonnet-5", [3.0, 15.0, 0.3, 3.75]),
    ("claude-sonnet-5", [3.0, 15.0, 0.2, 2.5]),
    // GPT-4o and GPT-4o mini shipped with cached input at $0; it is billed.
    ("gpt-4o", [2.5, 10.0, 0.0, 0.0]),
    ("gpt-4o-mini", [0.15, 0.6, 0.0, 0.0]),
    // GPT-6.1 Terra shipped (beta) with cache writes at the input price; they
    // are $1.25 for the default 30-minute retention.
    ("gpt-6.1-terra", [1.0, 5.0, 0.05, 1.0]),
];

/// Reset models whose on-disk price is a known-stale builtin default (see
/// [`STALE_BUILTIN_PRICES`]) to the current builtin price — on any provider,
/// builtin or custom (a custom gateway provider may have copied the old
/// default). Returns how many models changed.
pub(crate) fn migrate_stale_builtin_prices(
    list: &mut [ProviderConfig],
    defaults: &HashMap<String, ProviderConfig>,
) -> usize {
    let same = |a: f64, b: f64| (a - b).abs() < 1e-9;
    let current = |id: &str| -> Option<ModelInfo> {
        let mut names: Vec<&String> = defaults.keys().collect();
        names.sort();
        names.into_iter().find_map(|n| defaults[n].models.iter().find(|x| x.id == id).cloned())
    };
    let mut n = 0;
    for p in list.iter_mut() {
        for m in &mut p.models {
            let on_disk = [m.input_cost_per_m, m.output_cost_per_m, m.cache_read_cost_per_m, m.cache_creation_cost_per_m];
            let is_stale = STALE_BUILTIN_PRICES
                .iter()
                .any(|(id, stale)| *id == m.id && on_disk.iter().zip(stale.iter()).all(|(a, b)| same(*a, *b)));
            if !is_stale {
                continue;
            }
            if let Some(d) = current(&m.id) {
                m.input_cost_per_m = d.input_cost_per_m;
                m.output_cost_per_m = d.output_cost_per_m;
                m.cache_read_cost_per_m = d.cache_read_cost_per_m;
                m.cache_creation_cost_per_m = d.cache_creation_cost_per_m;
                n += 1;
            }
        }
    }
    n
}

/// Builtin models an earlier release saved with `supports_vision: false`
/// that do take image input, as `(provider, model id)`. GPT-6.1 Terra shipped
/// text-only in #664; OpenAI's model page lists image input.
pub(crate) const VISION_BACKFILL: &[(&str, &str)] = &[("openai", "gpt-6.1-terra")];

/// Turn `supports_vision` on for a saved [`VISION_BACKFILL`] entry. Only
/// that flag changes, so prices, tags, context and display name the user
/// edited stay as saved; the Models dialog has no vision toggle, so this
/// never overrides a user choice. Returns how many models changed.
pub(crate) fn backfill_builtin_vision(list: &mut [ProviderConfig]) -> usize {
    let mut n = 0;
    for p in list.iter_mut() {
        for m in &mut p.models {
            if !m.supports_vision && VISION_BACKFILL.iter().any(|(prov, id)| *prov == p.name && *id == m.id) {
                m.supports_vision = true;
                n += 1;
            }
        }
    }
    n
}

/// Copy `superseded_by` from the builtins onto the saved models of the same
/// provider and id. It is builtin metadata the user can't edit, so the
/// builtin value always wins (a file written before the field existed has
/// none). Returns how many models changed.
pub(crate) fn backfill_superseded_by(list: &mut [ProviderConfig], defaults: &HashMap<String, ProviderConfig>) -> usize {
    let mut n = 0;
    for p in list.iter_mut() {
        let Some(def) = defaults.get(&p.name) else { continue };
        for m in &mut p.models {
            let builtin = def.models.iter().find(|x| x.id == m.id).and_then(|x| x.superseded_by.clone());
            if m.superseded_by != builtin {
                m.superseded_by = builtin;
                n += 1;
            }
        }
    }
    n
}

/// Copy `max_output` from the builtins onto the saved models of the same
/// provider and id. No setting edits it, so a builtin cap always wins (a file
/// written before the field existed has none); a model the builtins give no
/// cap keeps whatever it has. Returns how many models changed.
pub(crate) fn backfill_max_output(list: &mut [ProviderConfig], defaults: &HashMap<String, ProviderConfig>) -> usize {
    let mut n = 0;
    for p in list.iter_mut() {
        let Some(def) = defaults.get(&p.name) else { continue };
        for m in &mut p.models {
            let builtin = def.models.iter().find(|x| x.id == m.id).and_then(|x| x.max_output);
            if builtin.is_some() && m.max_output != builtin {
                m.max_output = builtin;
                n += 1;
            }
        }
    }
    n
}

pub(crate) fn builtin_providers() -> HashMap<String, ProviderConfig> {
    let mut map = HashMap::new();

    map.insert(
        "anthropic".into(),
        ProviderConfig {
            name: "anthropic".into(),
            api_base: "https://api.anthropic.com".into(),
            api_key_env: "ANTHROPIC_API_KEY".into(),
            models: vec![
                // Current lineup (platform.claude.com model overview, fetched
                // 2026-10-29): 1M-token context, 128K max output. Prices must
                // match `token_engine::builtin_prices`. Fable 5.2: pricing page
                // fetched 2026-11-09. Mythos 5.2 is priced there but not listed
                // here (limited availability). Output caps: 128K for the
                // current lineup and Opus 4.6, 64K for Sonnet 4.6 and Haiku
                // 4.5; the other previous models keep 64K, the most Talk and
                // Direct ever ask for, so the clamp never lowers what they ran with.
                ModelInfo {
                    id: "claude-fable-5-2".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Fable 5.2".into(),
                    input_cost_per_m: 8.0,
                    output_cost_per_m: 40.0,
                    cache_read_cost_per_m: 0.20,
                    cache_creation_cost_per_m: 10.0,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["most capable".into(), "largest ctx".into()],
                },
                ModelInfo {
                    id: "claude-opus-5-5".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Opus 5.5".into(),
                    input_cost_per_m: 4.0,
                    output_cost_per_m: 20.0,
                    cache_read_cost_per_m: 0.20,
                    cache_creation_cost_per_m: 5.0,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["best reasoning".into(), "largest ctx".into()],
                },
                // Opus 5.6 and Sonnet 5.6 (models overview and pricing page,
                // checked 2026-12-23): 1M context, 128K max output. Each sits
                // right after its 5.5, here and in a saved catalog that gains
                // it (`load`), with the same tags and price. Task types,
                // helpers and seeded crews take the first builtin with a tag;
                // an `opus` / `sonnet` sub-agent and the crew report's lighter
                // tier compare prices in the saved catalog and take the first
                // on a tie. So all of them stay on 5.5 until the owner moves
                // them (#1854), except the last two where the user's own
                // price edit breaks the tie.
                ModelInfo {
                    id: "claude-opus-5-6".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Opus 5.6".into(),
                    input_cost_per_m: 4.0,
                    output_cost_per_m: 20.0,
                    cache_read_cost_per_m: 0.20,
                    cache_creation_cost_per_m: 5.0,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["best reasoning".into(), "largest ctx".into()],
                },
                ModelInfo {
                    id: "claude-sonnet-5-5".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Sonnet 5.5".into(),
                    input_cost_per_m: 2.0,
                    output_cost_per_m: 10.0,
                    cache_read_cost_per_m: 0.10,
                    cache_creation_cost_per_m: 2.50,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["balanced".into(), "coding".into()],
                },
                ModelInfo {
                    id: "claude-sonnet-5-6".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Sonnet 5.6".into(),
                    input_cost_per_m: 2.0,
                    output_cost_per_m: 10.0,
                    cache_read_cost_per_m: 0.10,
                    cache_creation_cost_per_m: 2.50,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["balanced".into(), "coding".into()],
                },
                ModelInfo {
                    // Priced at its <=100K-token prompt tier here; the
                    // per-request paths apply the >100K tier
                    // (`token_engine::request_prices`).
                    id: "claude-haiku-5-5".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Haiku 5.5".into(),
                    input_cost_per_m: 0.10,
                    output_cost_per_m: 0.50,
                    cache_read_cost_per_m: 0.01,
                    cache_creation_cost_per_m: 0.125,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["fast".into(), "cheap".into()],
                },
                ModelInfo {
                    id: "claude-fable-5-1".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    // Same prices × 0.8 on every column (token_engine).
                    superseded_by: Some("claude-fable-5-2".into()),
                    display_name: "Claude Fable 5.1".into(),
                    input_cost_per_m: 10.0,
                    output_cost_per_m: 50.0,
                    cache_read_cost_per_m: 0.25,
                    cache_creation_cost_per_m: 12.50,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["most capable".into(), "largest ctx".into()],
                },
                ModelInfo {
                    id: "claude-fable-5".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Fable 5".into(),
                    input_cost_per_m: 10.0,
                    output_cost_per_m: 50.0,
                    cache_read_cost_per_m: 10.0 * 0.10,    // $1.00 / M
                    cache_creation_cost_per_m: 10.0 * 1.25, // $12.50 / M
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["most capable".into(), "largest ctx".into()],
                },
                ModelInfo {
                    id: "claude-opus-4-8".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Opus 4.8".into(),
                    input_cost_per_m: 5.0,
                    output_cost_per_m: 25.0,
                    cache_read_cost_per_m: 5.0 * 0.10,    // $0.50 / M
                    cache_creation_cost_per_m: 5.0 * 1.25, // $6.25 / M
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["best reasoning".into(), "largest ctx".into()],
                },
                ModelInfo {
                    id: "claude-sonnet-5".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Sonnet 5".into(),
                    input_cost_per_m: 2.0,
                    output_cost_per_m: 10.0,
                    cache_read_cost_per_m: 0.20,
                    cache_creation_cost_per_m: 2.50,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["balanced".into(), "coding".into()],
                },
                ModelInfo {
                    id: "claude-haiku-4-5".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Haiku 4.5".into(),
                    input_cost_per_m: 1.0,
                    output_cost_per_m: 5.0,
                    cache_read_cost_per_m: 1.0 * 0.10,    // $0.10 / M
                    cache_creation_cost_per_m: 1.0 * 1.25, // $1.25 / M
                    max_context: 200_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["fast".into(), "cheap".into()],
                },
                // ── Legacy ids retained so historical runs still price correctly ──
                ModelInfo {
                    id: "claude-opus-4-6".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Opus 4.6".into(),
                    input_cost_per_m: 5.0,
                    output_cost_per_m: 25.0,
                    cache_read_cost_per_m: 0.50,
                    cache_creation_cost_per_m: 6.25,
                    max_context: 1_000_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec![],
                },
                ModelInfo {
                    id: "claude-sonnet-4-6".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Claude Sonnet 4.6".into(),
                    input_cost_per_m: 3.0,
                    output_cost_per_m: 15.0,
                    cache_read_cost_per_m: 3.0 * 0.10,    // $0.30 / M
                    cache_creation_cost_per_m: 3.0 * 1.25, // $3.75 / M
                    max_context: 200_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec![],
                },
            ],
            rate_limits: RateLimits {
                requests_per_minute: Some(50),
                tokens_per_minute: Some(80_000),
            },
            enabled: true,
            protocol: "anthropic".into(),
            local: false,
            routes_builtin_ids: Vec::new(),
            uncompressed_replies: false,
        },
    );

    map.insert(
        "openai".into(),
        ProviderConfig {
            name: "openai".into(),
            api_base: "https://api.openai.com/v1".into(),
            api_key_env: "OPENAI_API_KEY".into(),
            models: vec![
                // OpenAI model and pricing pages (fetched 2026-11-17):
                // 1,050,000-token context, 128,000 max output, short-context
                // prices. Prices must match `token_engine::builtin_prices`.
                // The per-request paths apply the >272K-input-token tier
                // (`token_engine::request_prices`).
                ModelInfo {
                    id: "gpt-6.2-astra".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "GPT-6.2 Astra".into(),
                    input_cost_per_m: 8.0,
                    output_cost_per_m: 40.0,
                    cache_read_cost_per_m: 0.40,
                    cache_creation_cost_per_m: 10.0,
                    max_context: 1_050_000,
                    supports_vision: false,
                    supports_tools: true,
                    tags: vec!["most capable".into()],
                },
                ModelInfo {
                    id: "gpt-6.2-sol".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "GPT-6.2 Sol".into(),
                    input_cost_per_m: 2.0,
                    output_cost_per_m: 10.0,
                    cache_read_cost_per_m: 0.10,
                    cache_creation_cost_per_m: 2.50,
                    max_context: 1_050_000,
                    supports_vision: false,
                    supports_tools: true,
                    tags: vec!["coding".into()],
                },
                // Codex's default since 0.177.3. Prices: its model page, as
                // quoted in #1646; they must match `token_engine::builtin_prices`.
                // Untagged, so the OpenAI default and crew picks don't move.
                ModelInfo {
                    id: "gpt-6.3-astra".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "GPT-6.3 Astra".into(),
                    input_cost_per_m: 8.0,
                    output_cost_per_m: 40.0,
                    cache_read_cost_per_m: 0.40,
                    cache_creation_cost_per_m: 10.0,
                    max_context: 1_050_000,
                    supports_vision: false,
                    supports_tools: true,
                    tags: Vec::new(),
                },
                // OpenAI model page (fetched 2026-11-10): 1,050,000-token
                // context, image input, cached input $0.05, 30-minute cache
                // writes $1.25. Prices must match `token_engine::builtin_prices`.
                ModelInfo {
                    id: "gpt-6.1-terra".into(),
                    max_output: Some(128_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "GPT-6.1 Terra".into(),
                    input_cost_per_m: 1.0,
                    output_cost_per_m: 5.0,
                    cache_read_cost_per_m: 0.05,
                    cache_creation_cost_per_m: 1.25,
                    max_context: 1_050_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["balanced".into()],
                },
                // GPT-4o and GPT-4o mini take at most 16,384 output tokens.
                ModelInfo {
                    id: "gpt-4o".into(),
                    max_output: Some(16_384),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "GPT-4o".into(),
                    input_cost_per_m: 2.50,
                    output_cost_per_m: 10.0,
                    // OpenAI bills cached input at its own rate and has no
                    // cache-write line: writes cost the input price.
                    cache_read_cost_per_m: 1.25,
                    cache_creation_cost_per_m: 2.50,
                    max_context: 128_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["balanced".into(), "vision".into()],
                },
                ModelInfo {
                    id: "gpt-4o-mini".into(),
                    max_output: Some(16_384),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "GPT-4o mini".into(),
                    input_cost_per_m: 0.15,
                    output_cost_per_m: 0.60,
                    cache_read_cost_per_m: 0.075,
                    cache_creation_cost_per_m: 0.15,
                    max_context: 128_000,
                    supports_vision: true,
                    supports_tools: true,
                    tags: vec!["fast".into(), "cheap".into()],
                },
            ],
            rate_limits: RateLimits::default(),
            enabled: true,
            protocol: "openai-compatible".into(),
            local: false,
            routes_builtin_ids: Vec::new(),
            uncompressed_replies: false,
        },
    );

    map.insert(
        "deepseek".into(),
        ProviderConfig {
            name: "deepseek".into(),
            api_base: "https://api.deepseek.com/v1".into(),
            api_key_env: "DEEPSEEK_API_KEY".into(),
            models: vec![
                // Output caps: 8K for Chat, 64K for Reasoner.
                ModelInfo {
                    id: "deepseek-chat".into(),
                    max_output: Some(8_192),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "DeepSeek Chat".into(),
                    input_cost_per_m: 0.14,
                    output_cost_per_m: 0.28,
                    cache_read_cost_per_m: 0.0,
                    cache_creation_cost_per_m: 0.0,
                    max_context: 64_000,
                    supports_vision: false,
                    supports_tools: true,
                    tags: vec!["cheapest cloud".into()],
                },
                ModelInfo {
                    id: "deepseek-reasoner".into(),
                    max_output: Some(64_000),
                    unpriced: false,
                    superseded_by: None,
                    display_name: "DeepSeek Reasoner".into(),
                    input_cost_per_m: 0.55,
                    output_cost_per_m: 2.19,
                    cache_read_cost_per_m: 0.0,
                    cache_creation_cost_per_m: 0.0,
                    max_context: 64_000,
                    supports_vision: false,
                    supports_tools: false,
                    tags: vec!["reasoning".into(), "cheap".into()],
                },
            ],
            rate_limits: RateLimits::default(),
            enabled: true,
            protocol: "openai-compatible".into(),
            local: false,
            routes_builtin_ids: Vec::new(),
            uncompressed_replies: false,
        },
    );

    map.insert(
        "ollama".into(),
        ProviderConfig {
            name: "ollama".into(),
            api_base: "http://localhost:11434/v1".into(),
            api_key_env: String::new(),
            models: vec![
                // No output cap: the local server bounds a reply by the
                // model's context and doesn't refuse a larger `max_tokens`.
                ModelInfo {
                    id: "llama3.3".into(),
                    max_output: None,
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Llama 3.3".into(),
                    input_cost_per_m: 0.0,
                    output_cost_per_m: 0.0,
                    cache_read_cost_per_m: 0.0,
                    cache_creation_cost_per_m: 0.0,
                    max_context: 128_000,
                    supports_vision: false,
                    supports_tools: true,
                    tags: vec!["local".into(), "free".into()],
                },
                ModelInfo {
                    id: "qwen2.5-coder".into(),
                    max_output: None,
                    unpriced: false,
                    superseded_by: None,
                    display_name: "Qwen 2.5 Coder".into(),
                    input_cost_per_m: 0.0,
                    output_cost_per_m: 0.0,
                    cache_read_cost_per_m: 0.0,
                    cache_creation_cost_per_m: 0.0,
                    max_context: 128_000,
                    supports_vision: false,
                    supports_tools: true,
                    tags: vec!["local".into(), "coding".into(), "free".into()],
                },
                ModelInfo {
                    id: "deepseek-r1".into(),
                    max_output: None,
                    unpriced: false,
                    superseded_by: None,
                    display_name: "DeepSeek R1".into(),
                    input_cost_per_m: 0.0,
                    output_cost_per_m: 0.0,
                    cache_read_cost_per_m: 0.0,
                    cache_creation_cost_per_m: 0.0,
                    max_context: 64_000,
                    supports_vision: false,
                    supports_tools: false,
                    tags: vec!["local".into(), "reasoning".into(), "free".into()],
                },
            ],
            rate_limits: RateLimits::default(),
            enabled: true,
            protocol: "openai-compatible".into(),
            local: true,
            routes_builtin_ids: Vec::new(),
            uncompressed_replies: false,
        },
    );

    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_providers_have_models() {
        let providers = builtin_providers();
        assert!(providers.contains_key("anthropic"));
        assert!(providers.contains_key("openai"));
        let anthropic = &providers["anthropic"];
        // 6 current (fable-5-2, opus-5-5, opus-5-6, sonnet-5-5, sonnet-5-6,
        // haiku-5-5) + 5 previous (fable-5-1, fable-5, opus-4-8, sonnet-5,
        // haiku-4-5) + 2 legacy (opus-4-6, sonnet-4-6).
        assert_eq!(anthropic.models.len(), 13);
        assert!(anthropic.enabled);
        // Current-generation ids must be present and priced (regression F2).
        for id in [
            "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
            "claude-opus-5-6", "claude-sonnet-5-6",
            "claude-fable-5-1", "claude-opus-4-8", "claude-sonnet-5", "claude-fable-5",
            "claude-haiku-4-5",
        ] {
            assert!(anthropic.models.iter().any(|m| m.id == id), "missing {id}");
        }
        // Fable 5.2 leads the list (the newest Fable), Mythos stays out of it.
        assert_eq!(anthropic.models[0].id, "claude-fable-5-2");
        assert!(!anthropic.models.iter().any(|m| m.id.contains("mythos")));
    }

    #[test]
    fn only_fable_5_1_is_superseded_and_by_a_cheaper_builtin() {
        let providers = builtin_providers();
        let superseded: Vec<(&str, &str)> = providers
            .values()
            .flat_map(|p| p.models.iter())
            .filter_map(|m| m.superseded_by.as_deref().map(|to| (m.id.as_str(), to)))
            .collect();
        assert_eq!(superseded, vec![("claude-fable-5-1", "claude-fable-5-2")]);
        let find = |id: &str| providers["anthropic"].models.iter().find(|m| m.id == id).unwrap().clone();
        let (old, new) = (find("claude-fable-5-1"), find("claude-fable-5-2"));
        // "about 20% cheaper per token" must stay true on every column.
        for (a, b) in [
            (old.input_cost_per_m, new.input_cost_per_m),
            (old.output_cost_per_m, new.output_cost_per_m),
            (old.cache_read_cost_per_m, new.cache_read_cost_per_m),
            (old.cache_creation_cost_per_m, new.cache_creation_cost_per_m),
        ] {
            assert!((b - a * 0.8).abs() < 1e-9, "{b} is not 0.8 × {a}");
        }
    }

    #[test]
    fn superseded_by_is_backfilled_from_the_builtins_and_omitted_when_none() {
        let defaults = builtin_providers();
        let mut saved = defaults["anthropic"].clone();
        for m in &mut saved.models {
            m.superseded_by = None;
        }
        // A model the builtins don't mark loses a stray value.
        saved.models.iter_mut().find(|m| m.id == "claude-opus-5-5").unwrap().superseded_by = Some("x".into());
        let mut list = vec![saved];
        assert_eq!(backfill_superseded_by(&mut list, &defaults), 2);
        let get = |id: &str| list[0].models.iter().find(|m| m.id == id).unwrap().superseded_by.clone();
        assert_eq!(get("claude-fable-5-1").as_deref(), Some("claude-fable-5-2"));
        assert_eq!(get("claude-opus-5-5"), None);
        assert_eq!(backfill_superseded_by(&mut list, &defaults), 0);

        // An older providers.json without the field still loads, and only a
        // superseded model writes it.
        let json = serde_json::to_value(&list[0].models).unwrap();
        let with_field: Vec<&str> = json
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m.get("supersededBy").is_some())
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(with_field, vec!["claude-fable-5-1"]);
        let old: ModelInfo = serde_json::from_str(
            r#"{"id":"m","displayName":"M","inputCostPerM":1,"outputCostPerM":2,"maxContext":10}"#,
        )
        .unwrap();
        assert_eq!(old.superseded_by, None);
    }

    #[test]
    fn builtin_models_carry_output_caps_and_clamp_to_them() {
        let router = ProviderRouter { providers: builtin_providers() };
        let cap = |id: &str| router.find_model(id).unwrap().1.max_output;
        // Deep's 64000 fits every Anthropic model; GPT-4o takes 16,384.
        assert_eq!(clamp_output(64_000, cap("claude-opus-5-5")), 64_000);
        assert_eq!(clamp_output(64_000, cap("claude-haiku-4-5")), 64_000);
        assert_eq!(clamp_output(64_000, cap("gpt-4o")), 16_384);
        assert_eq!(clamp_output(32_768, cap("deepseek-chat")), 8_192);
        // Every cloud builtin has a cap; a local or custom model isn't clamped.
        for p in router.providers.values().filter(|p| !p.local) {
            for m in &p.models {
                assert!(m.max_output.is_some_and(|c| c >= 4096), "{} has no output cap", m.id);
            }
        }
        assert_eq!(clamp_output(64_000, cap("llama3.3")), 64_000);
        assert_eq!(clamp_output(64_000, None), 64_000);
        assert_eq!(clamp_output(64_000, Some(0)), 64_000, "a zero cap is no cap");
    }

    #[test]
    fn max_output_is_backfilled_from_the_builtins_and_custom_models_keep_none() {
        let defaults = builtin_providers();
        let mut saved = defaults["openai"].clone();
        for m in &mut saved.models {
            m.max_output = None;
        }
        let mut custom = saved.clone();
        custom.name = "corp-gateway".into();
        let mut list = vec![saved, custom];
        assert_eq!(backfill_max_output(&mut list, &defaults), defaults["openai"].models.len());
        assert_eq!(list[0].models.iter().find(|m| m.id == "gpt-4o").unwrap().max_output, Some(16_384));
        assert!(list[1].models.iter().all(|m| m.max_output.is_none()), "a custom provider is left alone");
        assert_eq!(backfill_max_output(&mut list, &defaults), 0);
        // An older providers.json without the field still loads.
        let old: ModelInfo = serde_json::from_str(
            r#"{"id":"m","displayName":"M","inputCostPerM":1,"outputCostPerM":2,"maxContext":10}"#,
        )
        .unwrap();
        assert_eq!(old.max_output, None);
        assert_eq!(serde_json::to_value(&list[0].models[0]).unwrap()["maxOutput"], 128_000);
    }

    #[test]
    fn suggest_model_every_task_type() {
        let router = ProviderRouter {
            providers: builtin_providers(),
        };
        for (task, expected) in [
            (TaskType::Architecture, "claude-opus-5-5"),
            (TaskType::Debugging, "claude-opus-5-5"),
            (TaskType::CodeReview, "claude-sonnet-5-5"),
            (TaskType::Refactoring, "claude-sonnet-5-5"),
            (TaskType::General, "claude-sonnet-5-5"),
            (TaskType::QuickFix, "claude-haiku-5-5"),
            (TaskType::Documentation, "claude-haiku-5-5"),
            (TaskType::Testing, "claude-haiku-5-5"),
        ] {
            assert_eq!(router.suggest_model(&task).model_id, expected, "{task:?}");
        }
    }

    /// Opus 5.6 and Sonnet 5.6 are offered (1M context, 128K output) without
    /// moving what anything uses by default (#1854): the tag lookups (task
    /// types, helpers, seeded crews), an `opus` / `sonnet` sub-agent with no
    /// tier mapped, and the crew report's lighter tier all stay on 5.5. A
    /// catalog saved before them gets each right after its 5.5, with the
    /// user's own edits kept.
    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn an_existing_catalog_gains_5_6_and_keeps_every_default() {
        let new = ["claude-opus-5-6", "claude-sonnet-5-6"];
        let _cfg = TestConfigDir::new();
        let mut saved = default_providers_list();
        let anthropic = saved.iter_mut().find(|p| p.name == "anthropic").unwrap();
        anthropic.models.retain(|m| !new.contains(&m.id.as_str()));
        let edited = |models: &[ModelInfo]| models.iter().find(|m| m.id == "claude-sonnet-4-6").unwrap().input_cost_per_m;
        anthropic.models.iter_mut().find(|m| m.id == "claude-sonnet-4-6").unwrap().input_cost_per_m = 3.5;
        let before: Vec<String> = anthropic.models.iter().map(|m| m.id.clone()).collect();
        write_providers(&saved).unwrap();
        let old = ProviderRouter::from_map(saved.into_iter().map(|p| (p.name.clone(), p)).collect());

        for load in 1..=2 {
            let router = ProviderRouter::load().unwrap();
            let models = &router.provider("anthropic").unwrap().models;
            let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
            assert_eq!(
                ids[..6],
                ["claude-fable-5-2", "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-haiku-5-5"],
                "load {load}"
            );
            let kept: Vec<&str> = ids.iter().copied().filter(|id| !new.contains(id)).collect();
            assert_eq!(kept, before, "load {load}");
            assert_eq!(edited(models), 3.5, "the user's price stays");
            for id in new {
                let m = models.iter().find(|m| m.id == id).unwrap();
                assert_eq!((m.max_context, m.max_output), (1_000_000, Some(128_000)), "{id}");
                assert_eq!(m.superseded_by, None);
            }
            assert!(models.iter().all(|m| !m.superseded_by.as_deref().is_some_and(|to| new.contains(&to))), "5.5 isn't marked replaced");

            // The defaults that read the saved catalog, in its order.
            let known: Vec<String> = router.list_models().into_iter().map(|m| m.model.id).collect();
            use crate::skills::agents::resolve_model;
            use crate::orchestrator::crew_report::next_lighter_tier;
            assert_eq!(resolve_model("opus", &known), Some("claude-opus-5-5"));
            assert_eq!(resolve_model("sonnet", &known), Some("claude-sonnet-5-5"));
            for id in &before {
                assert_eq!(next_lighter_tier(&router, id), next_lighter_tier(&old, id), "{id}");
            }
            assert_eq!(next_lighter_tier(&router, "claude-opus-5-6").as_deref(), Some("claude-sonnet-5-5"));
        }
        // The builtin tag lookups, on every tag a default is picked by.
        for (tag, id) in [
            ("best reasoning", "claude-opus-5-5"), ("balanced", "claude-sonnet-5-5"), ("coding", "claude-sonnet-5-5"),
            ("fast", "claude-haiku-5-5"), ("most capable", "claude-fable-5-2"), ("largest ctx", "claude-fable-5-2"),
        ] {
            assert_eq!(builtin_model_tagged("anthropic", tag).as_deref(), Some(id), "{tag}");
        }
    }

    /// The saved order is the user's, so 5.6 is placed by its 5.5 and not by
    /// its position in the builtin list: every default that reads a saved
    /// catalog is the one it would be without 5.6 (#1854).
    #[test]
    #[serial_test::serial(pricing_catalog)]
    fn an_existing_catalog_keeps_its_defaults_whatever_order_it_was_saved_in() {
        use crate::orchestrator::crew_report::next_lighter_tier;
        use crate::skills::agents::resolve_model;
        let new = ["claude-opus-5-6", "claude-sonnet-5-6"];
        // The builtin order at v0.4.118 (first shipped in v0.4.89).
        let v0_4_118 = [
            "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5",
            "claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-4-6", "claude-sonnet-4-6",
        ];
        // The same list once v0.4.119 to v0.4.232 put Fable 5.2 on top.
        let shifted = [&["claude-fable-5-2"][..], &v0_4_118].concat();
        let shifted_and_5_6 = vec![
            "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5",
            "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5", "claude-opus-4-8", "claude-sonnet-5",
            "claude-haiku-4-5", "claude-opus-4-6", "claude-sonnet-4-6",
        ];
        let builtins = builtin_providers()["anthropic"].models.clone();
        let current: Vec<&str> = builtins.iter().map(|m| m.id.as_str()).collect();
        let without: Vec<&str> = current.iter().copied().filter(|id| !new.contains(id)).collect();
        let cases = [
            ("saved by v0.4.118", v0_4_118.to_vec(), Some(shifted_and_5_6.clone())),
            ("v0.4.118, then v0.4.119 and later", shifted, Some(shifted_and_5_6)),
            // Seven new builtins in a row.
            ("saved by v0.4.88", v0_4_118[4..].to_vec(), Some(current.clone())),
            ("a model of the user's first", [&["house-model"], &without[..]].concat(), Some([&["house-model"], &current[..]].concat())),
            ("reordered by hand", without.iter().rev().copied().collect(), None),
            ("some deleted by hand", vec!["claude-haiku-5-5", "claude-fable-5-2", "claude-sonnet-4-6"], None),
            ("no builtin left", vec!["house-model"], Some([&current[..], &["house-model"]].concat())),
            ("5.6 already added in Settings", [&without[..], &new[..]].concat(), Some([&without[..], &new[..]].concat())),
        ];
        for (case, saved, want) in cases {
            let _cfg = TestConfigDir::new();
            let mut list = default_providers_list();
            list.iter_mut().find(|p| p.name == "anthropic").unwrap().models = saved
                .iter()
                .map(|id| match builtins.iter().find(|m| m.id == *id) {
                    Some(m) if !new.contains(id) => m.clone(),
                    // As the Settings dialog saves one: no tags.
                    Some(m) => ModelInfo { tags: vec![], ..m.clone() },
                    None => ModelInfo { id: (*id).into(), tags: vec![], ..builtins[0].clone() },
                })
                .collect();
            write_providers(&list).unwrap();
            for load in 1..=2 {
                let router = ProviderRouter::load().unwrap();
                let models = &router.provider("anthropic").unwrap().models;
                let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
                if let Some(want) = &want {
                    assert_eq!(&ids, want, "{case}, load {load}");
                }
                assert_eq!(ids.iter().copied().filter(|id| saved.contains(id)).collect::<Vec<_>>(), saved, "{case}: the user's order stays");
                for id in &current {
                    assert_eq!(ids.iter().filter(|x| *x == id).count(), 1, "{case}: {id}");
                }

                // The same catalog without 5.6 picks the same models.
                let mut bare = router.providers.clone();
                bare.get_mut("anthropic").unwrap().models.retain(|m| !new.contains(&m.id.as_str()));
                let bare = ProviderRouter::from_map(bare);
                let picks = |r: &ProviderRouter, spec: &str| {
                    let known: Vec<String> = r.list_models().into_iter().map(|m| m.model.id).collect();
                    resolve_model(spec, &known).map(str::to_string)
                };
                assert_eq!(picks(&router, "opus").as_deref(), Some("claude-opus-5-5"), "{case}");
                for spec in ["opus", "sonnet", "haiku", "fable"] {
                    assert_eq!(picks(&router, spec), picks(&bare, spec), "{case}: {spec}");
                }
                for id in ids.iter().filter(|id| !new.contains(id)) {
                    assert_eq!(next_lighter_tier(&router, id), next_lighter_tier(&bare, id), "{case}: {id}");
                }
                for task in [
                    TaskType::Architecture, TaskType::Debugging, TaskType::CodeReview, TaskType::Refactoring,
                    TaskType::General, TaskType::QuickFix, TaskType::Documentation, TaskType::Testing,
                ] {
                    assert_eq!(router.suggest_model(&task).model_id, bare.suggest_model(&task).model_id, "{case}: {task:?}");
                }
            }
        }
        // A crew seeded today still names no 5.6.
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Db::open(&dir.path().join("octopush.db")).unwrap();
        db.seed_builtin_pipelines().unwrap();
        let crews = db.list_pipelines().unwrap();
        assert!(!crews.is_empty());
        for stage in crews.iter().flat_map(|c| db.get_pipeline_stages(&c.id).unwrap()) {
            assert!(!new.contains(&stage.agent_model.as_str()), "{}: {}", stage.role, stage.agent_model);
        }
    }

    #[test]
    fn untagged_suggestion_falls_back_to_first_anthropic_builtin() {
        let first = builtin_providers()["anthropic"].models[0].id.clone();
        assert_eq!(builtin_anthropic_model_tagged("no such tag"), first);
    }

    #[test]
    fn tagged_lookup_works_for_any_builtin_provider() {
        assert_eq!(builtin_model_tagged("anthropic", "fast").as_deref(), Some("claude-haiku-5-5"));
        assert_eq!(builtin_model_tagged("anthropic", "balanced").as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(builtin_model_tagged("openai", "fast").as_deref(), Some("gpt-4o-mini"));
        assert_eq!(builtin_model_tagged("openai", "balanced").as_deref(), Some("gpt-6.1-terra"));
        // No fallback of its own: the caller decides.
        assert_eq!(builtin_model_tagged("openai", "best reasoning"), None);
        assert_eq!(builtin_model_tagged("no-such-provider", "fast"), None);
        // The Anthropic wrapper still falls back to the first builtin.
        assert_eq!(builtin_anthropic_model_tagged("no such tag"), builtin_providers()["anthropic"].models[0].id);
    }

    #[test]
    fn enabling_a_provider_turns_it_on_or_adds_it_from_the_builtins() {
        let mut list: Vec<ProviderConfig> = builtin_providers().into_values().filter(|p| p.name != "deepseek").collect();
        for p in &mut list {
            p.enabled = false;
        }
        assert_eq!(enable_provider(&mut list, "openai"), Ok(true));
        assert!(list.iter().find(|p| p.name == "openai").unwrap().enabled);
        assert!(!list.iter().find(|p| p.name == "anthropic").unwrap().enabled, "only the one named");
        assert_eq!(enable_provider(&mut list, "openai"), Ok(false), "already on: nothing to write");
        assert_eq!(enable_provider(&mut list, "deepseek"), Ok(true));
        let deepseek: Vec<_> = list.iter().filter(|p| p.name == "deepseek").collect();
        assert_eq!(deepseek.len(), 1);
        assert!(deepseek[0].enabled);
        assert!(validate_providers(&list).is_ok());
        assert!(enable_provider(&mut list, "nope").is_err());
    }

    #[test]
    fn every_suggested_model_is_a_builtin() {
        const LEGACY: [&str; 3] = ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"];
        let providers = builtin_providers();
        let is_builtin = |id: &str| providers["anthropic"].models.iter().any(|m| m.id == id);
        // The helper tiers (drafting, review, rename) and every seeded crew stage.
        for tag in ["fast", "balanced"] {
            let id = builtin_anthropic_model_tagged(tag);
            assert!(is_builtin(&id), "{tag}: {id} is not a builtin");
            assert!(!LEGACY.contains(&id.as_str()), "{tag}: resolved to the legacy {id}");
        }
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = crate::db::Db::open(tmp.path()).unwrap();
        db.seed_builtin_pipelines().unwrap();
        for p in db.list_pipelines().unwrap() {
            for s in db.get_pipeline_stages(&p.id).unwrap() {
                assert!(is_builtin(&s.agent_model), "{} · {}: {} is not a builtin", p.name, s.role, s.agent_model);
                assert!(!LEGACY.contains(&s.agent_model.as_str()), "{} · {}: seeds the legacy {}", p.name, s.role, s.agent_model);
            }
        }

        let router = ProviderRouter { providers: providers.clone() };
        for task in [
            TaskType::CodeReview,
            TaskType::Architecture,
            TaskType::QuickFix,
            TaskType::Debugging,
            TaskType::Documentation,
            TaskType::Testing,
            TaskType::Refactoring,
            TaskType::General,
        ] {
            let s = router.suggest_model(&task);
            let provider = providers.get(&s.provider).unwrap_or_else(|| panic!("{task:?}: no provider {}", s.provider));
            assert!(
                provider.models.iter().any(|m| m.id == s.model_id),
                "{task:?}: suggested {} is not in builtin_providers()",
                s.model_id
            );
            assert!(!LEGACY.contains(&s.model_id.as_str()), "{task:?}: suggested a legacy id");
        }
    }

    #[test]
    fn find_model_existing() {
        let router = ProviderRouter {
            providers: builtin_providers(),
        };
        let (provider, model) = router.find_model("gpt-4o").unwrap();
        assert_eq!(provider.name, "openai");
        assert_eq!(model.display_name, "GPT-4o");
    }

    fn gateway(models: &[&str]) -> ProviderConfig {
        let mut p = builtin_providers()["openai"].clone();
        p.name = "corp-gateway".into();
        p.models.truncate(1);
        let template = p.models[0].clone();
        p.models = models.iter().map(|id| ModelInfo { id: (*id).into(), input_cost_per_m: 1.5, ..template.clone() }).collect();
        p
    }

    #[test]
    fn a_builtin_id_a_custom_provider_lists_resolves_to_the_builtin() {
        let mut map = builtin_providers();
        map.insert("corp-gateway".into(), gateway(&["gpt-4o", "house-model"]));
        let router = ProviderRouter::from_map(map.clone());
        let (p, m) = router.find_model("gpt-4o").unwrap();
        assert_eq!((p.name.as_str(), m.input_cost_per_m), ("openai", 2.5));
        assert_eq!(router.find_model("house-model").unwrap().0.name, "corp-gateway");
        // A normalized lookup ranks the same way.
        assert_eq!(router.find_model("openai/gpt-4o").unwrap().0.name, "openai");
        let gw = &router.providers["corp-gateway"];
        assert_eq!(router.shadowed_by(gw, &gw.models[0]), Some("openai"));
        assert_eq!(router.shadowed_by(gw, &gw.models[1]), None);
        // The builtin's own entry shadows nothing.
        let openai = &router.providers["openai"];
        assert!(openai.models.iter().all(|m| router.shadowed_by(openai, m).is_none()));

        assert_eq!(router.set_aside_for("openai", "gpt-4o"), Some("corp-gateway"));
        assert_eq!(router.set_aside_for("openai", "house-model"), None);

        // The user sends gpt-4o through the gateway: it takes the calls and
        // its own price, the normalized lookup too; house-model is unchanged.
        let mut routed = map.clone();
        routed.get_mut("corp-gateway").unwrap().routes_builtin_ids = vec!["gpt-4o".into()];
        let r = ProviderRouter::from_map(routed);
        let (p, m) = r.find_model("gpt-4o").unwrap();
        assert_eq!((p.name.as_str(), m.input_cost_per_m), ("corp-gateway", 1.5));
        assert_eq!(r.find_model("openai/gpt-4o").unwrap().0.name, "corp-gateway");
        assert_eq!(r.set_aside_for("openai", "gpt-4o"), None);
        let gw = &r.providers["corp-gateway"];
        assert_eq!(r.shadowed_by(gw, &gw.models[0]), None);
        // The choice is the gateway's own: listing the id on OpenAI does nothing.
        let mut wrong = map.clone();
        wrong.get_mut("openai").unwrap().routes_builtin_ids = vec!["gpt-4o".into()];
        assert_eq!(ProviderRouter::from_map(wrong).find_model("gpt-4o").unwrap().0.name, "openai");

        // A catalog whose builtin is stored off, or without the id, has no
        // rival for the entry, so it isn't set aside.
        let mut off = map.clone();
        off.get_mut("openai").unwrap().enabled = false;
        assert_eq!(ProviderRouter::from_map(off).find_model("gpt-4o").unwrap().0.name, "corp-gateway");
        let mut dropped = map.clone();
        dropped.get_mut("openai").unwrap().models.retain(|m| m.id != "gpt-4o");
        assert_eq!(ProviderRouter::from_map(dropped).find_model("gpt-4o").unwrap().0.name, "corp-gateway");
    }

    #[test]
    fn settings_refuses_a_new_builtin_duplicate_and_keeps_a_stored_one() {
        let mut stored = default_providers_list();
        stored.push(gateway(&["gpt-4o"]));
        // As stored: saves.
        assert_eq!(refuse_new_builtin_duplicates(&stored, &stored), Ok(()));
        // A new one, in any case, on a custom provider or another builtin.
        for (provider, id, owner) in [
            ("corp-gateway", "claude-sonnet-5-5", "anthropic"),
            ("corp-gateway", " GPT-4o-mini ", "openai"),
            ("anthropic", "deepseek-chat", "deepseek"),
        ] {
            let mut next = stored.clone();
            let p = next.iter_mut().find(|p| p.name == provider).unwrap();
            let mut m = p.models[0].clone();
            m.id = id.into();
            p.models.push(m);
            assert_eq!(
                refuse_new_builtin_duplicates(&stored, &next),
                Err(format!(
                    "Octopush already has a model named {}, from {owner}, and a second by that name would take its calls.",
                    id.trim()
                ))
            );
        }
        // Renaming the stored entry's case makes it a new one.
        let mut renamed = stored.clone();
        renamed.last_mut().unwrap().models[0].id = "GPT-4o".into();
        assert!(refuse_new_builtin_duplicates(&stored, &renamed).is_err());
        // A provider's own builtin ids, and ids no builtin ships, are fine.
        let mut next = stored.clone();
        next.last_mut().unwrap().models.push(gateway(&["house-model"]).models.remove(0));
        assert_eq!(refuse_new_builtin_duplicates(&stored, &next), Ok(()));
        assert_eq!(refuse_new_builtin_duplicates(&[], &default_providers_list()), Ok(()));
    }

    #[test]
    fn find_model_missing() {
        let router = ProviderRouter {
            providers: builtin_providers(),
        };
        assert!(router.find_model("nonexistent-model").is_none());
    }

    #[test]
    fn list_models_sorted_by_cost() {
        let router = ProviderRouter {
            providers: builtin_providers(),
        };
        let models = router.list_models();
        assert!(models.len() >= 5);
        // Cheapest first.
        assert!(models[0].model.input_cost_per_m <= models[1].model.input_cost_per_m);
    }

    #[test]
    fn builtin_providers_includes_all_four() {
        let providers = builtin_providers();
        assert!(providers.contains_key("anthropic"));
        assert!(providers.contains_key("openai"));
        assert!(providers.contains_key("deepseek"));
        assert!(providers.contains_key("ollama"));
    }

    #[test]
    fn protocols_are_set_correctly() {
        let providers = builtin_providers();
        assert_eq!(providers["anthropic"].protocol, "anthropic");
        assert_eq!(providers["openai"].protocol, "openai-compatible");
        assert_eq!(providers["deepseek"].protocol, "openai-compatible");
        assert_eq!(providers["ollama"].protocol, "openai-compatible");
    }

    #[test]
    fn ollama_is_local() {
        let providers = builtin_providers();
        assert!(providers["ollama"].local);
        assert!(!providers["anthropic"].local);
        assert!(!providers["openai"].local);
        assert!(!providers["deepseek"].local);
    }

    #[test]
    fn find_model_returns_provider_with_protocol() {
        let router = ProviderRouter { providers: builtin_providers() };
        let (p, m) = router.find_model("gpt-4o").expect("gpt-4o must be findable");
        assert_eq!(p.name, "openai");
        assert_eq!(p.protocol, "openai-compatible");
        assert_eq!(m.id, "gpt-4o");

        let (p, _) = router.find_model("deepseek-chat").expect("deepseek-chat must be findable");
        assert_eq!(p.name, "deepseek");
    }

    #[test]
    fn provider_config_serde_roundtrip_with_new_fields() {
        let cfg = builtin_providers().get("openai").unwrap().clone();
        let json = serde_json::to_string(&cfg).unwrap();
        let back: ProviderConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(back.protocol, "openai-compatible");
        assert!(!back.local);
    }

    #[test]
    fn deepseek_enabled_by_default() {
        let providers = builtin_providers();
        assert!(providers["deepseek"].enabled, "deepseek should ship enabled");
        assert!(providers["ollama"].enabled, "ollama should ship enabled");
    }

    #[test]
    fn ollama_has_default_models() {
        let providers = builtin_providers();
        let ollama = &providers["ollama"];
        assert!(!ollama.models.is_empty(), "ollama must ship with default models");
        assert!(ollama.models.iter().any(|m| m.id == "llama3.3"));
    }
}
