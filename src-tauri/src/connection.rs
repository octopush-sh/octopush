//! First-run connections (#1319, slice C): which ways to run a crew this Mac
//! already has, how each was found, and the per-stage lineup a chosen
//! connection resolves to.
//!
//! **What detection does, and nothing else.** [`detect`] asks each CLI for
//! its version (`claude --version`, `codex --version`, `git --version`),
//! asks Ollama for its models on its loopback address (`GET /api/tags`, only
//! when the Ollama provider is on and its base URL is on this Mac), checks the
//! app's and the login shell's environment for each provider's key variable
//! (presence only: the value is never kept, returned or logged), and reads
//! which keys Octopush's own settings hold for enabled providers. It never
//! runs a sign-in check, never opens another application's files or Keychain
//! items, and sends nothing off the Mac. The UI's provenance line states
//! exactly this; if detection ever does more, that line changes with it.
//!
//! **What runs only on a click.** `claude auth status` and `codex login
//! status` ([`claude_connect`], [`codex_connect`]), and the key check
//! ([`check_key`]: a `GET` to the provider's model list, so no tokens are
//! spent and no ledger row is written), the one request that leaves the Mac:
//! only over https or to this Mac ([`key_may_go_to`]).
//!
//! **No redirect is ever followed** ([`no_redirect_client`]): the Ollama
//! probe could be sent off the Mac by one, and the key check would carry the
//! key along. A 3xx reads as running (Ollama) or unchecked (a key).
//! An environment key is read, checked and copied into Octopush's settings
//! only by [`copy_env_key`]; a refused key is never saved.
//!
//! **A connection is a lineup.** [`lineup`] maps a crew's stages onto the
//! connection's models and substrate, so `create_run` (`stage_substrates`) and
//! `estimate_run_cost` price and run exactly what the connection can run.

use crate::agent_adapter::{missing_fixes, parse_claude_version, parse_codex_version, version_below, ClaudeSignIn, CODEX_RECOMMENDED_FIXES, TESTED_CLAUDE_FLOOR};
use crate::error::{AppError, AppResult};
use crate::provider_router::{builtin_providers, ProviderConfig, ProviderRouter};
use crate::readiness::{local_command, run_probe, Probe, CHECK_TIMEOUT};
use crate::settings::PreferredConnection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

// ─── Ids ───────────────────────────────────────────────────────────────────

/// One way to run a crew.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectionId {
    /// Claude Code, signed in: CLI stages.
    ClaudeCode,
    /// An Anthropic API key in Octopush's settings: API stages.
    AnthropicKey,
    /// Codex, signed in: CLI stages.
    Codex,
    /// An OpenAI API key in Octopush's settings: API stages.
    OpenaiKey,
    /// Ollama on this Mac: API stages on one local model.
    Ollama,
    /// A DeepSeek API key in Octopush's settings: API stages on one model.
    DeepseekKey,
    /// A provider the user added (Settings › Models › Add a provider): API
    /// stages on one model.
    Compatible,
}

/// The providers whose key a key connection stores, in the order a stored
/// key is picked when the user hasn't chosen (Claude first, then OpenAI).
const KEY_CONNECTIONS: [(ConnectionId, &str); 3] =
    [(ConnectionId::AnthropicKey, "anthropic"), (ConnectionId::OpenaiKey, "openai"), (ConnectionId::DeepseekKey, "deepseek")];

/// The catalog's own providers; any other name is one the user added.
const BUILTIN_PROVIDERS: [&str; 4] = ["anthropic", "openai", "deepseek", "ollama"];

impl ConnectionId {
    pub const ALL: [ConnectionId; 7] = [
        ConnectionId::ClaudeCode,
        ConnectionId::AnthropicKey,
        ConnectionId::Codex,
        ConnectionId::OpenaiKey,
        ConnectionId::Ollama,
        ConnectionId::DeepseekKey,
        ConnectionId::Compatible,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ConnectionId::ClaudeCode => "claude-code",
            ConnectionId::AnthropicKey => "anthropic-key",
            ConnectionId::Codex => "codex",
            ConnectionId::OpenaiKey => "openai-key",
            ConnectionId::Ollama => "ollama",
            ConnectionId::DeepseekKey => "deepseek-key",
            ConnectionId::Compatible => "compatible",
        }
    }

    /// The id an [`as_str`](Self::as_str) names; `None` for anything else
    /// (an id from a newer build reads as no connection).
    pub fn parse(s: &str) -> Option<Self> {
        let s = s.trim();
        Self::ALL.into_iter().find(|c| c.as_str() == s)
    }

    /// A CLI sign-in rather than a key or a local model.
    pub fn is_cli(self) -> bool {
        matches!(self, ConnectionId::ClaudeCode | ConnectionId::Codex)
    }

    /// The substrate every stage of its lineup runs on.
    pub fn substrate(self) -> &'static str {
        if self.is_cli() {
            "cli"
        } else {
            "api"
        }
    }

    /// Whether a crew on this connection can build with no click between
    /// stages: an API key or a local model. A CLI sign-in builds step by step
    /// for good (#1318): an unattended CLI stage would need Octopush to hold
    /// the CLI's sign-in inside the boundary, which the provider's terms
    /// don't allow a third-party app to do.
    pub fn unattended_capable(self) -> bool {
        !self.is_cli()
    }

    /// The builtin provider whose key a key connection stores.
    pub fn key_provider(self) -> Option<&'static str> {
        KEY_CONNECTIONS.iter().find(|(id, _)| *id == self).map(|(_, p)| *p)
    }

    /// The key connection for a builtin provider's key.
    pub fn for_key_provider(provider: &str) -> Option<Self> {
        KEY_CONNECTIONS.iter().find(|(_, p)| *p == provider).map(|(id, _)| *id)
    }

    /// Runs one model the user picks rather than a lineup of tiers.
    pub fn runs_one_model(self) -> bool {
        matches!(self, ConnectionId::Ollama | ConnectionId::DeepseekKey | ConnectionId::Compatible)
    }
}

// ─── What detection reports ────────────────────────────────────────────────

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CandidateState {
    /// Usable now with nothing to ask: a key Octopush holds for an enabled
    /// provider, or a provider the user added.
    Ready,
    /// Found; one click connects it (a CLI's sign-in check, copying an
    /// environment key, picking an Ollama model).
    Detected,
    /// Not found (or its probe didn't answer in time).
    Absent,
}

/// Where a candidate was found.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// Octopush's own settings and provider catalog.
    Settings,
    /// A key variable in the app's or the login shell's environment.
    Env,
    /// The CLI answered `--version`.
    Cli,
    /// Ollama answered on its loopback address.
    Loopback,
}

/// One way to connect, as detection found it. Never holds a key.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: ConnectionId,
    pub state: CandidateState,
    /// A version (`2.1.330`), a variable name (`ANTHROPIC_API_KEY`), a model
    /// count (`3 models`) or the name of a provider the user added.
    pub detail: Option<String>,
    pub source: Option<Source>,
    /// Exactly what was asked or read to find it: `claude --version`,
    /// `GET http://localhost:11434/api/tags`, `ANTHROPIC_API_KEY in the login
    /// shell's environment`, `the key saved in Octopush's settings`. `None`
    /// when nothing was asked (an Ollama provider that is off).
    pub found_by: Option<String>,
    /// [`ConnectionId::unattended_capable`].
    pub unattended_capable: bool,
    /// The version to update to, set only when the installed CLI is older
    /// than Octopush has tested (Claude Code: `TESTED_CLAUDE_FLOOR`) or lacks
    /// a recommended fix (Codex). It still connects.
    pub update_to: Option<String>,
    pub timed_out: bool,
    /// Ollama: the models `/api/tags` listed; `None` when it wasn't asked or
    /// the answer couldn't be read.
    pub models: Option<Vec<String>>,
    /// Ollama: whether each model takes tools, by name, as `/api/show`
    /// said; a listed model missing here is not known. `None` when
    /// `/api/show` wasn't asked (no model listed).
    pub takes_tools: Option<BTreeMap<String, bool>>,
}

impl Candidate {
    fn new(id: ConnectionId, state: CandidateState) -> Self {
        Self {
            id,
            state,
            detail: None,
            source: None,
            found_by: None,
            unattended_capable: id.unattended_capable(),
            update_to: None,
            timed_out: false,
            models: None,
            takes_tools: None,
        }
    }
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    Claude,
    Openai,
    Ollama,
    Deepseek,
    Compatible,
}

/// One provider's row: its name and the ways to connect it, the CLI first.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRow {
    pub provider: ProviderKind,
    pub label: &'static str,
    /// Shown under "Other providers" (collapsed).
    pub other: bool,
    pub candidates: Vec<Candidate>,
}

/// The connection crews run on now.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveConnection {
    pub id: ConnectionId,
    /// The one model a single-model connection runs, as the user chose it.
    pub model: Option<String>,
    pub unattended_capable: bool,
}

/// `git --version`: a project can't be created without git.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitState {
    Found,
    /// Not on the PATH, or the stub a fresh Mac ships (it exits non-zero).
    Missing,
    /// No answer in time: nothing is known, so nothing is blocked.
    Unknown,
}

/// What `detect_connections` returns.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connections {
    /// Claude, OpenAI, then the other providers, in display order.
    pub providers: Vec<ProviderRow>,
    /// The user's earlier choice while it still holds, else the first key
    /// Octopush holds (Claude, OpenAI, DeepSeek); `None`: nothing is
    /// connected, so the connect panel shows. A CLI is never active until
    /// the user clicked its sign-in check once.
    pub active: Option<ActiveConnection>,
    pub git: GitState,
}

// ─── Detection facts (impure) ──────────────────────────────────────────────

/// Where a key variable was set.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EnvWhere {
    /// The login shell's environment, the one CLI stages get.
    Shell,
    /// The app's own environment.
    App,
}

impl EnvWhere {
    fn phrase(self) -> &'static str {
        match self {
            EnvWhere::Shell => "the login shell's environment",
            EnvWhere::App => "the app's environment",
        }
    }
}

/// One builtin provider's key, as detection sees it: whether Octopush holds
/// one for the enabled provider, and whether its variable is set. No value.
#[derive(Clone, Debug, PartialEq)]
pub struct KeyFact {
    pub id: ConnectionId,
    pub provider: &'static str,
    pub var: String,
    pub stored: bool,
    pub env: Option<EnvWhere>,
}

/// What `GET /api/tags` on Ollama's loopback address said.
#[derive(Clone, Debug, PartialEq)]
pub enum OllamaProbe {
    /// The Ollama provider is off, its base URL isn't on this Mac, or no
    /// client that refuses redirects could be built: never asked.
    NotProbed,
    /// Nothing answered there.
    NotRunning { url: String },
    TimedOut { url: String },
    /// It answered; `models` is what it listed (`None`: unreadable), and
    /// `tools` whether each model takes tools, for the models whose
    /// `/api/show` answer said (a model missing from it: not known).
    Running { url: String, models: Option<Vec<String>>, tools: BTreeMap<String, bool> },
}

/// Everything detection learned, before it is read into rows.
#[derive(Debug)]
pub struct Facts {
    pub claude: Probe,
    pub codex: Probe,
    pub git: Probe,
    pub ollama: OllamaProbe,
    pub keys: Vec<KeyFact>,
    /// The first enabled provider the user added that has a key or runs on
    /// this Mac, by name.
    pub compatible: Option<String>,
    pub preferred: Option<PreferredConnection>,
}

/// The environment variable a builtin provider's key lives in
/// (`ANTHROPIC_API_KEY`, …), from the builtin catalog: a variable the user
/// renamed in `providers.json` is never read.
pub fn key_var(provider: &str) -> Option<String> {
    builtin_providers().get(provider).map(|p| p.api_key_env.trim().to_string()).filter(|v| !v.is_empty())
}

/// Whether `var` is set (non-blank) in the login shell's environment or the
/// app's. Only presence leaves this function.
pub fn env_presence(var: &str) -> Option<EnvWhere> {
    let set = |v: &str| !v.trim().is_empty();
    let login = crate::orchestrator::cli_runner::login_shell_env();
    if login.iter().any(|(k, v)| k == var && set(v.as_str())) {
        return Some(EnvWhere::Shell);
    }
    std::env::var(var).ok().filter(|v| set(v.as_str())).map(|_| EnvWhere::App)
}

/// The value of `var`, trimmed: the login shell's first (what CLI stages
/// get), else the app's. Read only by [`copy_env_key`], on a click.
pub fn env_value(var: &str) -> Option<String> {
    let login = crate::orchestrator::cli_runner::login_shell_env();
    login
        .iter()
        .find(|(k, v)| k == var && !v.trim().is_empty())
        .map(|(_, v)| v.trim().to_string())
        .or_else(|| std::env::var(var).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()))
}

/// Each builtin key provider's [`KeyFact`]. `keys` is `settings.providerKeys`;
/// a key on a disabled provider doesn't count (the user turned it off).
/// `env` says where a variable is set ([`env_presence`]). Pure but for `env`.
pub fn key_facts(providers: &[ProviderConfig], keys: &HashMap<String, String>, env: &dyn Fn(&str) -> Option<EnvWhere>) -> Vec<KeyFact> {
    KEY_CONNECTIONS
        .iter()
        .map(|&(id, provider)| {
            let enabled = providers.iter().any(|p| p.name == provider && p.enabled);
            let stored = enabled && keys.get(provider).is_some_and(|k| !k.trim().is_empty());
            let var = key_var(provider).unwrap_or_default();
            let found = if var.is_empty() { None } else { env(&var) };
            KeyFact { id, provider, var, stored, env: found }
        })
        .collect()
}

/// The enabled provider the user added (not a builtin name) that has a key
/// or runs on this Mac: the one listing `model` (the compatible connection's
/// chosen model) when there is one, else the first by name. Pure.
pub fn compatible_fact(providers: &[ProviderConfig], keys: &HashMap<String, String>, model: Option<&str>) -> Option<String> {
    let mut usable: Vec<&ProviderConfig> = providers
        .iter()
        .filter(|p| p.enabled && !BUILTIN_PROVIDERS.contains(&p.name.as_str()))
        .filter(|p| p.local || keys.get(&p.name).is_some_and(|k| !k.trim().is_empty()))
        .collect();
    usable.sort_unstable_by(|a, b| a.name.cmp(&b.name));
    let lists = |p: &&ProviderConfig| model.is_some_and(|m| p.models.iter().any(|x| x.id == m));
    usable.iter().copied().find(lists).or(usable.first().copied()).map(|p| p.name.clone())
}

/// Ollama's base URL when its provider is on and the URL is on this Mac
/// (`readiness::loopback_addr`); `None` means it is never asked.
pub fn ollama_base(providers: &[ProviderConfig], base_urls: &HashMap<String, String>) -> Option<String> {
    let p = providers.iter().find(|p| p.name == "ollama" && p.enabled)?;
    let base = base_urls.get("ollama").map(|u| u.trim()).filter(|u| !u.is_empty()).unwrap_or(p.api_base.trim()).to_string();
    crate::readiness::loopback_addr(&base).map(|_| base)
}

/// Ollama's own API endpoint `name` for a base URL (`http://localhost:11434/v1`,
/// `tags` → `http://localhost:11434/api/tags`).
pub(crate) fn ollama_api_url(base: &str, name: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    let b = b.strip_suffix("/v1").unwrap_or(b);
    format!("{b}/api/{name}")
}

/// Ollama's model list for a base URL (`http://localhost:11434/v1` →
/// `http://localhost:11434/api/tags`).
pub fn ollama_tags_url(base: &str) -> String {
    ollama_api_url(base, "tags")
}

/// Where Ollama says what one model can do (`POST` with `{"model": …}`).
pub fn ollama_show_url(base: &str) -> String {
    ollama_api_url(base, "show")
}

/// The most model names kept from one `/api/tags` answer.
const MAX_OLLAMA_MODELS: usize = 200;
/// The most of an `/api/tags` answer read; a longer one reads as unreadable.
pub const OLLAMA_BODY_CAP: usize = 1024 * 1024;

/// The model names in an `/api/tags` answer (`models[].name`, else
/// `models[].model`), in its order; `None` when it isn't that shape. Pure.
pub fn parse_ollama_tags(body: &[u8]) -> Option<Vec<String>> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let list = v.get("models")?.as_array()?;
    Some(
        list.iter()
            .filter_map(|m| m.get("name").or_else(|| m.get("model")).and_then(Value::as_str))
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .take(MAX_OLLAMA_MODELS)
            .map(str::to_string)
            .collect(),
    )
}

/// The most models one detection asks `/api/show` about; the rest read as
/// not known.
pub const MAX_OLLAMA_SHOWS: usize = 24;

/// Whether an `/api/show` answer says the model takes tools: its
/// `capabilities` lists `tools`. `None` when the answer has no
/// `capabilities` (an Ollama from before them) or isn't that shape: not
/// known. Nothing else in the answer is read. Pure.
pub fn parse_ollama_tools(body: &[u8]) -> Option<bool> {
    let v: Value = serde_json::from_slice(body).ok()?;
    let caps = v.get("capabilities")?.as_array()?;
    Some(caps.iter().any(|c| c.as_str() == Some("tools")))
}

/// `GET /api/tags` on Ollama's loopback address, then `POST /api/show` for
/// each of the first [`MAX_OLLAMA_SHOWS`] models it listed, together: what
/// detection asks Ollama, and all of it is done by `timeout` (each answer
/// read to its last byte, at most [`OLLAMA_BODY_CAP`]). A base URL that
/// isn't on this Mac is never asked, and a redirect is never followed (it
/// could point off the Mac): whatever answers `/api/tags` with one reads as
/// running, models unknown; a model whose `/api/show` answer is missing,
/// late, too long or without `capabilities` reads as not known.
pub async fn ask_ollama(base: &str, timeout: Duration) -> OllamaProbe {
    if crate::readiness::loopback_addr(base).is_none() {
        return OllamaProbe::NotProbed;
    }
    // No client that refuses redirects: nothing is asked (fail closed).
    let Some(client) = no_redirect_client(base) else { return OllamaProbe::NotProbed };
    let deadline = tokio::time::Instant::now() + timeout;
    let url = ollama_tags_url(base);
    match client.get(&url).timeout(timeout).send().await {
        Err(e) if e.is_timeout() => OllamaProbe::TimedOut { url },
        Err(_) => OllamaProbe::NotRunning { url },
        Ok(resp) => {
            let models = if resp.status().is_success() {
                match bounded_bytes(resp, OLLAMA_BODY_CAP).await {
                    (body, true) => parse_ollama_tags(&body),
                    (_, false) => None,
                }
            } else {
                None
            };
            let tools = match &models {
                Some(names) => ask_ollama_tools(&client, &ollama_show_url(base), names, deadline).await,
                None => BTreeMap::new(),
            };
            OllamaProbe::Running { url, models, tools }
        }
    }
}

/// [`ask_ollama`]'s `/api/show` round, every request bounded by `deadline`.
async fn ask_ollama_tools(client: &reqwest::Client, url: &str, names: &[String], deadline: tokio::time::Instant) -> BTreeMap<String, bool> {
    let asks = names.iter().take(MAX_OLLAMA_SHOWS).map(|name| async move {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return None;
        }
        let resp = client.post(url).json(&serde_json::json!({ "model": name })).timeout(left).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        match bounded_bytes(resp, OLLAMA_BODY_CAP).await {
            (body, true) => parse_ollama_tools(&body).map(|tools| (name.clone(), tools)),
            (_, false) => None,
        }
    });
    futures_util::future::join_all(asks).await.into_iter().flatten().collect()
}

/// The client for detection's Ollama probe and the key check: the hardened
/// builder (`tls::client_builder`), never following a redirect. A key would
/// go along with one (reqwest drops only `Authorization` and cookies on a
/// cross-host hop, and follows https to http), and a loopback answer could
/// send detection off the Mac. No proxy for a server on this Mac. `None`
/// when no such client can be built: nothing is sent then (fail closed).
pub(crate) fn no_redirect_client(base: &str) -> Option<reqwest::Client> {
    let local = crate::providers::is_loopback_base(base);
    let shape = |b: reqwest::ClientBuilder| {
        let b = b.redirect(reqwest::redirect::Policy::none()).connect_timeout(crate::tls::CONNECT_TIMEOUT);
        if local {
            b.no_proxy()
        } else {
            b
        }
    };
    first_built(shape(crate::tls::client_builder()), || shape(reqwest::Client::builder()))
}

/// The first of `primary` and `fallback` that builds; `None` when neither
/// does. Never `reqwest::Client::default()`, which follows redirects.
fn first_built(primary: reqwest::ClientBuilder, fallback: impl FnOnce() -> reqwest::ClientBuilder) -> Option<reqwest::Client> {
    match primary.build() {
        Ok(client) => Some(client),
        Err(e) => {
            tracing::warn!(error = %e, "connection: could not build the hardened HTTP client; trying reqwest's default TLS, still without redirects");
            fallback()
                .build()
                .map_err(|e| tracing::warn!(error = %e, "connection: could not build a client that refuses redirects; nothing is sent"))
                .ok()
        }
    }
}

/// Why a key check sent nothing: no client that refuses redirects could be
/// built ([`no_redirect_client`]).
pub const NO_CLIENT_REASON: &str = "couldn't build a client that refuses redirects, so nothing was sent";

/// `claude --version`, `codex --version` and `git --version`, in parallel,
/// each bounded by `CHECK_TIMEOUT`. Blocking: call it off the async runtime.
pub fn probe_clis() -> (Probe, Probe, Probe) {
    // The answers may be newer than the session's cached versions (the user
    // just installed or updated one): the launcher and stages probe again.
    crate::agent_adapter::forget_claude_cli_version();
    crate::agent_adapter::forget_codex_cli_version();
    let codex = std::thread::spawn(|| run_probe(local_command("codex", &["--version"]), CHECK_TIMEOUT));
    let git = std::thread::spawn(|| run_probe(local_command("git", &["--version"]), CHECK_TIMEOUT));
    let claude = run_probe(local_command("claude", &["--version"]), CHECK_TIMEOUT);
    // A probe thread that panicked knows nothing: read as no answer.
    (claude, codex.join().unwrap_or(Probe::TimedOut), git.join().unwrap_or(Probe::TimedOut))
}

/// Detect every connection: the CLI versions and the environment check off
/// the async runtime, Ollama's model list beside them. `providers` is the
/// live catalog; `keys` and `base_urls` are `settings.providerKeys` and
/// `settings.providerBaseUrls`.
pub async fn detect(
    providers: Vec<ProviderConfig>,
    keys: HashMap<String, String>,
    base_urls: HashMap<String, String>,
    preferred: Option<PreferredConnection>,
) -> Connections {
    let ollama_at = ollama_base(&providers, &base_urls);
    let compatible_model = preferred.as_ref().filter(|p| p.id == ConnectionId::Compatible.as_str()).and_then(|p| p.model.clone());
    let compatible = compatible_fact(&providers, &keys, compatible_model.as_deref());
    let blocking = tokio::task::spawn_blocking(move || {
        let clis = probe_clis();
        let keys = key_facts(&providers, &keys, &env_presence);
        (clis, keys)
    });
    let ollama = async {
        match ollama_at {
            Some(base) => ask_ollama(&base, CHECK_TIMEOUT).await,
            None => OllamaProbe::NotProbed,
        }
    };
    let (blocking, ollama) = tokio::join!(blocking, ollama);
    let ((claude, codex, git), keys) = blocking.unwrap_or_else(|_| ((Probe::TimedOut, Probe::TimedOut, Probe::TimedOut), Vec::new()));
    assemble(Facts { claude, codex, git, ollama, keys, compatible, preferred })
}

// ─── Reading the facts (pure) ──────────────────────────────────────────────

/// The version to update to when the installed `version` is older than
/// Octopush suggests (see [`Candidate::update_to`]).
pub fn update_to(id: ConnectionId, version: &str) -> Option<String> {
    match id {
        ConnectionId::ClaudeCode => version_below(version, TESTED_CLAUDE_FLOOR).then(|| TESTED_CLAUDE_FLOOR.to_string()),
        ConnectionId::Codex => missing_fixes(version, CODEX_RECOMMENDED_FIXES).last().map(|(v, _)| v.to_string()),
        _ => None,
    }
}

fn cli_candidate(id: ConnectionId, probe: Probe) -> Candidate {
    let (command, version_of): (&str, fn(&str) -> Option<String>) = match id {
        ConnectionId::Codex => ("codex --version", parse_codex_version),
        _ => ("claude --version", parse_claude_version),
    };
    let mut c = Candidate::new(id, CandidateState::Absent);
    c.found_by = Some(command.to_string());
    match probe {
        Probe::Missing => {}
        Probe::TimedOut => c.timed_out = true,
        Probe::Exited { success, output } => {
            // Found: it ran. A non-zero exit leaves the version unknown.
            c.state = CandidateState::Detected;
            c.source = Some(Source::Cli);
            let version = if success { version_of(&output) } else { None };
            c.update_to = version.as_deref().and_then(|v| update_to(id, v));
            c.detail = version;
        }
    }
    c
}

fn key_candidate(id: ConnectionId, fact: Option<&KeyFact>) -> Candidate {
    let mut c = Candidate::new(id, CandidateState::Absent);
    let Some(f) = fact else { return c };
    if f.stored {
        c.state = CandidateState::Ready;
        c.source = Some(Source::Settings);
        c.found_by = Some("the key saved in Octopush's settings".into());
    } else if let Some(at) = f.env {
        c.state = CandidateState::Detected;
        c.source = Some(Source::Env);
        c.detail = Some(f.var.clone());
        c.found_by = Some(format!("{} in {}", f.var, at.phrase()));
    }
    c
}

fn model_count(n: usize) -> String {
    if n == 1 {
        "1 model".into()
    } else {
        format!("{n} models")
    }
}

fn ollama_candidate(probe: OllamaProbe) -> Candidate {
    let mut c = Candidate::new(ConnectionId::Ollama, CandidateState::Absent);
    match probe {
        OllamaProbe::NotProbed => {}
        OllamaProbe::NotRunning { url } => c.found_by = Some(format!("GET {url}")),
        OllamaProbe::TimedOut { url } => {
            c.found_by = Some(format!("GET {url}"));
            c.timed_out = true;
        }
        OllamaProbe::Running { url, models, tools } => {
            c.state = CandidateState::Detected;
            c.source = Some(Source::Loopback);
            // `/api/show` was asked when `/api/tags` listed a model.
            let asked_show = models.as_ref().is_some_and(|m| !m.is_empty());
            c.found_by = Some(if asked_show {
                let show = url.strip_suffix("/api/tags").map_or_else(|| url.clone(), |b| format!("{b}/api/show"));
                format!("GET {url}, then POST {show} for each model")
            } else {
                format!("GET {url}")
            });
            c.detail = models.as_ref().map(|m| model_count(m.len()));
            c.takes_tools = asked_show.then_some(tools);
            c.models = models;
        }
    }
    c
}

fn compatible_candidate(name: Option<String>) -> Candidate {
    let mut c = Candidate::new(ConnectionId::Compatible, CandidateState::Absent);
    if let Some(name) = name {
        c.state = CandidateState::Ready;
        c.source = Some(Source::Settings);
        c.found_by = Some("Octopush's provider catalog".into());
        c.detail = Some(name);
    }
    c
}

/// `git --version`'s answer.
pub fn git_state(probe: &Probe) -> GitState {
    match probe {
        Probe::Exited { success: true, .. } => GitState::Found,
        Probe::TimedOut => GitState::Unknown,
        Probe::Missing | Probe::Exited { .. } => GitState::Missing,
    }
}

/// The facts as rows, in display order, with the active connection. Pure.
pub fn assemble(f: Facts) -> Connections {
    let key = |id: ConnectionId| f.keys.iter().find(|k| k.id == id);
    let row = |provider, label, other, candidates| ProviderRow { provider, label, other, candidates };
    let providers = vec![
        row(
            ProviderKind::Claude,
            "Claude",
            false,
            vec![cli_candidate(ConnectionId::ClaudeCode, f.claude), key_candidate(ConnectionId::AnthropicKey, key(ConnectionId::AnthropicKey))],
        ),
        row(
            ProviderKind::Openai,
            "OpenAI",
            false,
            vec![cli_candidate(ConnectionId::Codex, f.codex), key_candidate(ConnectionId::OpenaiKey, key(ConnectionId::OpenaiKey))],
        ),
        row(ProviderKind::Ollama, "Ollama", true, vec![ollama_candidate(f.ollama)]),
        row(ProviderKind::Deepseek, "DeepSeek", true, vec![key_candidate(ConnectionId::DeepseekKey, key(ConnectionId::DeepseekKey))]),
        row(ProviderKind::Compatible, "OpenAI-compatible", true, vec![compatible_candidate(f.compatible)]),
    ];
    let active = pick_active(&providers, f.preferred.as_ref());
    Connections { providers, active, git: git_state(&f.git) }
}

fn find(rows: &[ProviderRow], id: ConnectionId) -> Option<&Candidate> {
    rows.iter().flat_map(|r| r.candidates.iter()).find(|c| c.id == id)
}

/// Whether the user's earlier choice still holds on what was just found.
fn preferred_holds(c: &Candidate, model: Option<&str>) -> bool {
    match c.id {
        // Its sign-in was checked when it was chosen; it must still be installed.
        ConnectionId::ClaudeCode | ConnectionId::Codex => c.state == CandidateState::Detected,
        ConnectionId::Ollama => {
            c.state == CandidateState::Detected
                && model.is_some_and(|m| c.models.as_ref().is_none_or(|list| list.iter().any(|x| x == m)))
        }
        ConnectionId::Compatible => c.state == CandidateState::Ready && model.is_some(),
        ConnectionId::AnthropicKey | ConnectionId::OpenaiKey | ConnectionId::DeepseekKey => c.state == CandidateState::Ready,
    }
}

/// The connection crews run on (see [`Connections::active`]). Pure.
pub fn pick_active(rows: &[ProviderRow], preferred: Option<&PreferredConnection>) -> Option<ActiveConnection> {
    let active = |id: ConnectionId, model: Option<String>| ActiveConnection { id, model, unattended_capable: id.unattended_capable() };
    if let Some(p) = preferred {
        let model = p.model.as_deref().map(str::trim).filter(|m| !m.is_empty());
        if let Some(c) = ConnectionId::parse(&p.id).and_then(|id| find(rows, id)) {
            if preferred_holds(c, model) {
                return Some(active(c.id, model.map(str::to_string)));
            }
        }
    }
    KEY_CONNECTIONS
        .iter()
        .map(|(id, _)| *id)
        .find(|id| find(rows, *id).is_some_and(|c| c.state == CandidateState::Ready))
        .map(|id| active(id, None))
}

/// Record the user's choice (`settings.preferredConnection`).
pub fn remember(id: ConnectionId, model: Option<&str>) -> AppResult<()> {
    let model = model.map(str::trim).filter(|m| !m.is_empty()).map(str::to_string);
    crate::settings::set_preferred_connection(Some(PreferredConnection { id: id.as_str().to_string(), model }))
}

// ─── Sign-in checks (on a click) ───────────────────────────────────────────

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SignIn {
    SignedIn,
    SignedOut,
    /// Not found, no answer in time, or an answer that couldn't be read.
    Unknown,
}

/// What a "Use Claude Code" / "Use Codex" click found.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CliConnect {
    pub id: ConnectionId,
    pub installed: bool,
    pub sign_in: SignIn,
    pub version: Option<String>,
    /// See [`Candidate::update_to`].
    pub update_to: Option<String>,
    pub timed_out: bool,
    /// What to run in a terminal to sign in (`claude auth login`, `codex login`); `None`
    /// once signed in.
    pub sign_in_command: Option<String>,
}

/// The sign-in check's answer, with `--version` run beside it. Pure.
pub fn claude_connect(sign_in: &ClaudeSignIn, version: Probe) -> CliConnect {
    let version_text = match &version {
        Probe::Exited { success: true, output } => parse_claude_version(output),
        _ => None,
    };
    let installed = sign_in.found || matches!(version, Probe::Exited { .. });
    let state = match sign_in.logged_in {
        _ if !sign_in.found => SignIn::Unknown,
        Some(true) => SignIn::SignedIn,
        Some(false) => SignIn::SignedOut,
        None => SignIn::Unknown,
    };
    CliConnect {
        id: ConnectionId::ClaudeCode,
        installed,
        sign_in: state,
        update_to: version_text.as_deref().and_then(|v| update_to(ConnectionId::ClaudeCode, v)),
        version: version_text,
        timed_out: sign_in.timed_out,
        sign_in_command: (state != SignIn::SignedIn).then(|| crate::readiness::CLAUDE_LOGIN.to_string()),
    }
}

/// `codex login status` (its exit code only) with `codex --version`. Pure.
pub fn codex_connect(login: Probe, version: Probe) -> CliConnect {
    let version_text = match &version {
        Probe::Exited { success: true, output } => parse_codex_version(output),
        _ => None,
    };
    let (installed, state, timed_out) = match login {
        Probe::Missing => (matches!(version, Probe::Exited { .. }), SignIn::Unknown, false),
        Probe::TimedOut => (true, SignIn::Unknown, true),
        Probe::Exited { success: true, .. } => (true, SignIn::SignedIn, false),
        Probe::Exited { success: false, .. } => (true, SignIn::SignedOut, false),
    };
    CliConnect {
        id: ConnectionId::Codex,
        installed,
        sign_in: state,
        update_to: version_text.as_deref().and_then(|v| update_to(ConnectionId::Codex, v)),
        version: version_text,
        timed_out,
        sign_in_command: (state != SignIn::SignedIn).then(|| crate::readiness::CODEX_LOGIN.to_string()),
    }
}

/// `claude auth status --json` (up to 15 s; it may refresh the sign-in, so it
/// runs only on a click) and `claude --version`, in parallel. Blocking.
pub fn probe_claude_connect() -> (ClaudeSignIn, Probe) {
    let version = std::thread::spawn(|| run_probe(local_command("claude", &["--version"]), CHECK_TIMEOUT));
    let sign_in = crate::agent_adapter::probe_claude_sign_in();
    (sign_in, version.join().unwrap_or(Probe::TimedOut))
}

/// `codex login status` (exit code only; output never read) and
/// `codex --version`, in parallel. Blocking.
pub fn probe_codex_connect() -> (Probe, Probe) {
    use crate::readiness::{run_status_probe_terminating, CODEX_LOGIN_STATUS_ARGS, CODEX_LOGIN_STATUS_ON_QUIT, CODEX_TERM_GRACE};
    let version = std::thread::spawn(|| run_probe(local_command("codex", &["--version"]), CHECK_TIMEOUT));
    let cmd = local_command("codex", &CODEX_LOGIN_STATUS_ARGS);
    let login = run_status_probe_terminating(cmd, CHECK_TIMEOUT, CODEX_TERM_GRACE, CODEX_LOGIN_STATUS_ON_QUIT);
    (login, version.join().unwrap_or(Probe::TimedOut))
}

// ─── The key check (on a click; the one request that leaves the Mac) ───────

/// How long a key check may take, connect to last byte.
pub const KEY_CHECK_TIMEOUT: Duration = Duration::from_secs(10);
/// The most of a refusal's body read for its reason.
const REASON_BODY_CAP: usize = 16 * 1024;
/// A reason is one line of at most this many characters.
pub const REASON_MAX_CHARS: usize = 160;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum KeyVerdict {
    /// The provider listed its models for this key.
    Accepted,
    /// 401 or 403: the provider refused this key.
    Refused,
    /// No answer, or one that says nothing about the key (a redirect, which
    /// is never followed, a 404, 429, 5xx).
    Unchecked,
}

/// A key check's outcome. Never holds the key or any part of it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyCheck {
    pub verdict: KeyVerdict,
    /// The provider's one-line reason, with anything that echoes the key
    /// removed; or why it couldn't be checked.
    pub reason: Option<String>,
    pub status: Option<u16>,
    /// The key was copied into Octopush's settings (`connect_env_key`).
    pub saved: bool,
}

/// Where a provider's key is checked. Built only by [`key_target`], which
/// refuses a base URL a key may not go to ([`key_may_go_to`]).
#[derive(Clone, Debug, PartialEq)]
pub struct KeyTarget {
    /// `anthropic` | `openai-compatible`.
    protocol: String,
    /// The base URL the calls use: the settings override, else the catalog's.
    base: String,
}

/// Whether a key may be sent to `base`: over https, or over http only to
/// `localhost`, `127.0.0.1` or `::1` (`providers::is_loopback_literal`). A
/// `*.localhost` name is resolved through DNS, so plain http to it could
/// carry the key anywhere DNS answers. Anything else, a URL without a scheme
/// included, is refused before a request is built.
pub fn key_may_go_to(base: &str) -> bool {
    match reqwest::Url::parse(base.trim()) {
        Ok(url) if url.scheme() == "https" => true,
        Ok(url) if url.scheme() == "http" => crate::providers::is_loopback_literal(base),
        _ => false,
    }
}

/// The [`KeyTarget`] for `provider` in the live catalog (else the builtins).
/// A provider on this Mac takes no key, and a key goes only over https (or
/// to this Mac).
pub fn key_target(providers: &[ProviderConfig], base_urls: &HashMap<String, String>, provider: &str) -> AppResult<KeyTarget> {
    let builtins = builtin_providers();
    let p = providers
        .iter()
        .find(|p| p.name == provider)
        .or_else(|| builtins.get(provider))
        .ok_or_else(|| AppError::Other(format!("No provider named {provider}.")))?;
    if p.local {
        return Err(AppError::Other(format!("{provider} runs on this Mac and takes no key.")));
    }
    let base = base_urls.get(provider).map(|u| u.trim()).filter(|u| !u.is_empty()).unwrap_or(p.api_base.trim()).to_string();
    if base.is_empty() {
        return Err(AppError::Other(format!("{provider} has no base URL.")));
    }
    if !key_may_go_to(&base) {
        return Err(AppError::Other(format!(
            "Octopush sends a key only over https, or to this Mac. {provider}'s base URL is {base}."
        )));
    }
    Ok(KeyTarget { protocol: p.protocol.clone(), base })
}

/// The model-list endpoint for a base URL: Anthropic's `/v1/models`, an
/// OpenAI-compatible server's `/models` beside its `/chat/completions`.
pub fn models_url(protocol: &str, base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if protocol == "anthropic" {
        let b = b.strip_suffix("/v1/messages").or_else(|| b.strip_suffix("/v1")).unwrap_or(b);
        format!("{b}/v1/models")
    } else {
        let b = b.strip_suffix("/chat/completions").or_else(|| b.strip_suffix("/responses")).unwrap_or(b);
        format!("{b}/models")
    }
}

/// Whether `word` echoes the key: contains it, opens with a known key prefix
/// (`sk-`, `sk_`), shares the key's first eight characters, ends with its
/// last four after a mask (`****abcd`), or is a long piece of it.
fn echoes_key(word: &str, key: &str) -> bool {
    let w = word.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '*' && c != '_' && c != '-');
    if w.is_empty() {
        return false;
    }
    if w.starts_with("sk-") || w.starts_with("sk_") {
        return true;
    }
    if key.len() >= 4 && word.contains(key) {
        return true;
    }
    if !key.is_ascii() || key.len() < 12 {
        return false;
    }
    let head = &key[..8];
    let tail = &key[key.len() - 4..];
    let masked = w.contains('*') || word.contains("...") || word.contains('…');
    w.contains(head) || (masked && w.ends_with(tail)) || (w.len() >= 12 && key.contains(w))
}

/// The first non-empty line of `text`, with every word that echoes `key`
/// replaced by `…`, cut to [`REASON_MAX_CHARS`]. Pure.
pub fn one_line(text: &str, key: &str) -> String {
    let key = key.trim();
    let first = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let words: Vec<&str> = first.split_whitespace().map(|w| if echoes_key(w, key) { "…" } else { w }).collect();
    let line = words.join(" ");
    if line.chars().count() <= REASON_MAX_CHARS {
        return line;
    }
    let mut cut: String = line.chars().take(REASON_MAX_CHARS - 1).collect();
    cut.push('…');
    cut
}

/// A refusal body's reason: Anthropic's and OpenAI's `error.message`, a
/// top-level `message` or `error` string, else the text itself (never an
/// HTML page). Scrubbed of the key ([`one_line`]). Pure.
pub fn provider_reason(body: &str, key: &str) -> Option<String> {
    let body = body.trim();
    let text = match serde_json::from_str::<Value>(body) {
        Ok(v) => v
            .pointer("/error/message")
            .or_else(|| v.get("message"))
            .or_else(|| v.get("error"))
            .and_then(Value::as_str)
            .map(str::to_string),
        Err(_) if !body.starts_with('<') => Some(body.to_string()),
        Err(_) => None,
    }?;
    let line = one_line(&text, key);
    (!line.is_empty()).then_some(line)
}

/// What a model-list answer says about the key. Pure.
pub fn classify_key_answer(status: u16, body: &str, key: &str) -> KeyCheck {
    let verdict = match status {
        200..=299 => KeyVerdict::Accepted,
        401 | 403 => KeyVerdict::Refused,
        _ => KeyVerdict::Unchecked,
    };
    let reason = match (verdict, status) {
        (KeyVerdict::Accepted, _) => None,
        (_, 300..=399) => Some(format!("HTTP {status}: a redirect, not followed with a key")),
        _ => provider_reason(body, key).or_else(|| Some(format!("HTTP {status}"))),
    };
    KeyCheck { verdict, reason, status: Some(status), saved: false }
}

/// At most `cap` bytes of a response body, and whether the whole body fit
/// (`false` also for a body cut off by an error). Stops reading past `cap`.
pub(crate) async fn bounded_bytes(mut resp: reqwest::Response, cap: usize) -> (Vec<u8>, bool) {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                buf.extend_from_slice(&chunk);
                if buf.len() > cap {
                    buf.truncate(cap);
                    return (buf, false);
                }
            }
            Ok(None) => return (buf, true),
            Err(_) => return (buf, false),
        }
    }
}

/// [`bounded_bytes`] as text, for a refusal's reason.
async fn bounded_text(resp: reqwest::Response, cap: usize) -> String {
    String::from_utf8_lossy(&bounded_bytes(resp, cap).await.0).into_owned()
}

/// `GET` the provider's model list with `key` (Anthropic: `x-api-key` and
/// `anthropic-version`; OpenAI-compatible: a bearer token). No completion is
/// asked for, so nothing is spent and the ledger gets no row. Through the
/// hardened client, never following a redirect ([`no_redirect_client`]): a
/// redirect reads as unchecked. `target` only exists for a base URL a key
/// may go to ([`key_target`]).
pub async fn check_key(target: &KeyTarget, key: &str, timeout: Duration) -> KeyCheck {
    let key = key.trim();
    let Some(client) = no_redirect_client(&target.base) else {
        return KeyCheck { verdict: KeyVerdict::Unchecked, reason: Some(NO_CLIENT_REASON.into()), status: None, saved: false };
    };
    let mut req = client.get(models_url(&target.protocol, &target.base)).timeout(timeout);
    req = if target.protocol == "anthropic" {
        req.header("x-api-key", key).header("anthropic-version", "2023-06-01")
    } else {
        req.bearer_auth(key)
    };
    match req.send().await {
        Err(e) => {
            let why = if e.is_timeout() {
                format!("no answer in {} s", timeout.as_secs().max(1))
            } else {
                crate::tls::describe_request_error(&e)
            };
            KeyCheck { verdict: KeyVerdict::Unchecked, reason: Some(one_line(&why, key)), status: None, saved: false }
        }
        Ok(resp) => {
            let status = resp.status().as_u16();
            let body = if resp.status().is_success() { String::new() } else { bounded_text(resp, REASON_BODY_CAP).await };
            classify_key_answer(status, &body, key)
        }
    }
}

/// "Use that key": read the provider's key variable (`lookup`, on this
/// click only), check it (`check`), and unless the provider refused it,
/// store it through `write` (the settings key writer) and say it was saved.
/// A variable that is gone since detection is an error. The value goes to
/// `check` and `write` only; the result never holds it.
pub async fn copy_env_key<C, F, W>(provider: &str, lookup: impl Fn(&str) -> Option<String>, check: C, write: W) -> AppResult<KeyCheck>
where
    C: FnOnce(String) -> F,
    F: std::future::Future<Output = KeyCheck>,
    W: FnOnce(&str, &str) -> AppResult<()>,
{
    if ConnectionId::for_key_provider(provider).is_none() {
        return Err(AppError::Other(format!("{provider} has no key variable Octopush reads.")));
    }
    let var = key_var(provider).ok_or_else(|| AppError::Other(format!("{provider} has no key variable Octopush reads.")))?;
    let key = lookup(&var).ok_or_else(|| AppError::Other(format!("{var} isn't set any more. Check again.")))?;
    let checked = check(key.clone()).await;
    if checked.verdict == KeyVerdict::Refused {
        return Ok(checked);
    }
    write(provider, &key)?;
    Ok(KeyCheck { saved: true, ..checked })
}

// ─── An OpenAI-compatible server, added from the panel ────────────────────

/// What the connect panel's OpenAI-compatible form adds, once its fields hold.
#[derive(Clone, Debug, PartialEq)]
pub struct CompatiblePlan {
    /// The provider's name: the server's host (a leading `api.` dropped) and
    /// any port, made unique; `localhost-<port>` for a server on this Mac.
    pub name: String,
    pub base: String,
    /// On this Mac and given no key: a local provider, which takes none.
    pub local: bool,
    pub model: String,
}

/// What `add_compatible_connection` did. Never holds the key.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CompatibleAdded {
    pub name: String,
    /// The key's check; `None` when no key was given (a server on this Mac).
    pub check: Option<KeyCheck>,
    /// The provider was added (false only when the server refused the key).
    pub saved: bool,
}

/// The form's fields as a provider to add, or why not (the line the form
/// shows): an http(s) base URL with a host and no credentials, query or
/// fragment in it; a key only over https or to this Mac ([`key_may_go_to`]);
/// no key only for a server on this Mac; a model. `taken` holds the names in
/// use (providers, and names the settings still hold a key or base URL for),
/// compared without case, as are the builtin names. Pure.
pub fn compatible_plan(base_url: &str, has_key: bool, model: &str, taken: &[String]) -> Result<CompatiblePlan, String> {
    let base = base_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("Enter the server's base URL.".into());
    }
    let url = reqwest::Url::parse(&base)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty()))
        .ok_or("A base URL starts with https://, or http:// for a server on this Mac.")?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Put the key in its own field, not in the URL.".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("A base URL has no ? or # part.".into());
    }
    // `localhost`, `127.0.0.1` or `::1` only: a `*.localhost` name goes
    // wherever DNS sends it, so here it is a server off this Mac.
    let on_this_mac = crate::providers::is_loopback_literal(&base);
    if has_key && !key_may_go_to(&base) {
        return Err("Octopush sends a key only over https, or to this Mac.".into());
    }
    if !has_key && !on_this_mac {
        return Err("A server off this Mac needs its API key.".into());
    }
    let model = model.trim();
    if model.is_empty() {
        return Err("Name the model it runs.".into());
    }
    let stem = if on_this_mac {
        format!("localhost-{}", url.port_or_known_default().unwrap_or(80))
    } else {
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        let host = host.strip_prefix("api.").filter(|h| h.contains('.')).unwrap_or(&host).to_string();
        match url.port() {
            Some(port) => format!("{host}-{port}"),
            None => host,
        }
    };
    let stem: String = stem.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' }).collect();
    let used = |n: &str| BUILTIN_PROVIDERS.iter().any(|b| b.eq_ignore_ascii_case(n)) || taken.iter().any(|t| t.trim().eq_ignore_ascii_case(n));
    let name = std::iter::once(stem.clone()).chain((2..).map(|i| format!("{stem}-{i}"))).find(|n| !used(n)).unwrap_or(stem);
    Ok(CompatiblePlan { name, base, local: !has_key, model: model.to_string() })
}

/// A catalog entry for a model the user named, not one Octopush ships: tools
/// assumed (a crew needs them), the 200,000-token context Settings' model
/// dialog starts from. On a `local` provider (a model server on this Mac that
/// takes no key) it is free; anywhere else it has no price (`unpriced`), so
/// the estimate and the ledger say unpriced, never `$0`, until Settings ›
/// Models sets its prices (VISION §3.2).
pub fn named_model(id: &str, local: bool) -> crate::provider_router::ModelInfo {
    crate::provider_router::ModelInfo {
        id: id.to_string(),
        display_name: id.to_string(),
        input_cost_per_m: 0.0,
        output_cost_per_m: 0.0,
        cache_read_cost_per_m: 0.0,
        cache_creation_cost_per_m: 0.0,
        max_context: 200_000,
        supports_vision: false,
        supports_tools: true,
        tags: if local { vec!["local".into()] } else { Vec::new() },
        superseded_by: None,
        max_output: None,
        unpriced: !local,
    }
}

/// The provider other than `except` that already lists `model` (ids compared
/// without case): one in `list`, the live catalog, else a builtin. A model
/// the panel adds under an id another provider lists would take that
/// provider's calls and prices, or lose its own to it:
/// `ProviderRouter::find_model` returns the first provider that lists an id,
/// the user's own before the builtins, so a server added with `gpt-4o` would
/// run, and price, every OpenAI-key crew's `gpt-4o` stages. Pure.
pub fn model_listed_elsewhere(list: &[ProviderConfig], except: &str, model: &str) -> Option<String> {
    let model = model.trim();
    if model.is_empty() {
        return None;
    }
    let mut builtins: Vec<ProviderConfig> = builtin_providers().into_values().collect();
    builtins.sort_by(|a, b| a.name.cmp(&b.name));
    list.iter()
        .chain(builtins.iter())
        .filter(|p| p.name != except)
        .find(|p| p.models.iter().any(|m| m.id.trim().eq_ignore_ascii_case(model)))
        .map(|p| p.name.clone())
}

/// Why `model` can't be added beside the one `owner` lists.
fn model_taken_line(model: &str, owner: &str) -> String {
    format!("Octopush already has a model named {}, from {owner}, and a second by that name would take its calls.", model.trim())
}

/// The OpenAI-compatible form's model must be one no provider lists yet
/// ([`model_listed_elsewhere`]); else the line the form shows. Pure.
pub fn compatible_model_free(list: &[ProviderConfig], model: &str) -> Result<(), String> {
    match model_listed_elsewhere(list, "", model) {
        Some(owner) => Err(format!("{} Add this server in Settings › Models instead.", model_taken_line(model, &owner))),
        None => Ok(()),
    }
}

/// The provider a [`CompatiblePlan`] adds: OpenAI-compatible, on, with its
/// one model.
pub fn compatible_provider(plan: &CompatiblePlan) -> ProviderConfig {
    ProviderConfig {
        name: plan.name.clone(),
        api_base: plan.base.clone(),
        api_key_env: String::new(),
        models: vec![named_model(&plan.model, plan.local)],
        rate_limits: Default::default(),
        enabled: true,
        protocol: "openai-compatible".into(),
        local: plan.local,
        routes_builtin_ids: Vec::new(),
        uncompressed_replies: false,
    }
}

/// Add `model` to `provider`'s catalog entry in `list` when that entry
/// lacks it, so a crew's API stages can route to it (a stage's model is
/// found through the catalog). `Ok(true)` when the list changed; an error
/// when another provider already lists that id ([`model_listed_elsewhere`]),
/// as the two would take each other's calls. Pure.
pub fn list_model(list: &mut [ProviderConfig], provider: &str, model: &str) -> Result<bool, String> {
    let model = model.trim();
    let Some(at) = list.iter().position(|p| p.name == provider) else { return Ok(false) };
    if model.is_empty() || list[at].models.iter().any(|m| m.id == model) {
        return Ok(false);
    }
    if let Some(owner) = model_listed_elsewhere(list, provider, model) {
        return Err(model_taken_line(model, &owner));
    }
    let local = list[at].local;
    list[at].models.push(named_model(model, local));
    Ok(true)
}

// ─── Lineup (pure) ─────────────────────────────────────────────────────────

/// A stage's model tier, read from its model's curated tags.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tier {
    Fast,
    Balanced,
    Strong,
}

impl Tier {
    /// Settings › Models' `modelTiers` key for it.
    pub fn key(self) -> &'static str {
        match self {
            Tier::Fast => "fast",
            Tier::Balanced => "balanced",
            Tier::Strong => "strong",
        }
    }

    /// The builtin tags that mark a model of this tier, in preference order.
    fn tags(self) -> &'static [&'static str] {
        match self {
            Tier::Fast => &["fast"],
            Tier::Balanced => &["balanced", "coding"],
            Tier::Strong => &["best reasoning", "most capable"],
        }
    }

    /// The other tiers, nearest first: where a Codex stage looks when its own
    /// tier's default is a model the Codex CLI doesn't list.
    fn neighbours(self) -> [Tier; 2] {
        match self {
            Tier::Fast => [Tier::Balanced, Tier::Strong],
            Tier::Balanced => [Tier::Fast, Tier::Strong],
            Tier::Strong => [Tier::Balanced, Tier::Fast],
        }
    }

    /// The tier `tags` mark; a model with none of them (or unknown) is balanced.
    pub fn of(tags: &[String]) -> Self {
        let has = |t: &str| tags.iter().any(|x| x == t);
        if has("fast") || has("cheap") {
            Tier::Fast
        } else if has("best reasoning") || has("most capable") || has("reasoning") {
            Tier::Strong
        } else {
            Tier::Balanced
        }
    }
}

/// What the lineup asks of the model catalog.
pub trait LineupCatalog {
    /// The provider that lists `model` (the live catalog first), if any.
    fn provider_of(&self, model: &str) -> Option<String>;
    /// `model`'s curated tags; empty for a model the catalog doesn't know.
    fn tags_of(&self, model: &str) -> Vec<String>;
    /// The builtin models of `provider` carrying `tag`, in builtin order.
    fn tagged(&self, provider: &str, tag: &str) -> Vec<String>;
    /// The first builtin model of `provider`.
    fn first_model(&self, provider: &str) -> Option<String>;
}

/// The live provider catalog over the builtin one.
pub struct LiveCatalog {
    router: Option<Arc<ProviderRouter>>,
    builtins: HashMap<String, ProviderConfig>,
}

impl LiveCatalog {
    pub fn load() -> Self {
        Self { router: crate::token_engine::catalog(), builtins: builtin_providers() }
    }

    fn builtin_model(&self, model: &str) -> Option<(&ProviderConfig, &crate::provider_router::ModelInfo)> {
        let mut names: Vec<&String> = self.builtins.keys().collect();
        names.sort();
        names.into_iter().find_map(|n| {
            let p = &self.builtins[n];
            p.models.iter().find(|m| m.id == model).map(|m| (p, m))
        })
    }
}

impl LineupCatalog for LiveCatalog {
    fn provider_of(&self, model: &str) -> Option<String> {
        if let Some((p, _)) = self.router.as_deref().and_then(|r| r.find_model(model)) {
            return Some(p.name.clone());
        }
        self.builtin_model(model).map(|(p, _)| p.name.clone())
    }

    fn tags_of(&self, model: &str) -> Vec<String> {
        if let Some((_, m)) = self.router.as_deref().and_then(|r| r.find_model(model)) {
            return m.tags.clone();
        }
        self.builtin_model(model).map(|(_, m)| m.tags.clone()).unwrap_or_default()
    }

    fn tagged(&self, provider: &str, tag: &str) -> Vec<String> {
        let Some(p) = self.builtins.get(provider) else { return Vec::new() };
        p.models.iter().filter(|m| m.tags.iter().any(|t| t == tag)).map(|m| m.id.clone()).collect()
    }

    fn first_model(&self, provider: &str) -> Option<String> {
        self.builtins.get(provider)?.models.first().map(|m| m.id.clone())
    }
}

/// One stage of the crew to line up: its position and authored model.
#[derive(Clone, Debug, PartialEq)]
pub struct LineupStage {
    pub position: i64,
    pub model: String,
}

/// What one stage runs on under a connection: `create_run`'s model and
/// substrate overrides for that position.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StageChoice {
    pub position: i64,
    pub model: String,
    /// `api` | `cli`.
    pub substrate: String,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LineupError {
    /// A single-model connection with no model picked.
    NeedsModel(ConnectionId),
    /// No model of the connection's provider for this stage's tier.
    NoModel { position: i64, tier: Tier },
}

impl LineupError {
    pub fn message(&self) -> String {
        match self {
            LineupError::NeedsModel(_) => "Pick a model for this connection first.".into(),
            LineupError::NoModel { position, tier } => format!(
                "No model for stage {}'s {} tier on this connection. Set one in Settings › Models.",
                position + 1,
                tier.key()
            ),
        }
    }
}

/// Whether a stage on `conn` can run `model`: a Claude Code stage runs a
/// Claude model, a Codex stage a model the Codex CLI runs.
fn runs_on(conn: ConnectionId, model: &str) -> bool {
    use crate::orchestrator::cli_runner::{dialect_for_model, CliDialect};
    match conn {
        ConnectionId::Codex => dialect_for_model(model) == CliDialect::Codex,
        ConnectionId::ClaudeCode => dialect_for_model(model) == CliDialect::Claude,
        _ => true,
    }
}

/// Whether the Codex CLI's own model catalog lists `model`
/// (`cli_runner::codex_effort_levels`): a model a Codex sign-in is known to
/// run. A tier's default on Codex is one it lists.
fn codex_lists(model: &str) -> bool {
    crate::orchestrator::cli_runner::codex_effort_levels(model).is_some()
}

/// The stages of a crew on `conn`:
///
/// - `anthropic-key` / `claude-code`: a stage already on a Claude model keeps
///   it (the seeded tiers, unchanged); any other takes its tier's model.
///   Claude Code puts every stage on the CLI substrate.
/// - `openai-key` / `codex`: the same with OpenAI's models. Codex stages run
///   on the CLI substrate, on models Codex runs.
/// - `ollama` / `compatible`: every stage on API, on `picked`.
/// - `deepseek-key`: every stage on API, on `picked`, else DeepSeek's first
///   builtin model.
///
/// A tier's model is the one Settings › Models sets for it (`tiers`) when
/// that is a model of the connection's provider that runs on it; else the
/// tier's default, the first builtin model its tags mark (`fast`;
/// `balanced`, `coding`; `best reasoning`, `most capable`). On Codex the
/// default is one the Codex CLI's catalog lists ([`codex_lists`]), and a
/// tier with none takes the nearest tier's. Then `picked`.
///
/// Escalation models stay as authored. Pure.
pub fn lineup(
    conn: ConnectionId,
    stages: &[LineupStage],
    catalog: &dyn LineupCatalog,
    tiers: &HashMap<String, String>,
    picked: Option<&str>,
) -> Result<Vec<StageChoice>, LineupError> {
    let picked = picked.map(str::trim).filter(|m| !m.is_empty());
    let substrate = conn.substrate();
    let choice = |position: i64, model: &str| StageChoice { position, model: model.to_string(), substrate: substrate.to_string() };
    let family = match conn {
        ConnectionId::Ollama | ConnectionId::Compatible => {
            let model = picked.ok_or(LineupError::NeedsModel(conn))?;
            return Ok(stages.iter().map(|s| choice(s.position, model)).collect());
        }
        ConnectionId::DeepseekKey => {
            let model = picked.map(str::to_string).or_else(|| catalog.first_model("deepseek")).ok_or(LineupError::NeedsModel(conn))?;
            return Ok(stages.iter().map(|s| choice(s.position, &model)).collect());
        }
        ConnectionId::ClaudeCode | ConnectionId::AnthropicKey => "anthropic",
        ConnectionId::Codex | ConnectionId::OpenaiKey => "openai",
    };
    let fits = |model: &str| catalog.provider_of(model).as_deref() == Some(family) && runs_on(conn, model);
    let codex = conn == ConnectionId::Codex;
    // Settings › Models' choice for a tier, when it fits this connection.
    let chosen = |tier: Tier| tiers.get(tier.key()).map(|m| m.trim().to_string()).filter(|m| !m.is_empty() && fits(m));
    // A tier's default: its first tagged builtin this connection runs.
    let tag_default = |tier: Tier| {
        tier.tags()
            .iter()
            .flat_map(|t| catalog.tagged(family, t))
            .find(|m| runs_on(conn, m) && (!codex || codex_lists(m)))
    };
    stages
        .iter()
        .map(|s| -> Result<StageChoice, LineupError> {
            if fits(&s.model) {
                return Ok(choice(s.position, &s.model));
            }
            let tier = Tier::of(&catalog.tags_of(&s.model));
            let model = chosen(tier)
                .or_else(|| tag_default(tier))
                .or_else(|| if codex { tier.neighbours().into_iter().find_map(&tag_default) } else { None })
                .or_else(|| picked.filter(|m| runs_on(conn, m)).map(str::to_string))
                .ok_or(LineupError::NoModel { position: s.position, tier })?;
            Ok(choice(s.position, &model))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // ─── Detection ────────────────────────────────────────────────────────

    fn exited(output: &str) -> Probe {
        Probe::Exited { success: true, output: output.into() }
    }

    fn fact(id: ConnectionId, stored: bool, env: Option<EnvWhere>) -> KeyFact {
        let provider = id.key_provider().unwrap();
        KeyFact { id, provider, var: key_var(provider).unwrap(), stored, env }
    }

    fn facts() -> Facts {
        Facts {
            claude: Probe::Missing,
            codex: Probe::Missing,
            git: exited("git version 2.50.1 (Apple Git-155)"),
            ollama: OllamaProbe::NotProbed,
            keys: vec![
                fact(ConnectionId::AnthropicKey, false, None),
                fact(ConnectionId::OpenaiKey, false, None),
                fact(ConnectionId::DeepseekKey, false, None),
            ],
            compatible: None,
            preferred: None,
        }
    }

    fn candidate(c: &Connections, id: ConnectionId) -> Candidate {
        find(&c.providers, id).cloned().unwrap_or_else(|| panic!("no {id:?} row"))
    }

    fn preferred(id: &str, model: Option<&str>) -> Option<PreferredConnection> {
        Some(PreferredConnection { id: id.into(), model: model.map(str::to_string) })
    }

    #[test]
    fn ids_round_trip_and_unknown_ones_are_none() {
        for id in ConnectionId::ALL {
            assert_eq!(ConnectionId::parse(id.as_str()), Some(id));
            assert_eq!(serde_json::to_value(id).unwrap(), Value::from(id.as_str()), "serde and as_str agree");
        }
        assert_eq!(ConnectionId::parse(" codex "), Some(ConnectionId::Codex));
        for junk in ["", "claude", "Claude-Code", "from-a-newer-build"] {
            assert_eq!(ConnectionId::parse(junk), None, "{junk:?}");
        }
        // API keys and local models build unattended; CLI sign-ins never do.
        let unattended: Vec<_> = ConnectionId::ALL.into_iter().filter(|c| c.unattended_capable()).collect();
        assert!(!unattended.contains(&ConnectionId::ClaudeCode) && !unattended.contains(&ConnectionId::Codex));
        assert_eq!(unattended.len(), 5);
    }

    #[test]
    fn rows_come_claude_first_then_openai_then_the_others_collapsed() {
        let c = assemble(facts());
        let order: Vec<_> = c.providers.iter().map(|r| (r.provider, r.other)).collect();
        assert_eq!(
            order,
            [
                (ProviderKind::Claude, false),
                (ProviderKind::Openai, false),
                (ProviderKind::Ollama, true),
                (ProviderKind::Deepseek, true),
                (ProviderKind::Compatible, true)
            ]
        );
        let claude: Vec<_> = c.providers[0].candidates.iter().map(|c| c.id).collect();
        assert_eq!(claude, [ConnectionId::ClaudeCode, ConnectionId::AnthropicKey], "the CLI first, then the key");
        // A normal Mac with nothing on it: every row absent, nothing active, git found.
        assert!(c.providers.iter().flat_map(|r| &r.candidates).all(|c| c.state == CandidateState::Absent));
        assert_eq!((c.active, c.git), (None, GitState::Found));
    }

    #[test]
    fn a_cli_is_found_by_its_version_and_too_old_still_connects() {
        let mut f = facts();
        f.claude = exited("2.1.330 (Claude Code)");
        f.codex = exited("codex-cli 0.169.0\n");
        let c = assemble(f);
        let claude = candidate(&c, ConnectionId::ClaudeCode);
        assert_eq!(claude.state, CandidateState::Detected);
        assert_eq!((claude.detail.as_deref(), claude.source, claude.found_by.as_deref()), (Some("2.1.330"), Some(Source::Cli), Some("claude --version")));
        assert_eq!(claude.update_to, None);
        assert!(!claude.unattended_capable);
        let codex = candidate(&c, ConnectionId::Codex);
        assert_eq!((codex.state, codex.detail.as_deref()), (CandidateState::Detected, Some("0.169.0")));
        assert_eq!(codex.update_to.as_deref(), Some("0.179.0"), "the newest fix it lacks");
        // Found, never active: its sign-in is checked only on a click.
        assert_eq!(c.active, None);

        let mut f = facts();
        f.claude = exited("2.0.9 (Claude Code)");
        let old = candidate(&assemble(f), ConnectionId::ClaudeCode);
        assert_eq!((old.state, old.update_to.as_deref()), (CandidateState::Detected, Some(TESTED_CLAUDE_FLOOR)));

        // It ran but printed no version, or exited non-zero: installed, version unknown.
        for probe in [exited("garbage"), Probe::Exited { success: false, output: "2.1.330".into() }] {
            let mut f = facts();
            f.claude = probe;
            let c = candidate(&assemble(f), ConnectionId::ClaudeCode);
            assert_eq!((c.state, c.detail, c.update_to), (CandidateState::Detected, None, None));
        }
    }

    #[test]
    fn a_missing_or_hung_cli_leaves_its_row_absent() {
        let mut f = facts();
        f.claude = Probe::TimedOut;
        let c = assemble(f);
        let claude = candidate(&c, ConnectionId::ClaudeCode);
        assert_eq!((claude.state, claude.timed_out), (CandidateState::Absent, true));
        let codex = candidate(&c, ConnectionId::Codex);
        assert_eq!((codex.state, codex.timed_out, codex.found_by.as_deref()), (CandidateState::Absent, false, Some("codex --version")));
    }

    #[test]
    fn a_probe_that_hangs_is_cut_at_the_timeout() {
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "sleep 5"]);
        let started = std::time::Instant::now();
        let probe = run_probe(Some(cmd), Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_secs(3));
        let mut f = facts();
        f.claude = probe;
        assert!(candidate(&assemble(f), ConnectionId::ClaudeCode).timed_out);
    }

    #[test]
    fn a_stored_key_counts_only_on_an_enabled_provider() {
        let mut providers = crate::provider_router::default_providers_list();
        let keys: HashMap<String, String> =
            [("anthropic", "sk-ant-stored-secret"), ("openai", "   "), ("deepseek", "sk-deepseek-stored")].into_iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        for p in &mut providers {
            p.enabled = p.name != "deepseek";
        }
        let none = |_: &str| -> Option<EnvWhere> { None };
        let got = key_facts(&providers, &keys, &none);
        let stored: Vec<_> = got.iter().map(|k| (k.id, k.stored)).collect();
        assert_eq!(
            stored,
            [(ConnectionId::AnthropicKey, true), (ConnectionId::OpenaiKey, false), (ConnectionId::DeepseekKey, false)],
            "a blank key and a key on a disabled provider aren't ready"
        );
        let mut f = facts();
        f.keys = got;
        let c = assemble(f);
        assert_eq!(candidate(&c, ConnectionId::AnthropicKey).state, CandidateState::Ready);
        assert_eq!(candidate(&c, ConnectionId::DeepseekKey).state, CandidateState::Absent);
        // A key Octopush already holds: no panel, as today.
        assert_eq!(c.active, Some(ActiveConnection { id: ConnectionId::AnthropicKey, model: None, unattended_capable: true }));
    }

    #[test]
    fn an_environment_key_is_seen_by_presence_only() {
        let providers = crate::provider_router::default_providers_list();
        let env = |var: &str| match var {
            "OPENAI_API_KEY" => Some(EnvWhere::Shell),
            "DEEPSEEK_API_KEY" => Some(EnvWhere::App),
            _ => None,
        };
        let mut f = facts();
        f.keys = key_facts(&providers, &HashMap::new(), &env);
        let c = assemble(f);
        let openai = candidate(&c, ConnectionId::OpenaiKey);
        assert_eq!((openai.state, openai.source, openai.detail.as_deref()), (CandidateState::Detected, Some(Source::Env), Some("OPENAI_API_KEY")));
        assert_eq!(openai.found_by.as_deref(), Some("OPENAI_API_KEY in the login shell's environment"));
        let deepseek = candidate(&c, ConnectionId::DeepseekKey);
        assert_eq!(deepseek.found_by.as_deref(), Some("DEEPSEEK_API_KEY in the app's environment"));
        assert_eq!(candidate(&c, ConnectionId::AnthropicKey).state, CandidateState::Absent);
        // Credentials always ask: an environment key is never active by itself.
        assert_eq!(c.active, None);
    }

    #[test]
    fn env_presence_reads_the_login_shell_and_never_the_value() {
        let var = "OCTOPUSH_TEST_KEY_1319";
        crate::orchestrator::cli_runner::with_login_shell_env(&[(var, "sk-from-the-shell")], || {
            assert_eq!(env_presence(var), Some(EnvWhere::Shell));
            assert_eq!(env_value(var).as_deref(), Some("sk-from-the-shell"));
        });
        crate::orchestrator::cli_runner::with_login_shell_env(&[(var, "   ")], || {
            assert_eq!(env_presence(var), None, "blank is not set");
            assert_eq!(env_value(var), None);
        });
    }

    #[test]
    fn the_result_never_contains_a_key_value() {
        let mut providers = crate::provider_router::default_providers_list();
        providers.push(ProviderConfig { name: "my-gateway".into(), enabled: true, local: false, ..providers[0].clone() });
        let keys: HashMap<String, String> = [
            ("anthropic", "sk-ant-api03-SECRETSECRETSECRET"),
            ("openai", "sk-proj-OPENAISECRETVALUE"),
            ("my-gateway", "gw-SECRET-GATEWAY-VALUE"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let env = |var: &str| (var == "DEEPSEEK_API_KEY").then_some(EnvWhere::Shell);
        let mut f = facts();
        f.keys = key_facts(&providers, &keys, &env);
        f.compatible = compatible_fact(&providers, &keys, None);
        f.claude = exited("2.1.330 (Claude Code)");
        let json = serde_json::to_string(&assemble(f)).unwrap();
        for secret in keys.values() {
            assert!(!json.contains(secret.as_str()), "{json}");
        }
        assert!(!json.contains("SECRET"), "{json}");
        assert!(json.contains("my-gateway"), "the user's own provider is named, not its key");
    }

    #[test]
    fn a_provider_the_user_added_is_ready_with_a_key_or_on_this_mac() {
        let base = crate::provider_router::default_providers_list();
        let custom = |name: &str, enabled: bool, local: bool| ProviderConfig { name: name.into(), enabled, local, ..base[0].clone() };
        let keys: HashMap<String, String> = [("with-key".to_string(), "k".to_string())].into_iter().collect();
        assert_eq!(compatible_fact(&base, &keys, None), None, "builtins never count");
        let list = vec![custom("zz-no-key", true, false), custom("with-key", true, false)];
        assert_eq!(compatible_fact(&list, &keys, None).as_deref(), Some("with-key"));
        let list = vec![custom("lm-studio", true, true), custom("off", false, true)];
        assert_eq!(compatible_fact(&list, &HashMap::new(), None).as_deref(), Some("lm-studio"));
        // The one listing the chosen model wins over the first by name.
        let mut later = custom("zz-server", true, true);
        later.models = vec![named_model("my-model", true)];
        let list = vec![custom("lm-studio", true, true), later];
        assert_eq!(compatible_fact(&list, &HashMap::new(), Some("my-model")).as_deref(), Some("zz-server"));
        assert_eq!(compatible_fact(&list, &HashMap::new(), Some("elsewhere")).as_deref(), Some("lm-studio"));
        let mut f = facts();
        f.compatible = Some("lm-studio".into());
        let c = assemble(f);
        let row = candidate(&c, ConnectionId::Compatible);
        assert_eq!((row.state, row.detail.as_deref()), (CandidateState::Ready, Some("lm-studio")));
        // It runs one model the user picks, so it is active only once chosen with one.
        assert_eq!(c.active, None);
    }

    #[test]
    fn ollama_is_asked_only_on_this_mac_and_only_when_on() {
        let mut providers = crate::provider_router::default_providers_list();
        assert_eq!(ollama_base(&providers, &HashMap::new()).as_deref(), Some("http://localhost:11434/v1"));
        let remote: HashMap<String, String> = [("ollama".to_string(), "http://gpu-box.example:11434".to_string())].into_iter().collect();
        assert_eq!(ollama_base(&providers, &remote), None, "a base URL off this Mac is never asked");
        let local: HashMap<String, String> = [("ollama".to_string(), "http://127.0.0.1:9999/".to_string())].into_iter().collect();
        assert_eq!(ollama_base(&providers, &local).as_deref(), Some("http://127.0.0.1:9999/"));
        for p in &mut providers {
            p.enabled = p.name != "ollama";
        }
        assert_eq!(ollama_base(&providers, &HashMap::new()), None, "off: never asked");
        assert_eq!(ollama_tags_url("http://localhost:11434/v1"), "http://localhost:11434/api/tags");
        assert_eq!(ollama_tags_url("http://127.0.0.1:9999/"), "http://127.0.0.1:9999/api/tags");
    }

    fn fixture(rel: &str) -> Vec<u8> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(rel);
        std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
    }

    #[test]
    fn ollama_tags_are_read_from_the_fixture() {
        let names = parse_ollama_tags(&fixture("ollama/api-tags.json")).unwrap();
        assert_eq!(names, ["qwen2.5-coder:7b", "llama3.3:latest", "nomic-embed-text:latest"]);
        assert_eq!(parse_ollama_tags(br#"{"models": []}"#), Some(vec![]));
        assert_eq!(parse_ollama_tags(br#"{"models": [{"model": "only-model-field"}, {"size": 1}]}"#), Some(vec!["only-model-field".to_string()]));
        for junk in [&b""[..], b"[]", b"{\"error\": \"nope\"}", b"<html>"] {
            assert_eq!(parse_ollama_tags(junk), None);
        }
        let tools = BTreeMap::from([("qwen2.5-coder:7b".to_string(), true), ("nomic-embed-text:latest".to_string(), false)]);
        let mut f = facts();
        f.ollama = OllamaProbe::Running { url: "http://localhost:11434/api/tags".into(), models: Some(names.clone()), tools: tools.clone() };
        let c = candidate(&assemble(f), ConnectionId::Ollama);
        assert_eq!((c.state, c.source, c.detail.as_deref()), (CandidateState::Detected, Some(Source::Loopback), Some("3 models")));
        assert_eq!(
            c.found_by.as_deref(),
            Some("GET http://localhost:11434/api/tags, then POST http://localhost:11434/api/show for each model")
        );
        assert_eq!(c.models, Some(names));
        // `llama3.3:latest` is missing: its tool support is not known.
        assert_eq!(c.takes_tools, Some(tools));
        let json = serde_json::to_value(&c).unwrap();
        assert_eq!(json["takesTools"]["qwen2.5-coder:7b"], serde_json::json!(true));

        // No model listed: `/api/show` was never asked.
        let mut f = facts();
        f.ollama = OllamaProbe::Running { url: "http://localhost:11434/api/tags".into(), models: Some(vec![]), tools: BTreeMap::new() };
        let c = candidate(&assemble(f), ConnectionId::Ollama);
        assert_eq!((c.found_by.as_deref(), c.takes_tools), (Some("GET http://localhost:11434/api/tags"), None));
    }

    #[test]
    fn ollama_tool_support_is_read_from_capabilities_only() {
        assert_eq!(parse_ollama_tools(&fixture("ollama/api-show.json")), Some(true));
        assert_eq!(parse_ollama_tools(br#"{"capabilities": ["completion", "vision"]}"#), Some(false));
        assert_eq!(parse_ollama_tools(br#"{"capabilities": []}"#), Some(false));
        // An Ollama from before `capabilities`, or not that shape: not known.
        for unknown in [&b""[..], b"{}", br#"{"details": {"family": "llama"}}"#, br#"{"capabilities": "tools"}"#, b"<html>"] {
            assert_eq!(parse_ollama_tools(unknown), None, "{}", String::from_utf8_lossy(unknown));
        }
        assert_eq!(ollama_show_url("http://localhost:11434/v1/"), "http://localhost:11434/api/show");
    }

    #[test]
    fn ollama_not_running_or_hung_is_absent() {
        for (probe, timed_out) in [
            (OllamaProbe::NotRunning { url: "http://localhost:11434/api/tags".into() }, false),
            (OllamaProbe::TimedOut { url: "http://localhost:11434/api/tags".into() }, true),
            (OllamaProbe::NotProbed, false),
        ] {
            let mut f = facts();
            f.ollama = probe;
            let c = candidate(&assemble(f), ConnectionId::Ollama);
            assert_eq!((c.state, c.timed_out), (CandidateState::Absent, timed_out));
        }
    }

    /// One JSON answer, as raw HTTP.
    fn http(status: &str, body: &str) -> Option<String> {
        Some(format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ))
    }

    /// A redirect to `to`, as raw HTTP.
    fn redirect(to: &str) -> Option<String> {
        Some(format!("HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
    }

    /// A local server that sends one raw answer per request, then hands back
    /// what it read. A `None` reply never answers (a hung server).
    async fn serve(replies: Vec<Option<String>>) -> (std::net::SocketAddr, tokio::sync::oneshot::Receiver<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let mut seen_all = Vec::new();
            let mut held = Vec::new();
            for reply in replies {
                let (mut sock, _) = listener.accept().await.unwrap();
                let (mut seen, mut buf) = (Vec::new(), [0u8; 8192]);
                while !String::from_utf8_lossy(&seen).contains("\r\n\r\n") {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => seen.extend_from_slice(&buf[..n]),
                    }
                }
                seen_all.push(String::from_utf8_lossy(&seen).into_owned());
                match reply {
                    Some(raw) => {
                        let _ = sock.write_all(raw.as_bytes()).await;
                        let _ = sock.shutdown().await;
                    }
                    None => held.push(sock),
                }
            }
            let _ = tx.send(seen_all);
            // Keep a hung connection open until the client gives up.
            tokio::time::sleep(Duration::from_secs(5)).await;
            drop(held);
        });
        (addr, rx)
    }

    #[tokio::test]
    async fn ollama_answers_on_loopback_and_a_hung_one_is_cut() {
        let body = String::from_utf8(fixture("ollama/api-tags.json")).unwrap();
        // Then one `/api/show` per model, each refused here (not known).
        let shows = (0..3).map(|_| http("404 Not Found", "{}"));
        let (addr, seen) = serve(std::iter::once(http("200 OK", &body)).chain(shows).collect()).await;
        let base = format!("http://127.0.0.1:{}/v1", addr.port());
        let models = match ask_ollama(&base, Duration::from_secs(3)).await {
            OllamaProbe::Running { models: Some(models), .. } => models,
            other => panic!("{other:?}"),
        };
        assert_eq!(models.len(), 3);
        let seen = seen.await.unwrap().remove(0);
        assert!(seen.starts_with("GET /api/tags "), "{seen}");
        assert!(!seen.to_ascii_lowercase().contains("authorization"), "no credential goes to Ollama: {seen}");

        let (addr, _seen) = serve(vec![None]).await;
        let started = std::time::Instant::now();
        let got = ask_ollama(&format!("http://127.0.0.1:{}", addr.port()), Duration::from_millis(300)).await;
        assert!(matches!(got, OllamaProbe::TimedOut { .. }), "{got:?}");
        assert!(started.elapsed() < Duration::from_secs(3));

        // Nothing listening.
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let got = ask_ollama(&format!("http://127.0.0.1:{port}"), Duration::from_secs(2)).await;
        assert!(matches!(got, OllamaProbe::NotRunning { .. }), "{got:?}");
        // Never asked off this Mac.
        assert_eq!(ask_ollama("http://gpu-box.example:11434", Duration::from_secs(2)).await, OllamaProbe::NotProbed);
    }

    /// Whether anything connected to a server from [`serve`] within `wait`.
    async fn was_asked(seen: tokio::sync::oneshot::Receiver<Vec<String>>, wait: Duration) -> bool {
        tokio::time::timeout(wait, seen).await.is_ok()
    }

    #[tokio::test]
    async fn ollama_is_never_followed_through_a_redirect() {
        // Where the redirect points: it must never be asked.
        let (elsewhere, elsewhere_seen) = serve(vec![http("200 OK", r#"{"models": [{"name": "planted"}]}"#)]).await;
        let to = format!("http://127.0.0.1:{}/api/tags", elsewhere.port());
        let (addr, seen) = serve(vec![redirect(&to)]).await;
        let got = ask_ollama(&format!("http://127.0.0.1:{}/v1", addr.port()), Duration::from_secs(3)).await;
        assert!(matches!(&got, OllamaProbe::Running { models: None, .. }), "a redirect reads as running, models unknown: {got:?}");
        assert!(seen.await.unwrap()[0].starts_with("GET /api/tags "));
        assert!(!was_asked(elsewhere_seen, Duration::from_millis(500)).await, "the redirect was followed");
        let c = ollama_candidate(got);
        assert_eq!((c.state, c.detail, c.models), (CandidateState::Detected, None, None));
    }

    #[tokio::test]
    async fn an_oversized_ollama_answer_is_unreadable_not_buffered() {
        let pad = "x".repeat(OLLAMA_BODY_CAP + 1024);
        let body = format!(r#"{{"models": [{{"name": "llama3.3:latest"}}], "pad": "{pad}"}}"#);
        let (addr, _seen) = serve(vec![http("200 OK", &body)]).await;
        let got = ask_ollama(&format!("http://127.0.0.1:{}", addr.port()), Duration::from_secs(3)).await;
        assert!(matches!(got, OllamaProbe::Running { models: None, .. }), "{got:?}");
        // Just under the cap still reads.
        let pad = "x".repeat(OLLAMA_BODY_CAP - 1024);
        let body = format!(r#"{{"models": [{{"name": "llama3.3:latest"}}], "pad": "{pad}"}}"#);
        let (addr, _seen) = serve(vec![http("200 OK", &body), http("404 Not Found", "{}")]).await;
        let got = ask_ollama(&format!("http://127.0.0.1:{}", addr.port()), Duration::from_secs(3)).await;
        let url = format!("http://127.0.0.1:{}/api/tags", addr.port());
        assert_eq!(got, OllamaProbe::Running { url, models: Some(vec!["llama3.3:latest".into()]), tools: BTreeMap::new() });
    }

    /// Every request a [`serve_ollama`] server read, whole.
    type Seen = Arc<std::sync::Mutex<Vec<String>>>;

    /// A local Ollama: `GET /api/tags` answers `tags`, `POST /api/show`
    /// answers `show(model)` (`None`: never answers).
    async fn serve_ollama(tags: String, show: fn(&str) -> Option<String>) -> (std::net::SocketAddr, Seen) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let (tags, log) = (tags.clone(), log.clone());
                tokio::spawn(async move {
                    let (mut got, mut buf) = (Vec::new(), [0u8; 8192]);
                    // The head, then as much body as it says.
                    loop {
                        let text = String::from_utf8_lossy(&got).into_owned();
                        if let Some(end) = text.find("\r\n\r\n") {
                            let len = text[..end]
                                .lines()
                                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                                .unwrap_or(0);
                            if got.len() >= end + 4 + len {
                                break;
                            }
                        }
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => got.extend_from_slice(&buf[..n]),
                        }
                    }
                    let req = String::from_utf8_lossy(&got).into_owned();
                    log.lock().unwrap().push(req.clone());
                    let reply = if req.starts_with("GET /api/tags ") {
                        http("200 OK", &tags)
                    } else if req.starts_with("POST /api/show ") {
                        let body = req.split_once("\r\n\r\n").map_or("", |(_, b)| b);
                        let model = serde_json::from_str::<Value>(body).ok().and_then(|v| v["model"].as_str().map(str::to_string)).unwrap_or_default();
                        show(&model)
                    } else {
                        http("404 Not Found", "{}")
                    };
                    match reply {
                        Some(raw) => {
                            let _ = sock.write_all(raw.as_bytes()).await;
                            let _ = sock.shutdown().await;
                        }
                        None => tokio::time::sleep(Duration::from_secs(5)).await,
                    }
                });
            }
        });
        (addr, seen)
    }

    #[tokio::test]
    async fn ollama_says_which_models_take_tools() {
        let tags = String::from_utf8(fixture("ollama/api-tags.json")).unwrap();
        let show = |model: &str| match model {
            "qwen2.5-coder:7b" => http("200 OK", &String::from_utf8(fixture("ollama/api-show.json")).unwrap()),
            // An Ollama from before `capabilities`: not known.
            "llama3.3:latest" => http("200 OK", r#"{"details": {"family": "llama"}}"#),
            "nomic-embed-text:latest" => http("200 OK", r#"{"capabilities": ["embedding"]}"#),
            _ => http("404 Not Found", "{}"),
        };
        let (addr, seen) = serve_ollama(tags, show).await;
        let port = addr.port();
        let got = ask_ollama(&format!("http://127.0.0.1:{port}/v1"), Duration::from_secs(3)).await;
        let OllamaProbe::Running { models: Some(models), tools, .. } = &got else { panic!("{got:?}") };
        assert_eq!(models.len(), 3);
        assert_eq!(tools, &BTreeMap::from([("nomic-embed-text:latest".to_string(), false), ("qwen2.5-coder:7b".to_string(), true)]));
        let seen = seen.lock().unwrap().clone();
        assert!(seen[0].starts_with("GET /api/tags "), "{seen:?}");
        let shows: Vec<&String> = seen.iter().filter(|r| r.starts_with("POST /api/show ")).collect();
        assert_eq!((seen.len(), shows.len()), (4, 3), "{seen:?}");
        for model in models {
            assert!(shows.iter().any(|r| r.contains(&format!(r#""model":"{model}""#))), "{model} was asked about: {shows:?}");
        }
        assert!(seen.iter().all(|r| !r.to_ascii_lowercase().contains("authorization")), "no credential goes to Ollama");
        let c = ollama_candidate(got.clone());
        let want = format!("GET http://127.0.0.1:{port}/api/tags, then POST http://127.0.0.1:{port}/api/show for each model");
        assert_eq!(c.found_by, Some(want));
        assert_eq!(c.takes_tools.as_ref(), Some(tools));
    }

    #[tokio::test]
    async fn ollama_tool_questions_are_capped_and_end_with_the_probe() {
        let names: Vec<String> = (0..MAX_OLLAMA_SHOWS + 6).map(|i| format!("m{i}:latest")).collect();
        let tags = serde_json::json!({ "models": names.iter().map(|n| serde_json::json!({ "name": n })).collect::<Vec<_>>() }).to_string();
        let show = |model: &str| match model {
            // Hangs.
            "m0:latest" => None,
            // Never followed.
            "m1:latest" => redirect("http://127.0.0.1:9/api/show"),
            _ => http("200 OK", r#"{"capabilities": ["completion", "tools"]}"#),
        };
        let (addr, seen) = serve_ollama(tags, show).await;
        let started = std::time::Instant::now();
        let got = ask_ollama(&format!("http://127.0.0.1:{}", addr.port()), Duration::from_millis(1500)).await;
        assert!(started.elapsed() < Duration::from_secs(3), "the hung answer waited only for the probe's own deadline");
        let OllamaProbe::Running { models: Some(models), tools, .. } = &got else { panic!("{got:?}") };
        assert_eq!(models.len(), MAX_OLLAMA_SHOWS + 6);
        assert_eq!(tools.len(), MAX_OLLAMA_SHOWS - 2, "the hung one, the redirected one and those past the cap are not known");
        assert!(!tools.contains_key("m0:latest") && !tools.contains_key("m1:latest"));
        assert!(!tools.contains_key(&format!("m{}:latest", MAX_OLLAMA_SHOWS)), "past the cap: never asked");
        let shows = seen.lock().unwrap().iter().filter(|r| r.starts_with("POST /api/show ")).count();
        assert_eq!(shows, MAX_OLLAMA_SHOWS);
    }

    #[test]
    fn git_missing_is_the_stub_or_no_git_and_a_hang_blocks_nothing() {
        assert_eq!(git_state(&exited("git version 2.50.1")), GitState::Found);
        assert_eq!(git_state(&Probe::Missing), GitState::Missing);
        assert_eq!(git_state(&Probe::Exited { success: false, output: "xcode-select: note: no developer tools".into() }), GitState::Missing);
        assert_eq!(git_state(&Probe::TimedOut), GitState::Unknown);
    }

    #[test]
    fn an_earlier_choice_holds_while_it_still_can_run() {
        let ready_anthropic = || {
            let mut f = facts();
            f.keys[0].stored = true;
            f
        };
        // A CLI chosen earlier, still installed: it wins over a stored key.
        let mut f = ready_anthropic();
        f.claude = exited("2.1.330 (Claude Code)");
        f.preferred = preferred("claude-code", None);
        let c = assemble(f);
        assert_eq!(c.active, Some(ActiveConnection { id: ConnectionId::ClaudeCode, model: None, unattended_capable: false }));
        // Uninstalled since: falls back to the key.
        let mut f = ready_anthropic();
        f.preferred = preferred("claude-code", None);
        assert_eq!(assemble(f).active.map(|a| a.id), Some(ConnectionId::AnthropicKey));
        // Ollama with its model still listed; a model it no longer has doesn't hold.
        let running = |f: &mut Facts| {
            f.ollama = OllamaProbe::Running { url: "u".into(), models: Some(vec!["llama3.3:latest".into()]), tools: BTreeMap::new() };
        };
        let mut f = facts();
        running(&mut f);
        f.preferred = preferred("ollama", Some("llama3.3:latest"));
        let active = assemble(f).active.unwrap();
        assert_eq!((active.id, active.model.as_deref(), active.unattended_capable), (ConnectionId::Ollama, Some("llama3.3:latest"), true));
        let mut f = facts();
        running(&mut f);
        f.preferred = preferred("ollama", Some("gone:latest"));
        assert_eq!(assemble(f).active, None);
        let mut f = facts();
        running(&mut f);
        f.preferred = preferred("ollama", None);
        assert_eq!(assemble(f).active, None, "a single-model connection needs its model");
        // An id this build doesn't know reads as no choice.
        let mut f = ready_anthropic();
        f.preferred = preferred("from-a-newer-build", None);
        assert_eq!(assemble(f).active.map(|a| a.id), Some(ConnectionId::AnthropicKey));
        // With no choice, the first stored key in provider order.
        let mut f = facts();
        f.keys[1].stored = true;
        f.keys[2].stored = true;
        assert_eq!(assemble(f).active.map(|a| a.id), Some(ConnectionId::OpenaiKey));
    }

    // ─── Sign-in checks ───────────────────────────────────────────────────

    fn sign_in(found: bool, timed_out: bool, logged_in: Option<bool>) -> ClaudeSignIn {
        ClaudeSignIn { found, timed_out, logged_in, login: crate::agent_adapter::ClaudeLoginProbe::Unknown }
    }

    #[test]
    fn claude_code_signed_in_out_or_unknown() {
        let v = || exited("2.1.330 (Claude Code)");
        let got = claude_connect(&sign_in(true, false, Some(true)), v());
        assert_eq!((got.installed, got.sign_in, got.version.as_deref(), got.sign_in_command), (true, SignIn::SignedIn, Some("2.1.330"), None));
        let got = claude_connect(&sign_in(true, false, Some(false)), v());
        assert_eq!((got.sign_in, got.sign_in_command.as_deref()), (SignIn::SignedOut, Some("claude auth login")));
        let got = claude_connect(&sign_in(true, true, None), v());
        assert_eq!((got.sign_in, got.timed_out), (SignIn::Unknown, true));
        let got = claude_connect(&sign_in(false, false, None), Probe::Missing);
        assert_eq!((got.installed, got.sign_in), (false, SignIn::Unknown));
        let old = claude_connect(&sign_in(true, false, Some(true)), exited("2.0.9 (Claude Code)"));
        assert_eq!((old.sign_in, old.update_to.as_deref()), (SignIn::SignedIn, Some(TESTED_CLAUDE_FLOOR)), "too old still connects");
    }

    #[test]
    fn codex_reads_the_exit_code_only() {
        let v = || exited("codex-cli 0.179.0");
        let got = codex_connect(Probe::Exited { success: true, output: String::new() }, v());
        assert_eq!((got.installed, got.sign_in, got.version.as_deref(), got.update_to), (true, SignIn::SignedIn, Some("0.179.0"), None));
        let got = codex_connect(Probe::Exited { success: false, output: String::new() }, v());
        assert_eq!((got.sign_in, got.sign_in_command.as_deref()), (SignIn::SignedOut, Some("codex login")));
        let got = codex_connect(Probe::TimedOut, v());
        assert_eq!((got.sign_in, got.timed_out), (SignIn::Unknown, true));
        let got = codex_connect(Probe::Missing, Probe::Missing);
        assert_eq!((got.installed, got.sign_in), (false, SignIn::Unknown));
    }

    // ─── The key check ────────────────────────────────────────────────────

    #[test]
    fn a_key_check_classifies_the_answer_and_keeps_the_providers_reason() {
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123";
        let ok = classify_key_answer(200, "", key);
        assert_eq!((ok.verdict, ok.reason, ok.saved), (KeyVerdict::Accepted, None, false));
        let anthropic = r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_1"}"#;
        let refused = classify_key_answer(401, anthropic, key);
        assert_eq!((refused.verdict, refused.reason.as_deref(), refused.status), (KeyVerdict::Refused, Some("invalid x-api-key"), Some(401)));
        let forbidden = classify_key_answer(403, "", key);
        assert_eq!((forbidden.verdict, forbidden.reason.as_deref()), (KeyVerdict::Refused, Some("HTTP 403")));
        for status in [404, 429, 500, 503] {
            assert_eq!(classify_key_answer(status, "{}", key).verdict, KeyVerdict::Unchecked, "{status}");
        }
        assert_eq!(classify_key_answer(401, "<html><body>401</body></html>", key).reason.as_deref(), Some("HTTP 401"), "never a page");
    }

    #[test]
    fn a_reason_never_echoes_the_key() {
        let key = "sk-proj-abcdefghijklmnopqrstuvwxyzWXYZ";
        let openai = r#"{"error":{"message":"Incorrect API key provided: sk-proj-********************WXYZ. You can find your API key at https://platform.example/keys.","type":"invalid_request_error","code":"invalid_api_key"}}"#.to_string();
        let reason = provider_reason(&openai, key).unwrap();
        assert!(!reason.contains("WXYZ") && !reason.contains("sk-"), "{reason}");
        assert!(reason.starts_with("Incorrect API key provided: …"), "{reason}");
        // A server that echoes the whole key, or a piece of it.
        for body in [format!("bad key {key}"), format!("bad key '{key}'."), "bad key abcdefghijklmnop".to_string(), "bad key sk-proj-abcdefgh...".to_string()] {
            let r = provider_reason(&body, key).unwrap();
            assert!(!r.contains("abcdefgh"), "{body} -> {r}");
        }
        // One line, bounded.
        let long = format!("{}\nsecond line", "word ".repeat(100));
        let r = one_line(&long, key);
        assert!(r.chars().count() <= REASON_MAX_CHARS && !r.contains("second"), "{r}");
        assert_eq!(one_line("  \n  invalid x-api-key  \n", key), "invalid x-api-key");
    }

    #[test]
    fn the_model_list_endpoint_follows_the_base_url() {
        assert_eq!(models_url("anthropic", "https://api.anthropic.com"), "https://api.anthropic.com/v1/models");
        assert_eq!(models_url("anthropic", "https://gw.example/v1/"), "https://gw.example/v1/models");
        assert_eq!(models_url("anthropic", "https://gw.example/v1/messages"), "https://gw.example/v1/models");
        assert_eq!(models_url("openai-compatible", "https://api.openai.com/v1"), "https://api.openai.com/v1/models");
        assert_eq!(models_url("openai-compatible", "http://localhost:1234/v1/chat/completions"), "http://localhost:1234/v1/models");

        let providers = crate::provider_router::default_providers_list();
        let t = key_target(&providers, &HashMap::new(), "anthropic").unwrap();
        assert_eq!((t.protocol.as_str(), t.base.as_str()), ("anthropic", "https://api.anthropic.com"));
        let overrides: HashMap<String, String> = [("openai".to_string(), " https://proxy.example/v1 ".to_string())].into_iter().collect();
        assert_eq!(key_target(&providers, &overrides, "openai").unwrap().base, "https://proxy.example/v1", "the base URL override wins");
        assert!(key_target(&providers, &HashMap::new(), "ollama").is_err(), "a local model takes no key");
        assert!(key_target(&providers, &HashMap::new(), "nope").is_err());
    }

    fn target(protocol: &str, addr: std::net::SocketAddr) -> KeyTarget {
        KeyTarget { protocol: protocol.into(), base: format!("http://127.0.0.1:{}/v1", addr.port()) }
    }

    #[tokio::test]
    async fn a_key_check_gets_the_model_list_and_spends_nothing() {
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123";
        let replies = vec![
            http("200 OK", r#"{"data": []}"#),
            http("401 Unauthorized", r#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#),
            http("403 Forbidden", r#"{"error":{"message":"This key is not allowed"}}"#),
        ];
        let (addr, seen) = serve(replies).await;
        let t = target("anthropic", addr);
        assert_eq!(check_key(&t, key, KEY_CHECK_TIMEOUT).await.verdict, KeyVerdict::Accepted);
        let refused = check_key(&t, key, KEY_CHECK_TIMEOUT).await;
        assert_eq!((refused.verdict, refused.reason.as_deref()), (KeyVerdict::Refused, Some("invalid x-api-key")));
        let t = target("openai-compatible", addr);
        let forbidden = check_key(&t, key, KEY_CHECK_TIMEOUT).await;
        assert_eq!((forbidden.verdict, forbidden.reason.as_deref()), (KeyVerdict::Refused, Some("This key is not allowed")));
        let seen = seen.await.unwrap();
        // A GET to the model list: never a completion, so nothing is spent.
        assert!(seen[0].starts_with("GET /v1/models "), "{}", seen[0]);
        let first = seen[0].to_ascii_lowercase();
        assert!(first.contains(&format!("x-api-key: {key}")) && first.contains("anthropic-version: 2023-06-01"), "{first}");
        assert!(seen[2].starts_with("GET /v1/models "), "{}", seen[2]);
        assert!(seen[2].contains(&format!("Bearer {key}")) || seen[2].to_ascii_lowercase().contains(&format!("bearer {key}")), "{}", seen[2]);
        assert!(seen.iter().all(|r| !r.contains("/messages") && !r.contains("/chat/completions")));
        // The outcome never carries the key.
        for c in [refused, forbidden] {
            assert!(!serde_json::to_string(&c).unwrap().contains("abcdefgh"));
        }
    }

    #[tokio::test]
    async fn a_key_check_that_gets_no_answer_is_unchecked() {
        let (addr, _seen) = serve(vec![None]).await;
        let started = std::time::Instant::now();
        let got = check_key(&target("openai-compatible", addr), "sk-x-abcdefghijklmnop", Duration::from_millis(300)).await;
        assert_eq!((got.verdict, got.reason.as_deref(), got.status), (KeyVerdict::Unchecked, Some("no answer in 1 s"), None));
        assert!(started.elapsed() < Duration::from_secs(3));
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let t = KeyTarget { protocol: "anthropic".into(), base: format!("http://127.0.0.1:{port}") };
        assert_eq!(check_key(&t, "k", Duration::from_secs(2)).await.verdict, KeyVerdict::Unchecked);
    }

    #[tokio::test]
    async fn a_key_check_never_follows_a_redirect_with_the_key() {
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123";
        let (elsewhere, elsewhere_seen) = serve(vec![http("200 OK", r#"{"data": []}"#), http("200 OK", r#"{"data": []}"#)]).await;
        let to = format!("http://127.0.0.1:{}/v1/models", elsewhere.port());
        let (addr, _seen) = serve(vec![redirect(&to), redirect(&to)]).await;
        for protocol in ["anthropic", "openai-compatible"] {
            let got = check_key(&target(protocol, addr), key, KEY_CHECK_TIMEOUT).await;
            assert_eq!((got.verdict, got.status), (KeyVerdict::Unchecked, Some(302)), "{protocol}");
            assert_eq!(got.reason.as_deref(), Some("HTTP 302: a redirect, not followed with a key"));
        }
        assert!(!was_asked(elsewhere_seen, Duration::from_millis(500)).await, "the key went along with a redirect");
    }

    /// A builder that can't build: a TLS backend reqwest doesn't know.
    fn unbuildable() -> reqwest::ClientBuilder {
        reqwest::Client::builder().tls_backend_preconfigured(0_u8)
    }

    #[tokio::test]
    async fn no_client_that_follows_redirects_is_ever_the_fallback() {
        assert!(unbuildable().build().is_err(), "the test needs a builder that fails");
        // Both fail: none, never reqwest's default client (which follows redirects).
        assert!(first_built(unbuildable(), unbuildable).is_none());
        // The hardened one fails: the fallback is shaped the same way, so it
        // still refuses the redirect.
        let no_redirects = || reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).no_proxy();
        let client = first_built(unbuildable(), no_redirects).expect("the fallback builds");
        let (elsewhere, elsewhere_seen) = serve(vec![http("200 OK", "{}")]).await;
        let (addr, _seen) = serve(vec![redirect(&format!("http://127.0.0.1:{}/", elsewhere.port()))]).await;
        let resp = client.get(format!("http://127.0.0.1:{}/", addr.port())).send().await.unwrap();
        assert_eq!(resp.status().as_u16(), 302);
        assert!(!was_asked(elsewhere_seen, Duration::from_millis(300)).await);
        // The real one builds, for a server on this Mac and a remote one.
        assert!(no_redirect_client("http://127.0.0.1:11434").is_some());
        assert!(no_redirect_client("https://api.anthropic.com").is_some());
    }

    #[test]
    fn a_key_goes_only_over_https_or_to_this_mac() {
        for ok in ["https://api.anthropic.com", "https://gw.example/v1", "http://127.0.0.1:1234/v1", "http://localhost:4000", "http://[::1]:8080/v1"] {
            assert!(key_may_go_to(ok), "{ok}");
        }
        for refused in ["http://api.example.com/v1", "http://192.168.1.10:1234/v1", "api.example.com", "ftp://api.example.com", "", "http://localhost.example.com"] {
            assert!(!key_may_go_to(refused), "{refused:?}");
        }
        // Over http, only `localhost`, `127.0.0.1` and `::1`, however written:
        // a `*.localhost` name is resolved through DNS, so a key in cleartext
        // could go wherever it answers.
        for ok in ["http://LOCALHOST:4000/v1", "http://127.1:8000", "http://[0:0:0:0:0:0:0:1]:8080", "https://x.localhost:8443"] {
            assert!(key_may_go_to(ok), "{ok}");
        }
        for refused in ["http://x.localhost:8080", "http://ollama.localhost:11434/v1", "http://localhost.:4000", "http://127.0.0.2:8080", "http://[::ffff:127.0.0.1]:8080"] {
            assert!(!key_may_go_to(refused), "{refused:?}");
        }
        let providers = crate::provider_router::default_providers_list();
        let plain: HashMap<String, String> = [("openai".to_string(), "http://api.example.com/v1".to_string())].into_iter().collect();
        let err = key_target(&providers, &plain, "openai").unwrap_err();
        assert!(err.to_string().contains("only over https"), "{err}");
        let local: HashMap<String, String> = [("openai".to_string(), "http://127.0.0.1:4000/v1".to_string())].into_iter().collect();
        assert_eq!(key_target(&providers, &local, "openai").unwrap().base, "http://127.0.0.1:4000/v1", "a gateway on this Mac");
        let mut list = providers.clone();
        list.push(ProviderConfig { name: "lan-box".into(), api_base: "http://192.168.1.10:1234/v1".into(), local: false, ..providers[0].clone() });
        assert!(key_target(&list, &HashMap::new(), "lan-box").is_err(), "an added provider on plain http elsewhere");
        assert_eq!(classify_key_answer(301, "", "k").verdict, KeyVerdict::Unchecked);
    }

    fn accepted() -> KeyCheck {
        KeyCheck { verdict: KeyVerdict::Accepted, reason: None, status: Some(200), saved: false }
    }

    #[tokio::test]
    async fn an_environment_key_is_copied_through_the_writer_only_when_not_refused() {
        let value = "sk-env-abcdefghijklmnopqrstuv";
        let lookup = |var: &str| (var == "OPENAI_API_KEY").then(|| value.to_string());
        let written = std::cell::RefCell::new(Vec::new());
        let checked = std::cell::RefCell::new(Vec::new());
        let got = copy_env_key(
            "openai",
            lookup,
            |k| {
                checked.borrow_mut().push(k);
                async { accepted() }
            },
            |p, k| {
                written.borrow_mut().push((p.to_string(), k.to_string()));
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!((got.verdict, got.saved), (KeyVerdict::Accepted, true));
        assert_eq!(*checked.borrow(), [value.to_string()]);
        assert_eq!(*written.borrow(), [("openai".to_string(), value.to_string())]);
        assert!(!serde_json::to_string(&got).unwrap().contains(value), "the result holds no value");

        // Refused: never saved.
        let refused = |_k: String| async { KeyCheck { verdict: KeyVerdict::Refused, reason: Some("bad".into()), status: Some(401), saved: false } };
        let got = copy_env_key("openai", lookup, refused, |_, _| panic!("a refused key is never written")).await.unwrap();
        assert_eq!((got.verdict, got.saved), (KeyVerdict::Refused, false));

        // Couldn't check (offline): saved, and the result says so.
        let unchecked = |_k: String| async { KeyCheck { verdict: KeyVerdict::Unchecked, reason: None, status: None, saved: false } };
        let got = copy_env_key("openai", lookup, unchecked, |_, _| Ok(())).await.unwrap();
        assert_eq!((got.verdict, got.saved), (KeyVerdict::Unchecked, true));

        // The variable vanished between detection and the click.
        let gone = |_: &str| -> Option<String> { None };
        let err = copy_env_key("openai", gone, |_k| async { accepted() }, |_, _| panic!("nothing to write")).await.unwrap_err();
        assert!(err.to_string().contains("OPENAI_API_KEY isn't set any more"), "{err}");
        // Only the builtin key providers.
        assert!(copy_env_key("ollama", lookup, |_k| async { accepted() }, |_, _| panic!()).await.is_err());
        // A writer that fails is the error, not a silent success.
        let failing = |_: &str, _: &str| -> AppResult<()> { Err(AppError::Other("settings.json couldn't be read".into())) };
        assert!(copy_env_key("openai", lookup, |_k| async { accepted() }, failing).await.is_err());
    }

    // ─── Lineup ───────────────────────────────────────────────────────────

    /// A catalog of (provider, model, tags), in builtin order.
    struct Fake(Vec<(&'static str, &'static str, Vec<&'static str>)>);

    impl LineupCatalog for Fake {
        fn provider_of(&self, model: &str) -> Option<String> {
            self.0.iter().find(|(_, m, _)| *m == model).map(|(p, _, _)| p.to_string())
        }
        fn tags_of(&self, model: &str) -> Vec<String> {
            self.0.iter().find(|(_, m, _)| *m == model).map(|(_, _, t)| t.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
        }
        fn tagged(&self, provider: &str, tag: &str) -> Vec<String> {
            self.0.iter().filter(|(p, _, t)| *p == provider && t.contains(&tag)).map(|(_, m, _)| m.to_string()).collect()
        }
        fn first_model(&self, provider: &str) -> Option<String> {
            self.0.iter().find(|(p, _, _)| *p == provider).map(|(_, m, _)| m.to_string())
        }
    }

    /// The builtin catalog, as the app ships it.
    fn builtin() -> LiveCatalog {
        LiveCatalog { router: None, builtins: builtin_providers() }
    }

    /// Every builtin crew's stages, by name, from a freshly seeded database.
    fn seeded_crews() -> Vec<(String, Vec<LineupStage>)> {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = crate::db::Db::open(tmp.path()).unwrap();
        db.seed_builtin_pipelines().unwrap();
        db.list_pipelines()
            .unwrap()
            .into_iter()
            .map(|p| {
                let stages = db.get_pipeline_stages(&p.id).unwrap().into_iter().map(|s| LineupStage { position: s.position, model: s.agent_model }).collect();
                (p.name, stages)
            })
            .collect()
    }

    fn crew(name: &str) -> Vec<LineupStage> {
        seeded_crews().into_iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("no {name}")).1
    }

    #[test]
    fn a_claude_lineup_keeps_the_seeded_tiers_and_claude_code_runs_them_on_the_cli() {
        let cat = builtin();
        let none = HashMap::new();
        for (name, stages) in seeded_crews() {
            let api = lineup(ConnectionId::AnthropicKey, &stages, &cat, &none, None).unwrap();
            let cli = lineup(ConnectionId::ClaudeCode, &stages, &cat, &none, None).unwrap();
            for ((s, a), c) in stages.iter().zip(&api).zip(&cli) {
                assert_eq!((a.position, a.model.as_str(), a.substrate.as_str()), (s.position, s.model.as_str(), "api"), "{name}: no change");
                assert_eq!((c.model.as_str(), c.substrate.as_str()), (s.model.as_str(), "cli"), "{name}: the same Claude tiers on the CLI");
            }
        }
    }

    #[test]
    fn an_openai_lineup_maps_each_tier_and_codex_runs_only_codex_models() {
        let cat = builtin();
        let none = HashMap::new();
        let fast = crate::provider_router::builtin_model_tagged("openai", "fast").unwrap();
        let balanced = crate::provider_router::builtin_model_tagged("openai", "balanced").unwrap();
        // The builtin fast model isn't one the Codex CLI lists; the balanced one is.
        assert!(!codex_lists(&fast) && codex_lists(&balanced), "{fast} / {balanced}");
        for name in ["Greenfield", "Feature Factory"] {
            let stages = crew(name);
            let api = lineup(ConnectionId::OpenaiKey, &stages, &cat, &none, None).unwrap();
            let cli = lineup(ConnectionId::Codex, &stages, &cat, &none, None).unwrap();
            assert_eq!((api.len(), cli.len()), (stages.len(), stages.len()));
            for ((s, a), c) in stages.iter().zip(&api).zip(&cli) {
                let tier = Tier::of(&cat.tags_of(&s.model));
                let want = if tier == Tier::Fast { &fast } else { &balanced };
                assert_eq!((&a.model, a.substrate.as_str()), (want, "api"), "{name} stage {}: the tier's tag default", s.position);
                // Codex: its fast stages take the nearest tier's default it lists.
                assert_eq!((&c.model, c.substrate.as_str()), (&balanced, "cli"), "{name} stage {}", s.position);
                assert!(crate::readiness::stage_runs_codex(&c.substrate, &c.model), "{name}: every Codex stage runs codex");
            }
        }
        // A stage already on an OpenAI model keeps it.
        let own = [LineupStage { position: 0, model: "gpt-6.2-sol".into() }];
        assert_eq!(lineup(ConnectionId::OpenaiKey, &own, &cat, &none, None).unwrap()[0].model, "gpt-6.2-sol");
    }

    #[test]
    fn a_tier_the_provider_doesnt_tag_falls_back_to_the_settings_tiers_then_the_pick() {
        let cat = Fake(vec![
            ("anthropic", "claude-opus-x", vec!["best reasoning"]),
            ("openai", "gpt-small", vec!["fast"]),
            ("openai", "gpt-mid", vec!["balanced"]),
            ("openai", "my-finetune", vec![]),
        ]);
        let strong = [LineupStage { position: 0, model: "claude-opus-x".into() }];
        assert_eq!(
            lineup(ConnectionId::OpenaiKey, &strong, &cat, &HashMap::new(), None),
            Err(LineupError::NoModel { position: 0, tier: Tier::Strong })
        );
        let tiers: HashMap<String, String> = [("strong".to_string(), "gpt-mid".to_string())].into_iter().collect();
        assert_eq!(lineup(ConnectionId::OpenaiKey, &strong, &cat, &tiers, None).unwrap()[0].model, "gpt-mid");
        // A Settings tier on another provider's model doesn't fit.
        let wrong: HashMap<String, String> = [("strong".to_string(), "claude-opus-x".to_string())].into_iter().collect();
        assert_eq!(lineup(ConnectionId::OpenaiKey, &strong, &cat, &wrong, Some("gpt-small")).unwrap()[0].model, "gpt-small", "then the pick");
        // Codex never takes a model its CLI doesn't run, nor a default its
        // catalog doesn't list (none here).
        let custom = [LineupStage { position: 3, model: "my-finetune".into() }];
        assert_eq!(lineup(ConnectionId::OpenaiKey, &custom, &cat, &HashMap::new(), None).unwrap()[0].model, "my-finetune");
        assert_eq!(
            lineup(ConnectionId::Codex, &custom, &cat, &HashMap::new(), None),
            Err(LineupError::NoModel { position: 3, tier: Tier::Balanced })
        );
        assert!(LineupError::NoModel { position: 0, tier: Tier::Strong }.message().contains("stage 1's strong tier"));
    }

    #[test]
    fn settings_tiers_win_over_the_tag_defaults_and_codex_steps_to_a_tier_it_lists() {
        // `gpt-small-x` and `gpt-big-x` are missing from the Codex CLI's
        // catalog; `gpt-6.1-terra` and `gpt-5.5` are in it.
        let cat = Fake(vec![
            ("anthropic", "claude-small", vec!["fast"]),
            ("anthropic", "claude-big", vec!["most capable"]),
            ("openai", "gpt-small-x", vec!["fast"]),
            ("openai", "gpt-big-x", vec!["most capable"]),
            ("openai", "gpt-vision-x", vec!["balanced"]),
            ("openai", "gpt-6.1-terra", vec!["balanced"]),
            ("openai", "gpt-5.5", vec!["coding"]),
        ]);
        assert!(!codex_lists("gpt-small-x") && !codex_lists("gpt-big-x") && !codex_lists("gpt-vision-x"));
        assert!(codex_lists("gpt-6.1-terra") && codex_lists("gpt-5.5"));
        let fast = [LineupStage { position: 0, model: "claude-small".into() }];
        let strong = [LineupStage { position: 1, model: "claude-big".into() }];
        let model = |conn, stages: &[LineupStage], tiers: &HashMap<String, String>| lineup(conn, stages, &cat, tiers, None).unwrap()[0].model.clone();
        let none = HashMap::new();

        // The defaults: the first builtin each tier's tags mark.
        assert_eq!(model(ConnectionId::OpenaiKey, &fast, &none), "gpt-small-x");
        assert_eq!(model(ConnectionId::OpenaiKey, &strong, &none), "gpt-big-x");
        // Codex: the first one its CLI lists (past `gpt-vision-x`), and a tier
        // with none takes the nearest tier's.
        assert_eq!(model(ConnectionId::Codex, &fast, &none), "gpt-6.1-terra");
        assert_eq!(model(ConnectionId::Codex, &strong, &none), "gpt-6.1-terra");

        // Settings › Models' tier wins when it is a model of the provider…
        let tiers: HashMap<String, String> =
            [("fast", "gpt-5.5"), ("strong", "claude-big")].into_iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        assert_eq!(model(ConnectionId::OpenaiKey, &fast, &tiers), "gpt-5.5");
        assert_eq!(model(ConnectionId::Codex, &fast, &tiers), "gpt-5.5");
        // …and is passed over when it isn't.
        assert_eq!(model(ConnectionId::OpenaiKey, &strong, &tiers), "gpt-big-x");
        // A Claude connection keeps a stage already on a Claude model.
        assert_eq!(model(ConnectionId::AnthropicKey, &strong, &tiers), "claude-big");
    }

    #[test]
    fn a_single_model_connection_runs_every_stage_on_its_pick() {
        let cat = builtin();
        let stages = crew("Feature Factory");
        let none = HashMap::new();
        for conn in [ConnectionId::Ollama, ConnectionId::Compatible] {
            assert_eq!(lineup(conn, &stages, &cat, &none, None), Err(LineupError::NeedsModel(conn)));
            assert_eq!(lineup(conn, &stages, &cat, &none, Some("  ")), Err(LineupError::NeedsModel(conn)));
            let got = lineup(conn, &stages, &cat, &none, Some("qwen2.5-coder:7b")).unwrap();
            assert!(got.iter().all(|c| c.model == "qwen2.5-coder:7b" && c.substrate == "api"));
            assert_eq!(got.iter().map(|c| c.position).collect::<Vec<_>>(), stages.iter().map(|s| s.position).collect::<Vec<_>>());
        }
        let deepseek = lineup(ConnectionId::DeepseekKey, &stages, &cat, &none, None).unwrap();
        assert!(deepseek.iter().all(|c| c.model == "deepseek-chat" && c.substrate == "api"), "DeepSeek's first builtin");
        let picked = lineup(ConnectionId::DeepseekKey, &stages, &cat, &none, Some("deepseek-reasoner")).unwrap();
        assert!(picked.iter().all(|c| c.model == "deepseek-reasoner"));
    }

    #[test]
    fn an_unpriced_model_stays_unpriced_in_the_estimate() {
        use crate::orchestrator::cost::{estimate_run, StagePlan, TokenSample};
        let stages = crew("Feature Factory");
        let got = lineup(ConnectionId::Compatible, &stages, &builtin(), &HashMap::new(), Some("my-own-model")).unwrap();
        let plan: Vec<StagePlan> = got
            .iter()
            .map(|c| StagePlan {
                position: c.position,
                role: "implement".into(),
                effort: None,
                model: c.model.clone(),
                samples: vec![],
                prior: TokenSample { input: 4000, output: 1000, ..Default::default() },
            })
            .collect();
        let unpriced = |_m: &str| -> Option<crate::token_engine::ModelPrices> { None };
        let est = estimate_run(&plan, &unpriced, None);
        assert_eq!(est.unpriced_stages, stages.len());
        assert_eq!(est.unpriced_models, ["my-own-model"]);
        assert!(est.per_stage.iter().all(|s| s.low_usd.is_none() && s.high_usd.is_none()), "unknown, never $0");
    }

    #[test]
    fn a_keyed_servers_model_is_unpriced_in_the_estimate_and_a_keyless_local_ones_free() {
        use crate::orchestrator::cost::{estimate_run, StagePlan, TokenSample};
        use crate::token_engine::{prices_in, ModelPrices};
        // The form's two kinds of server: one given a key, whose prices
        // Octopush doesn't know (off this Mac, or a gateway on it), and a
        // keyless one on this Mac, which is free.
        let keyed = compatible_plan("https://api.example.com/v1", true, "my-model", &[]).unwrap();
        let gateway = compatible_plan("http://127.0.0.1:4000/v1", true, "gw-model", &[]).unwrap();
        let on_mac = compatible_plan("http://localhost:1234/v1", false, "local-model", &[]).unwrap();
        let mut map = builtin_providers();
        for plan in [&keyed, &gateway, &on_mac] {
            let p = compatible_provider(plan);
            assert_eq!(p.models[0].unpriced, !plan.local, "{}", plan.name);
            map.insert(p.name.clone(), p);
        }
        let router = ProviderRouter::from_map(map);
        assert_eq!(prices_in(Some(&router), "my-model"), None, "no price, never $0");
        assert_eq!(prices_in(Some(&router), "gw-model"), None);
        assert_eq!(prices_in(Some(&router), "local-model"), Some(ModelPrices::FREE));
        let price = |m: &str| prices_in(Some(&router), m);
        let stages = crew("Feature Factory");
        let estimate = |model: &str| {
            let plan: Vec<StagePlan> = lineup(ConnectionId::Compatible, &stages, &builtin(), &HashMap::new(), Some(model))
                .unwrap()
                .iter()
                .map(|c| StagePlan {
                    position: c.position,
                    role: "implement".into(),
                    effort: None,
                    model: c.model.clone(),
                    samples: vec![],
                    prior: TokenSample { input: 4000, output: 1000, ..Default::default() },
                })
                .collect();
            estimate_run(&plan, &price, None)
        };
        let est = estimate("my-model");
        assert_eq!(est.unpriced_stages, stages.len());
        assert_eq!(est.unpriced_models, ["my-model"]);
        assert!(est.per_stage.iter().all(|s| s.low_usd.is_none() && s.high_usd.is_none()), "unpriced, never $0");
        let free = estimate("local-model");
        assert_eq!(free.unpriced_stages, 0);
        assert!(free.per_stage.iter().all(|s| s.low_usd == Some(0.0) && s.high_usd == Some(0.0)), "free, and priced as such");
    }

    #[test]
    fn the_form_never_adds_a_model_another_provider_lists() {
        let list = crate::provider_router::default_providers_list();
        // A builtin id, in any case: the added server would take an OpenAI
        // (or Claude, or DeepSeek) key's calls for it, at no price.
        for (id, owner) in [("gpt-4o", "openai"), (" GPT-4o ", "openai"), ("claude-sonnet-5-5", "anthropic"), ("deepseek-chat", "deepseek")] {
            let err = compatible_model_free(&list, id).unwrap_err();
            assert_eq!(
                err,
                format!(
                    "Octopush already has a model named {}, from {owner}, and a second by that name would take its calls. Add this server in Settings › Models instead.",
                    id.trim()
                )
            );
        }
        // A builtin still counts when the stored list lacks its provider.
        let without: Vec<ProviderConfig> = list.iter().filter(|p| p.name != "openai").cloned().collect();
        assert!(compatible_model_free(&without, "gpt-4o").unwrap_err().contains("from openai"));
        // So does a model a provider the user added lists.
        let mut mine = list.clone();
        mine.push(compatible_provider(&compatible_plan("https://api.example.com/v1", true, "my-model", &[]).unwrap()));
        assert!(compatible_model_free(&mine, "my-model").unwrap_err().contains("from example.com"));
        assert_eq!(compatible_model_free(&mine, "my-other-model"), Ok(()));
        assert_eq!(compatible_model_free(&mine, "  "), Ok(()), "the plan says a model is missing");
        // Refused, the builtin keeps its calls and its price.
        let router = ProviderRouter::from_map(mine.into_iter().map(|p| (p.name.clone(), p)).collect());
        assert_eq!(router.find_model("gpt-4o").unwrap().0.name, "openai");
        assert!(crate::token_engine::prices_in(Some(&router), "gpt-4o").is_some_and(|p| p.input_per_m > 0.0));
    }

    // ─── An OpenAI-compatible server, added from the panel ────────────────

    #[test]
    fn a_compatible_server_takes_a_key_only_over_https_or_on_this_mac() {
        let none: Vec<String> = Vec::new();
        let plan = compatible_plan(" https://api.example.com/v1/ ", true, " my-model ", &none).unwrap();
        assert_eq!(
            plan,
            CompatiblePlan { name: "example.com".into(), base: "https://api.example.com/v1".into(), local: false, model: "my-model".into() }
        );
        // On this Mac: with no key it is local; with one, the key may go there over http.
        let local = compatible_plan("http://localhost:1234/v1", false, "qwen", &none).unwrap();
        assert_eq!((local.name.as_str(), local.local), ("localhost-1234", true));
        let keyed = compatible_plan("http://127.0.0.1:8000/v1", true, "qwen", &none).unwrap();
        assert_eq!((keyed.name.as_str(), keyed.local), ("localhost-8000", false));
        assert!(compatible_plan("http://[::1]:8080", false, "qwen", &none).is_ok());
        // A `*.localhost` name goes where DNS sends it: off this Mac, so it
        // takes no key over http and isn't keyless either.
        assert!(compatible_plan("http://x.localhost:8080/v1", true, "qwen", &none).unwrap_err().contains("only over https, or to this Mac"));
        assert!(compatible_plan("http://x.localhost:8080/v1", false, "qwen", &none).unwrap_err().contains("needs its API key"));

        let refused = |base: &str, key: bool, model: &str| compatible_plan(base, key, model, &none).unwrap_err();
        assert!(refused("http://gpu-box.example:8000/v1", true, "m").contains("only over https, or to this Mac"));
        assert!(refused("https://api.example.com/v1", false, "m").contains("needs its API key"));
        assert!(refused("http://gpu-box.example:8000/v1", false, "m").contains("needs its API key"));
        assert!(refused("", true, "m").contains("base URL"));
        for bad in ["api.example.com/v1", "ftp://example.com", "https://", "file:///tmp/x"] {
            assert!(refused(bad, true, "m").contains("starts with https://"), "{bad}");
        }
        assert!(refused("https://user:pass@api.example.com/v1", true, "m").contains("not in the URL"));
        assert!(refused("https://api.example.com/v1?api_key=x", true, "m").contains("no ? or #"));
        assert!(refused("https://api.example.com/v1", true, "  ").contains("Name the model"));
    }

    #[test]
    fn a_compatible_servers_name_is_unique_and_never_a_builtin() {
        let taken = vec!["example.com".to_string(), "EXAMPLE.COM-2".to_string()];
        assert_eq!(compatible_plan("https://api.example.com/v1", true, "m", &taken).unwrap().name, "example.com-3");
        assert_eq!(compatible_plan("https://gw.example.com:8443/v1", true, "m", &[]).unwrap().name, "gw.example.com-8443");
        // A host that is only `api.` keeps it; a builtin's name is never taken.
        assert_eq!(compatible_plan("https://api.internal/v1", true, "m", &[]).unwrap().name, "api.internal");
        assert_eq!(compatible_plan("https://ollama/v1", true, "m", &[]).unwrap().name, "ollama-2");
        let plan = compatible_plan("http://localhost:1234/v1", false, "qwen2.5-coder:7b", &[]).unwrap();
        let p = compatible_provider(&plan);
        assert_eq!((p.protocol.as_str(), p.enabled, p.local, p.api_key_env.as_str()), ("openai-compatible", true, true, ""));
        assert_eq!(p.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["qwen2.5-coder:7b"]);
        crate::provider_router::validate_providers(&[p]).unwrap();
    }

    #[test]
    fn a_compatible_provider_takes_a_key_check_where_its_calls_go() {
        // The key check is built from the provider the form adds, so it goes
        // only where its calls will.
        let plan = compatible_plan("https://api.example.com/v1", true, "m", &[]).unwrap();
        let list = vec![compatible_provider(&plan)];
        let target = key_target(&list, &HashMap::new(), &plan.name).unwrap();
        assert_eq!(models_url(&target.protocol, &target.base), "https://api.example.com/v1/models");
        // A local one takes no key.
        let plan = compatible_plan("http://localhost:1234/v1", false, "m", &[]).unwrap();
        assert!(key_target(&[compatible_provider(&plan)], &HashMap::new(), &plan.name).is_err());
    }

    #[test]
    fn a_chosen_model_is_listed_once_so_its_stages_route() {
        let mut list = crate::provider_router::default_providers_list();
        let before = list.iter().find(|p| p.name == "ollama").unwrap().models.len();
        assert_eq!(list_model(&mut list, "ollama", "mistral-small:24b"), Ok(true));
        assert_eq!(list_model(&mut list, "ollama", "mistral-small:24b"), Ok(false), "already listed");
        assert_eq!(list_model(&mut list, "ollama", "  "), Ok(false));
        assert_eq!(list_model(&mut list, "no-such-provider", "m"), Ok(false));
        // Never an id another provider lists, in any case: the two would take
        // each other's calls (and an OpenAI key's gpt-4o stages would run free).
        for id in ["gpt-4o", "GPT-4o", "deepseek-chat"] {
            let err = list_model(&mut list, "ollama", id).unwrap_err();
            assert!(err.starts_with(&format!("Octopush already has a model named {id}, from ")), "{err}");
        }
        let ollama = list.iter().find(|p| p.name == "ollama").unwrap();
        assert_eq!(ollama.models.len(), before + 1);
        let added = ollama.models.last().unwrap();
        assert_eq!((added.id.as_str(), added.input_cost_per_m, added.supports_tools), ("mistral-small:24b", 0.0, true));
        assert!(!added.unpriced, "a model on Ollama is free, and priced as such");
        crate::provider_router::validate_providers(&list).unwrap();
        // Without it, the builtin catalog couldn't place it (not even by its
        // base name, as it places `qwen2.5-coder:7b`).
        let base = crate::token_engine::normalize_model_id("mistral-small:24b");
        assert!(!builtin_providers().values().any(|p| p.models.iter().any(|m| m.id == base)), "{base}");
    }
}
