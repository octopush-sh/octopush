//! Token tracking, pricing, budgets, and reporting.
//!
//! The engine has two modes for recording token usage:
//!
//! 1. **Manual** — the frontend or an IPC command explicitly records a
//!    `TokenEvent`. Useful when the UI parses structured agent output.
//!
//! 2. **PTY interception** — a lightweight scanner looks for known
//!    token-usage patterns in the raw PTY output stream (e.g. Claude
//!    Code's cost summary, API JSON `usage` blocks). This runs on the
//!    reader thread and calls `record()` when it finds a match.
//!
//! The pricing table is in-process for now; Phase 3+ will load it from
//! a user-editable config file.

use crate::db::Db;
use crate::error::AppResult;
use chrono::Utc;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;

// ─── Models ───────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TokenEvent {
    pub id: Option<i64>,
    pub session_id: String,
    pub timestamp: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub model: String,
    pub cost_usd: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TokenReport {
    pub total_input: u64,
    pub total_output: u64,
    pub total_cached: u64,
    pub total_cost_usd: f64,
    pub cost_by_session: Vec<CostEntry>,
    pub cost_by_model: Vec<CostEntry>,
    pub hourly_trend: Vec<TrendPoint>,
    pub budget_remaining: Option<u64>,
    pub projected_daily_cost: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CostEntry {
    pub label: String,
    pub cost_usd: f64,
    pub tokens: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrendPoint {
    pub hour: String,
    pub tokens: u64,
    pub cost_usd: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BudgetStatus {
    pub session_id: String,
    pub budget: Option<u64>,
    pub used: u64,
    pub remaining: Option<u64>,
    pub percent_used: Option<f64>,
}

// ─── Pricing ──────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug)]
pub enum TokenType {
    Input,
    Output,
    CacheRead,
    CacheCreation,
}

/// Normalize a raw model id to its base catalog id for pricing lookups.
/// In order, it strips:
/// - a `provider/` path prefix (LiteLLM `bedrock/…`, `anthropic/…`,
///   `ollama/…`; an inference-profile ARN's `…/` too) — everything up to the
///   last `/`;
/// - a cross-region Bedrock prefix (`us.` / `eu.` / `apac.` / `global.` /
///   `jp.` / `au.` / `ca.` / `us-gov.`) in front of `anthropic.`, and the
///   `anthropic.` vendor prefix itself;
/// - a bracketed capability suffix (`claude-opus-4-8[1m]`) and a Vertex
///   `@`-version;
/// - a Bedrock model version (`-v1:0`; a bare `-v1` only on an
///   `anthropic.` id);
/// - an Ollama `:tag` (`qwen2.5-coder:7b`, `llama3.3:latest`);
/// - a trailing dated snapshot (`-YYYYMMDD`);
///
/// then, on a `claude-` id only, maps a `.` between digits to `-`
/// (`anthropic/claude-opus-4.8` → `claude-opus-4-8`).
///
/// Lookups stay exact-match on the result: `us.anthropic.claude-opus-5-5-20261001-v1:0`
/// and `bedrock/us.anthropic.claude-sonnet-5-5-v1:0` price as their base model,
/// while an id that is merely similar does not.
pub fn normalize_model_id(model: &str) -> String {
    let mut m = model.trim();
    if let Some(idx) = m.rfind('/') {
        m = &m[idx + 1..];
    }
    for region in ["us.", "eu.", "apac.", "global.", "jp.", "au.", "ca.", "us-gov."] {
        if let Some(rest) = m.strip_prefix(region) {
            if rest.starts_with("anthropic.") {
                m = rest;
                break;
            }
        }
    }
    let bedrock = m.starts_with("anthropic.");
    if let Some(rest) = m.strip_prefix("anthropic.") {
        m = rest;
    }
    if let Some(idx) = m.find('[') {
        m = &m[..idx];
    }
    if let Some(idx) = m.find('@') {
        m = &m[..idx];
    }
    // Bedrock version: `-v<digits>:<digits>`, or a bare `-v<digits>` on a
    // Bedrock `anthropic.` id (a bare `-v3` elsewhere is part of the name —
    // `deepseek-v3`).
    if let Some(idx) = m.rfind("-v") {
        let ver = &m[idx + 2..];
        let (major, minor) = match ver.split_once(':') {
            Some((a, b)) => (a, Some(b)),
            None => (ver, None),
        };
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
        let versioned = match minor {
            Some(minor) => digits(major) && digits(minor),
            None => bedrock && digits(major),
        };
        if versioned {
            m = &m[..idx];
        }
    }
    // Ollama tag.
    if let Some(idx) = m.find(':') {
        m = &m[..idx];
    }
    // Trailing `-YYYYMMDD` (dash + exactly 8 digits at the very end).
    if m.len() > 9 {
        let tail = &m[m.len() - 9..];
        if tail.starts_with('-') && tail[1..].bytes().all(|c| c.is_ascii_digit()) {
            m = &m[..m.len() - 9];
        }
    }
    // Gateway aliases spell Claude versions with dots (`claude-opus-4.8`);
    // the catalog uses dashes. Only on `claude-` ids, so `qwen2.5-coder` and
    // `gpt-4.1` stay exact.
    if m.starts_with("claude-") && m.contains('.') {
        let b = m.as_bytes();
        return m
            .char_indices()
            .map(|(i, c)| {
                let between_digits = i > 0
                    && i + 1 < b.len()
                    && b[i - 1].is_ascii_digit()
                    && b[i + 1].is_ascii_digit();
                if c == '.' && between_digits { '-' } else { c }
            })
            .collect();
    }
    m.to_string()
}

/// Builtin per-million-token prices for a normalized model id, or `None` when
/// the id is not in the table.
///
/// Source: Anthropic's official pricing page
/// (<https://platform.claude.com/docs/en/about-claude/pricing>, fetched
/// 2026-10-29). Columns are input / 5-minute cache write / cache hit / output.
/// The 1-hour cache-write column is derived, not listed: see
/// [`one_hour_write_per_m`].
/// Every ProviderRouter builtin catalog model must appear here at the same
/// price (asserted by `builtin_catalog_matches_pricing_table` in `tests.rs`);
/// this table additionally carries older ids the catalog does not list, so
/// historical events still re-price correctly.
///
/// A model that is not here (and not in the catalog) is *unpriced* — callers
/// get `None` from [`prices_for`] and must not treat it as free. Explicitly
/// free models (Ollama, or a catalog entry priced at $0) come from the
/// catalog, not here.
pub fn builtin_prices(model: &str) -> Option<ModelPrices> {
    // (input, cache write 5m, cache hit, output) — USD per million tokens.
    let (input, cache_write, cache_hit, output) = match normalize_model_id(model).as_str() {
        // Claude Fable (and Mythos 5.2, limited availability: priced so its
        // transcripts count, but not in the catalog). Pricing page, fetched
        // 2026-11-09: Fable 5.2 and Mythos 5.2 both $8 / $10 / $0.20 / $40.
        "claude-fable-5-2" | "claude-mythos-5-2" => (8.0, 10.0, 0.20, 40.0),
        "claude-fable-5-1" => (10.0, 12.50, 0.25, 50.0),
        "claude-fable-5" => (10.0, 12.50, 1.0, 50.0),
        // Claude Opus. Opus 5.6 (released 2026-12-21): pricing page, checked
        // 2026-12-23. $4 / $5 / $0.20 / $20, 1-hour writes $8, no long-context
        // surcharge.
        "claude-opus-5-6" => (4.0, 5.0, 0.20, 20.0),
        "claude-opus-5-5" => (4.0, 5.0, 0.20, 20.0),
        "claude-opus-5" => (5.0, 6.25, 0.50, 25.0),
        "claude-opus-4-8" | "claude-opus-4-7" | "claude-opus-4-6" | "claude-opus-4-5" => {
            (5.0, 6.25, 0.50, 25.0)
        }
        "claude-opus-4-1" | "claude-opus-4" => (15.0, 18.75, 1.50, 75.0),
        // Claude Sonnet. Sonnet 5.6 (released 2026-12-21): pricing page,
        // checked 2026-12-23. $2 / $2.50 / $0.10 / $10, 1-hour writes $4, no
        // long-context surcharge.
        "claude-sonnet-5-6" => (2.0, 2.50, 0.10, 10.0),
        "claude-sonnet-5-5" => (2.0, 2.50, 0.10, 10.0),
        "claude-sonnet-5" => (2.0, 2.50, 0.20, 10.0),
        "claude-sonnet-4-6" | "claude-sonnet-4-5" | "claude-sonnet-4" => (3.0, 3.75, 0.30, 15.0),
        // Claude Haiku
        //
        // Haiku 5.5 is tiered per request: prompts over 100,000 tokens (input
        // + cache reads + cache writes) cost 0.50 / 0.625 / 0.05 / 2.50. This
        // is the <=100K tier; per-request paths (Talk director rounds, one-shot
        // AI calls, Claude Code transcripts, the PTY usage block, API-substrate
        // DIRECT stages and Talk sub-agents, and the streamed estimate of a
        // stopped, stalled or crashed Claude Code stage) apply the long tier
        // via `request_prices`. A finished Claude Code DIRECT stage books
        // Claude Code's own `total_cost_usd`, so it under-counts only if that
        // figure leaves out the >100K tier.
        "claude-haiku-5-5" => (0.10, 0.125, 0.01, 0.50),
        "claude-haiku-4-5" => (1.0, 1.25, 0.10, 5.0),
        "claude-3-5-haiku" => (0.80, 1.0, 0.08, 4.0),
        // OpenAI
        //
        // GPT-6.1 Terra: OpenAI's model page and API pricing page (fetched
        // 2026-11-10): $1 input, $0.05 cached input, $5 output, and cache
        // writes $1.25 for the default 30-minute retention ($2.50 for 12-hour,
        // which Octopush never requests).
        //
        // Every GPT-6 price here is the <=272K-input-token tier; per-request
        // paths (Talk director rounds, one-shot AI calls, API-substrate DIRECT
        // stages and Talk sub-agents) apply the long tier via
        // `request_prices`. Codex CLI stages report only turn totals and keep
        // this tier — the size of each request inside a turn is unknown — so
        // long-prompt requests there are under-counted.
        "gpt-6.1-terra" => (1.0, 1.25, 0.05, 5.0),
        // The rest of GPT-6: API pricing page (fetched 2026-11-17), the
        // short-context input / 30-minute write / cached input / output
        // columns.
        "gpt-6.2-astra" => (8.0, 10.0, 0.40, 40.0),
        // GPT-6.3 Astra, Codex's default since 0.177.3: its model page, as
        // quoted in #1646 — input / cache writes / cached input / output.
        "gpt-6.3-astra" => (8.0, 10.0, 0.40, 40.0),
        "gpt-6.2-sol" | "gpt-6.1-sol" => (2.0, 2.50, 0.10, 10.0),
        "gpt-6-astra" => (10.0, 12.50, 1.0, 50.0),
        "gpt-6-sol" => (2.0, 2.50, 0.20, 10.0),
        "gpt-6-luna" => (0.10, 0.125, 0.01, 0.50),
        // GPT-4o family: no cache-write charge, so writes cost the input price.
        "gpt-4o" => (2.50, 2.50, 1.25, 10.0),
        "gpt-4o-mini" => (0.15, 0.15, 0.075, 0.60),
        // Anything else is unknown — unpriced, not free.
        _ => return None,
    };
    Some(ModelPrices {
        input_per_m: input,
        output_per_m: output,
        cache_read_per_m: cache_hit,
        cache_creation_per_m: cache_write,
        cache_creation_1h_per_m: one_hour_write_per_m(model, input, cache_write),
    })
}

/// Where a Claude model id is served, read from its shape.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ModelPlatform {
    /// The Claude API's own ids: `claude-sonnet-4-5`, `claude-sonnet-4-5-20250929`.
    FirstParty,
    /// `anthropic.claude-opus-4-1-20250805-v1:0`, or with a cross-region
    /// prefix (`us.anthropic.…`, `global.anthropic.…`).
    Bedrock,
    /// `claude-opus-4-1@20250805`.
    Vertex,
}

/// One model with a published retirement date on one platform.
pub struct RetirementRow {
    /// The normalized first-party id the platform's ids are built on.
    pub prefix: &'static str,
    pub platform: ModelPlatform,
    /// Display name, e.g. "Opus 4.1".
    pub label: &'static str,
    /// `YYYY-MM-DD`; requests fail after this day.
    pub retires: &'static str,
    /// (id, display name) of the model to switch to. First-party rows only:
    /// a partner id is never offered a first-party one, which would silently
    /// change the provider; the user picks a model on the same platform.
    pub replacement: Option<(&'static str, &'static str)>,
}

/// Models with a published retirement date, per platform.
///
/// First-party rows: Anthropic's model deprecations page
/// (<https://platform.claude.com/docs/en/about-claude/model-deprecations>,
/// fetched 2026-11-12) and the release notes of 2026-11-23
/// (<https://platform.claude.com/docs/en/release-notes/overview>, checked
/// 2026-12-26): requests to a model past its retirement date fail.
/// That page says partner platforms set their own schedules, so a
/// first-party row never matches a Bedrock or Vertex id. Opus 4.5's notes
/// recommend Opus 5.5; the row offers Opus 5.6, the newest Opus the builtin
/// catalog lists, at the same price, so a switched crew isn't moved again.
///
/// Partner rows: Claude Code 2.1.353's changelog
/// (<https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md>),
/// "Claude Opus 4.1, which retires on Bedrock on January 8, 2027 and was
/// retired on Vertex on September 14, 2026".
pub const MODEL_RETIREMENTS: &[RetirementRow] = &[
    RetirementRow {
        prefix: "claude-sonnet-4-5",
        platform: ModelPlatform::FirstParty,
        label: "Sonnet 4.5",
        retires: "2026-11-30",
        replacement: Some(("claude-sonnet-5-5", "Sonnet 5.5")),
    },
    RetirementRow {
        prefix: "claude-opus-4-5",
        platform: ModelPlatform::FirstParty,
        label: "Opus 4.5",
        retires: "2027-01-22",
        replacement: Some(("claude-opus-5-6", "Opus 5.6")),
    },
    RetirementRow {
        prefix: "claude-opus-4-1",
        platform: ModelPlatform::Bedrock,
        label: "Opus 4.1",
        retires: "2027-01-08",
        replacement: None,
    },
    RetirementRow {
        prefix: "claude-opus-4-1",
        platform: ModelPlatform::Vertex,
        label: "Opus 4.1",
        retires: "2026-09-14",
        replacement: None,
    },
];

/// A crew model that retires — the launcher, Readiness and Routines line.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelRetirement {
    /// The id as the stage names it.
    pub model: String,
    /// Display name, e.g. "Sonnet 4.5".
    pub label: String,
    /// Where the id is served: the date is that platform's.
    pub platform: ModelPlatform,
    /// `YYYY-MM-DD`; requests fail after this day.
    pub retires: String,
    /// None on a partner platform: the user picks a model there.
    pub replacement: Option<String>,
    pub replacement_label: Option<String>,
}

/// The platform `id` is served on and the first-party id it is built on
/// (`us.anthropic.claude-opus-4-1-20250805-v1:0` → Bedrock,
/// `claude-opus-4-1-20250805`; `claude-opus-4-1@20250805` → Vertex,
/// `claude-opus-4-1`). Anything else is first-party, as is.
pub fn model_platform(id: &str) -> (ModelPlatform, &str) {
    if let Some((base, date)) = id.split_once('@') {
        if is_snapshot_date(date) {
            return (ModelPlatform::Vertex, base);
        }
    }
    // `anthropic.` alone, or after one region label (`us`, `eu`, `apac`,
    // `global`, `us-gov`).
    let bedrock = id.strip_prefix("anthropic.").or_else(|| {
        let (region, rest) = id.split_once('.')?;
        let region_ok = !region.is_empty() && region.bytes().all(|b| b.is_ascii_lowercase() || b == b'-');
        rest.strip_prefix("anthropic.").filter(|_| region_ok)
    });
    if let Some(rest) = bedrock {
        // The `-v1:0` model version, when there is one.
        let base = match rest.rsplit_once("-v") {
            Some((base, version))
                if !version.is_empty() && version.split(':').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) =>
            {
                base
            }
            _ => rest,
        };
        return (ModelPlatform::Bedrock, base);
    }
    (ModelPlatform::FirstParty, id)
}

fn is_snapshot_date(d: &str) -> bool {
    d.len() == 8 && d.bytes().all(|b| b.is_ascii_digit())
}

/// The [`MODEL_RETIREMENTS`] row for `model`, if any: a row of the id's own
/// platform whose prefix is the id's base itself, or the base followed by
/// `-` and a `YYYYMMDD` snapshot date.
pub fn model_retirement(model: &str) -> Option<ModelRetirement> {
    let (platform, base) = model_platform(model.trim());
    MODEL_RETIREMENTS
        .iter()
        .find(|row| {
            row.platform == platform
                && (base == row.prefix
                    || base.strip_prefix(row.prefix).and_then(|rest| rest.strip_prefix('-')).is_some_and(is_snapshot_date))
        })
        .map(|row| ModelRetirement {
            model: model.to_string(),
            label: row.label.to_string(),
            platform: row.platform,
            retires: row.retires.to_string(),
            replacement: row.replacement.map(|(id, _)| id.to_string()),
            replacement_label: row.replacement.map(|(_, label)| label.to_string()),
        })
}

/// The retiring models among `models`, each id once, in order.
pub fn model_retirements(models: &[String]) -> Vec<ModelRetirement> {
    let mut out: Vec<ModelRetirement> = Vec::new();
    for m in models {
        if out.iter().any(|r| r.model == *m) {
            continue;
        }
        if let Some(r) = model_retirement(m) {
            out.push(r);
        }
    }
    out
}

/// The 1-hour cache-write price per million tokens. Anthropic's pricing page
/// (fetched 2026-10-31): a 1-hour write costs 2× the model's base input
/// price, a 5-minute write 1.25× — e.g. Fable 5.1 $20 vs $12.50. Derived
/// from `input_per_m` so a user-edited catalog price scales with it. Models
/// without a 1-hour tier (non-Claude) price every write at the 5-minute rate.
pub fn one_hour_write_per_m(model: &str, input_per_m: f64, cache_creation_per_m: f64) -> f64 {
    if normalize_model_id(model).starts_with("claude-") {
        2.0 * input_per_m
    } else {
        cache_creation_per_m
    }
}

/// `usage.cache_creation.ephemeral_1h_input_tokens` — the part of
/// `cache_creation_input_tokens` written with a 1-hour TTL — clamped to that
/// total. `0` when the breakdown is missing (older Claude Code, other
/// providers): every write then prices at the 5-minute rate, as before.
pub fn one_hour_cache_writes(usage: &serde_json::Value) -> u64 {
    let total = usage.get("cache_creation_input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
    usage
        .get("cache_creation")
        .and_then(|c| c.get("ephemeral_1h_input_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        .min(total)
}

/// Builtin price of one token type, in $/token (already divided by 1M).
/// Returns `0.0` for a model the builtin table does not know — callers that
/// must tell "unknown" from "free" use [`builtin_prices`] / [`prices_for`].
pub fn cost_per_token(model: &str, tt: TokenType) -> f64 {
    let Some(p) = builtin_prices(model) else { return 0.0 };
    let per_m = match tt {
        TokenType::Input => p.input_per_m,
        TokenType::Output => p.output_per_m,
        TokenType::CacheRead => p.cache_read_per_m,
        TokenType::CacheCreation => p.cache_creation_per_m,
    };
    per_m / 1_000_000.0
}

pub fn compute_cost(
    model: &str,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
) -> f64 {
    input as f64 * cost_per_token(model, TokenType::Input)
        + output as f64 * cost_per_token(model, TokenType::Output)
        + cache_read as f64 * cost_per_token(model, TokenType::CacheRead)
        + cache_creation as f64 * cost_per_token(model, TokenType::CacheCreation)
}

/// Compute cost using explicit per-million prices from `ModelInfo`.
///
/// When `cache_read_per_m` / `cache_creation_per_m` are 0 (e.g. non-Anthropic
/// providers), those token counts are treated as normal input tokens (this is
/// the correct fall-back: if the provider doesn't track cache separately, the
/// caller already passes 0 for those counts anyway).
pub fn compute_cost_with_prices(
    input_per_m: f64,
    output_per_m: f64,
    cache_read_per_m: f64,
    cache_creation_per_m: f64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
) -> f64 {
    let eff_cache_read_per_m = if cache_read_per_m > 0.0 { cache_read_per_m } else { input_per_m };
    let eff_cache_creation_per_m = if cache_creation_per_m > 0.0 { cache_creation_per_m } else { input_per_m };

    (input as f64 * input_per_m
        + output as f64 * output_per_m
        + cache_read as f64 * eff_cache_read_per_m
        + cache_creation as f64 * eff_cache_creation_per_m)
        / 1_000_000.0
}

// ─── Pricing authority ────────────────────────────────────────────────
//
// One resolver every cost path funnels through, so the ledger, the DIRECT
// run meter, one-shot AI calls, and the PTY scanner can never disagree on a
// model's price. Resolution is catalog-first (the user-editable, cache-aware
// ProviderRouter), then the builtin hardcoded table as a legacy fallback,
// then `None` — a genuinely unknown model so the caller can flag the spend as
// unpriced instead of silently charging $0.

/// Per-million-token prices for one model.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ModelPrices {
    pub input_per_m: f64,
    pub output_per_m: f64,
    pub cache_read_per_m: f64,
    /// 5-minute cache writes.
    pub cache_creation_per_m: f64,
    /// 1-hour cache writes ([`one_hour_write_per_m`]); `0` falls back to the
    /// 5-minute rate.
    pub cache_creation_1h_per_m: f64,
}

impl ModelPrices {
    /// An explicitly free model (local, or deliberately priced at $0).
    pub const FREE: ModelPrices = ModelPrices {
        input_per_m: 0.0,
        output_per_m: 0.0,
        cache_read_per_m: 0.0,
        cache_creation_per_m: 0.0,
        cache_creation_1h_per_m: 0.0,
    };

    /// Every cache write priced at the 5-minute rate — for usage without a
    /// TTL breakdown. See [`cost_split`](Self::cost_split).
    pub fn cost(&self, input: u64, output: u64, cache_read: u64, cache_creation: u64) -> f64 {
        self.cost_split(input, output, cache_read, cache_creation, 0)
    }

    /// Cost with `cache_creation_1h` of the `cache_creation` writes (a
    /// subset, clamped to it) priced at the 1-hour rate, the rest at the
    /// 5-minute rate.
    pub fn cost_split(&self, input: u64, output: u64, cache_read: u64, cache_creation: u64, cache_creation_1h: u64) -> f64 {
        let one_hour = cache_creation_1h.min(cache_creation);
        let five_min = compute_cost_with_prices(
            self.input_per_m,
            self.output_per_m,
            self.cache_read_per_m,
            self.cache_creation_per_m,
            input,
            output,
            cache_read,
            cache_creation - one_hour,
        );
        let eff_1h_per_m = if self.cache_creation_1h_per_m > 0.0 {
            self.cache_creation_1h_per_m
        } else if self.cache_creation_per_m > 0.0 {
            self.cache_creation_per_m
        } else {
            self.input_per_m
        };
        five_min + one_hour as f64 * eff_1h_per_m / 1_000_000.0
    }
}

/// The provider catalog, loaded once and reused until `providers.json`
/// changes on disk (modified time + size), keyed by path. Pricing used to
/// call `ProviderRouter::load()` — a read, migrations and a write-back of the
/// file — on every lookup, including under the DB lock; this makes a lookup a
/// `stat` plus a map read.
pub fn catalog() -> Option<Arc<crate::provider_router::ProviderRouter>> {
    use std::collections::HashMap;
    use std::path::PathBuf;
    type Stamp = (Option<std::time::SystemTime>, u64);
    type Entry = (Stamp, Arc<crate::provider_router::ProviderRouter>);
    static CACHE: std::sync::OnceLock<Mutex<HashMap<PathBuf, Entry>>> = std::sync::OnceLock::new();
    let path = crate::provider_router::config_path();
    let stamp = |p: &PathBuf| -> Option<Stamp> {
        let md = std::fs::metadata(p).ok()?;
        Some((md.modified().ok(), md.len()))
    };
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(now) = stamp(&path) {
        let hit = cache.lock().get(&path).filter(|(s, _)| *s == now).map(|(_, r)| Arc::clone(r));
        if hit.is_some() {
            return hit;
        }
    }
    let router = Arc::new(crate::provider_router::ProviderRouter::load().ok()?);
    if let Some(after) = stamp(&path) {
        cache.lock().insert(path, (after, Arc::clone(&router)));
    }
    Some(router)
}

/// Resolve a model's prices against a given catalog (or none): a catalog
/// entry is an explicit price — `$0` included (a local Ollama model, or one
/// the user deliberately priced at zero). A `provider/model` id whose prefix
/// names a **local** catalog provider is free even when the model itself is
/// not listed. Then the builtin table; `None` means genuinely unknown.
///
/// A catalog entry marked `unpriced` (a model the connect panel added for a
/// server off this Mac, or one given a key, before Settings › Models sets
/// its prices) is `None`: its `$0` columns mean "not set", so it shows and
/// books as unpriced, never as free (VISION §3.2).
///
/// A catalog entry with a `$0` cache-write price but a non-zero input price
/// (a user-added model: Settings → Models saves `cacheCreationCostPerM: 0`)
/// prices its cache writes at the input rate, the way OpenAI-compatible
/// usage was billed before cache writes were split out of the prompt total.
/// A `$0` write column there means "not set", not "free"; an explicitly free
/// model has a `$0` input price too and stays free. Every builtin catalog
/// entry carries an explicit write price, so builtins are unaffected.
pub fn prices_in(router: Option<&crate::provider_router::ProviderRouter>, model: &str) -> Option<ModelPrices> {
    lookup_in(router, model).prices()
}

/// What looking up a model's price finds ([`lookup_in`]).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PriceLookup {
    /// A price, an explicit `$0` included.
    Priced(ModelPrices),
    /// The catalog lists the model marked `unpriced`: its price is the
    /// user's to set, so no other name's price stands in for it.
    MarkedUnpriced,
    /// Neither the catalog nor the builtin table knows the id.
    Unknown,
}

impl PriceLookup {
    pub fn prices(self) -> Option<ModelPrices> {
        match self {
            Self::Priced(p) => Some(p),
            Self::MarkedUnpriced | Self::Unknown => None,
        }
    }
}

/// A lookup with no catalog behind it (the builtin table), where no price
/// always means an id it doesn't know.
impl From<Option<ModelPrices>> for PriceLookup {
    fn from(prices: Option<ModelPrices>) -> Self {
        prices.map_or(Self::Unknown, Self::Priced)
    }
}

/// [`prices_in`], telling a model the catalog marks `unpriced` from one
/// nobody knows.
pub fn lookup_in(router: Option<&crate::provider_router::ProviderRouter>, model: &str) -> PriceLookup {
    if let Some(router) = router {
        if let Some((_, mi)) = router.find_model(model) {
            if mi.unpriced {
                return PriceLookup::MarkedUnpriced;
            }
            let write_per_m = effective_write_per_m(mi.input_cost_per_m, mi.cache_creation_cost_per_m);
            return PriceLookup::Priced(ModelPrices {
                input_per_m: mi.input_cost_per_m,
                output_per_m: mi.output_cost_per_m,
                cache_read_per_m: mi.cache_read_cost_per_m,
                cache_creation_per_m: write_per_m,
                cache_creation_1h_per_m: one_hour_write_per_m(&mi.id, mi.input_cost_per_m, write_per_m),
            });
        }
        if router.provider_for_prefix(model).is_some_and(|p| p.local) {
            return PriceLookup::Priced(ModelPrices::FREE);
        }
    }
    builtin_prices(model).into()
}

/// The ledger `cost_basis` of a row priced on its `canonical_model` because
/// its `model` has no price (#1567). Apart from `'computed'`, so the
/// re-pricer can price the row on `model` once that has a price of its own.
pub const BASIS_CANONICAL: &str = "estimated";

/// The name a Claude Code request is priced on ([`priced_name`]).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PricedName<'a> {
    /// The name every per-model rule (fast mode, long prompts) looks up too.
    pub model: &'a str,
    pub base: Option<ModelPrices>,
    /// The `cost_basis` of a row priced on it.
    pub basis: &'static str,
}

/// A Claude Code request is priced on its reported `model`. Only when nobody
/// knows that name is it priced on `canonical`, Claude Code's
/// provider-neutral name for it; a model the user's catalog marks `unpriced`
/// stays unpriced.
pub fn priced_name<'a>(
    model: &'a str,
    canonical: Option<&'a str>,
    lookup: &mut dyn FnMut(&'a str) -> PriceLookup,
) -> PricedName<'a> {
    match (lookup(model), canonical) {
        (PriceLookup::Unknown, Some(name)) => PricedName { model: name, base: lookup(name).prices(), basis: BASIS_CANONICAL },
        (own, _) => PricedName { model, base: own.prices(), basis: "computed" },
    }
}

/// A catalog cache-write price, with an unset (`$0`) column on a paid model
/// falling back to the input price (see [`prices_in`]).
pub fn effective_write_per_m(input_per_m: f64, cache_creation_per_m: f64) -> f64 {
    if cache_creation_per_m == 0.0 && input_per_m > 0.0 {
        input_per_m
    } else {
        cache_creation_per_m
    }
}

/// Resolve a model's prices, catalog-first (see [`prices_in`]). `None` means
/// the model is unknown to both the catalog and the builtin table — its
/// spend is unpriced, distinct from an explicit `$0`.
pub fn prices_for(model: &str) -> Option<ModelPrices> {
    prices_in(catalog().as_deref(), model)
}

/// [`lookup_in`] against the catalog as it stands.
pub fn lookup_for(model: &str) -> PriceLookup {
    lookup_in(catalog().as_deref(), model)
}

/// Whether a model resolves to a price (catalog or builtin table). A local
/// or deliberately-$0 catalog model is priced — explicitly free, not unknown.
pub fn is_priced(model: &str) -> bool {
    prices_for(model).is_some()
}

/// A per-request price tier: above `threshold` prompt tokens — input + cache
/// reads + cache writes of ONE request — each column costs its multiplier ×
/// the base price. Multipliers, so a user-edited base price scales.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LongPromptTier {
    pub threshold: u64,
    pub input: f64,
    pub cache_read: f64,
    /// Both write columns (5-minute and 1-hour).
    pub cache_write: f64,
    pub output: f64,
}

/// The long-prompt tier of `model`, if it has one.
///
/// - Haiku 5.5 (official pricing, 2026-10-29): prompts over 100K tokens cost
///   5× on every column — 0.50 / 0.625 / 0.05 / 2.50.
/// - GPT-6 (OpenAI's API pricing page, fetched 2026-11-17): "Long context:
///   >272K input tokens" costs 2× input, cached input and cache writes, 1.5×
///   output — input / write / hit / output: GPT-6.1 Terra 2.00 / 2.50 / 0.10
///   / 7.50, GPT-6.2 Astra 16 / 20 / 0.80 / 60.
///   OpenAI counts cached input and cache writes as input tokens, so the
///   prompt total here matches its threshold.
///   GPT-6.3 Astra's model page (2026-12-22) states the same tier: 16 / 20 /
///   0.80 / 60, its cache writes at the 30-minute rate.
pub fn long_prompt_tier(model: &str) -> Option<LongPromptTier> {
    // (threshold, input, cache hit, cache write, output) multipliers.
    let (threshold, input, cache_read, cache_write, output) = match normalize_model_id(model).as_str() {
        "claude-haiku-5-5" => (100_000, 5.0, 5.0, 5.0, 5.0),
        "gpt-6.3-astra" | "gpt-6.2-astra" | "gpt-6.2-sol" | "gpt-6.1-terra" | "gpt-6.1-sol" | "gpt-6-astra"
        | "gpt-6-sol" | "gpt-6-luna" => (272_000, 2.0, 2.0, 2.0, 1.5),
        _ => return None,
    };
    Some(LongPromptTier { threshold, input, cache_read, cache_write, output })
}

/// The prices that apply to ONE request of `prompt_tokens` (input + cache
/// read + cache write). Only per-request callers use this; aggregated usage
/// (a Codex turn total) keeps the base tier, since the size of each request
/// inside the aggregate is unknown.
pub fn request_prices(model: &str, base: ModelPrices, prompt_tokens: u64) -> ModelPrices {
    match long_prompt_tier(model) {
        Some(t) if prompt_tokens > t.threshold => ModelPrices {
            input_per_m: base.input_per_m * t.input,
            output_per_m: base.output_per_m * t.output,
            cache_read_per_m: base.cache_read_per_m * t.cache_read,
            cache_creation_per_m: base.cache_creation_per_m * t.cache_write,
            cache_creation_1h_per_m: base.cache_creation_1h_per_m * t.cache_write,
        },
        _ => base,
    }
}

/// Cost of ONE request with [`request_prices`] on top of `base`.
pub fn request_cost(model: &str, base: ModelPrices, input: u64, output: u64, cache_read: u64, cache_creation: u64) -> f64 {
    request_cost_split(model, base, input, output, cache_read, cache_creation, 0)
}

/// [`request_cost`] with `cache_creation_1h` of the writes at the 1-hour
/// rate ([`ModelPrices::cost_split`]). Every write counts toward the prompt
/// size, whatever its TTL.
pub fn request_cost_split(
    model: &str,
    base: ModelPrices,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
    cache_creation_1h: u64,
) -> f64 {
    request_prices(model, base, input + cache_read + cache_creation).cost_split(input, output, cache_read, cache_creation, cache_creation_1h)
}

/// [`cost_for`] for ONE provider request: applies per-request price tiers.
pub fn request_cost_for(model: &str, input: u64, output: u64, cache_read: u64, cache_creation: u64) -> f64 {
    request_cost_for_split(model, input, output, cache_read, cache_creation, 0)
}

/// [`request_cost_for`] with `cache_creation_1h` of the writes at the 1-hour rate.
pub fn request_cost_for_split(model: &str, input: u64, output: u64, cache_read: u64, cache_creation: u64, cache_creation_1h: u64) -> f64 {
    prices_for(model)
        .map(|p| request_cost_split(model, p, input, output, cache_read, cache_creation, cache_creation_1h))
        .unwrap_or(0.0)
}

// ─── Fast mode ────────────────────────────────────────────────────────
//
// Claude Code's fast mode marks each request `usage.speed: "fast"` and bills
// it at a premium (https://code.claude.com/docs/en/fast-mode, checked by the
// owner 2026-11-03): Opus 5 and Opus 4.8 at $10/$50 per MTok flat across
// the 1M context, with the usual cache multipliers on top. Fable 5.2 and
// Mythos 5.2 run in fast mode at $16/$80 (fast-mode page and the pricing
// page's fast-mode table, checked 2026-11-26): 2× their $8/$40. Opus 5.5
// runs in fast mode at $8/$40 (the pricing page's fast-mode table, checked
// 2026-12-04, https://platform.claude.com/docs/en/about-claude/pricing):
// 2× its $4/$20, cache multipliers on top (#473). Opus 5.6 is listed there at
// the same $8/$40. As of 2026-12-23 its fast mode runs on Claude Models on
// Google Cloud: at that price when Anthropic managed, at Google's own when
// Google managed. Sonnet 5.6 has no fast price, so its fast turns stay
// unpriced (#1854). Opus 4.8 keeps its rate so
// fast turns recorded on it stay priced. On a Claude plan fast mode is
// billed to usage credits, not the plan.

/// `usage.speed` of a fast-mode request.
pub const SPEED_FAST: &str = "fast";

/// `usage.speed`, when the provider reported one (`"fast"`, `"standard"`).
pub fn usage_speed(usage: &serde_json::Value) -> Option<String> {
    usage
        .get("speed")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Whether a request ran in fast mode.
pub fn is_fast(speed: Option<&str>) -> bool {
    speed == Some(SPEED_FAST)
}

/// The fast-mode multiplier on a model's standard price, for the models
/// fast mode supports. Every column scales (input, output, cache hits, both
/// cache-write TTLs), so the cache multipliers apply on top: Opus 5 $5/$25
/// → $10/$50, a cache hit $0.50 → $1, a 1-hour write $10 → $20.
fn fast_mode_multiplier(model: &str) -> Option<f64> {
    match normalize_model_id(model).as_str() {
        "claude-fable-5-2" | "claude-mythos-5-2" => Some(2.0),
        "claude-opus-5-6" | "claude-opus-5-5" | "claude-opus-5" | "claude-opus-4-8" => Some(2.0),
        _ => None,
    }
}

/// A fast-mode request's prices on top of `base` (so a user-edited catalog
/// price scales), or `None` for a model fast mode does not support — its
/// fast spend is *unpriced*, never billed at the standard rate.
pub fn fast_prices(model: &str, base: ModelPrices) -> Option<ModelPrices> {
    let k = fast_mode_multiplier(model)?;
    Some(ModelPrices {
        input_per_m: base.input_per_m * k,
        output_per_m: base.output_per_m * k,
        cache_read_per_m: base.cache_read_per_m * k,
        cache_creation_per_m: base.cache_creation_per_m * k,
        cache_creation_1h_per_m: base.cache_creation_1h_per_m * k,
    })
}

/// The prices of a request at `speed`: `base` at standard speed (or no
/// speed reported), [`fast_prices`] in fast mode. A speed this table doesn't
/// know (a Codex stage's service tier with no row here, #1938) is unpriced,
/// never the standard rate. `None` means unpriced.
pub fn prices_at_speed(model: &str, base: Option<ModelPrices>, speed: Option<&str>) -> Option<ModelPrices> {
    match speed {
        Some(SPEED_FAST) => base.and_then(|b| fast_prices(model, b)),
        s if is_standard_speed(s) => base,
        _ => None,
    }
}

/// A speed or service tier billed at the standard rate: none reported,
/// Claude's `"standard"` (`"normal"` in its telemetry), and the API's
/// `"default"` tier.
pub fn is_standard_speed(speed: Option<&str>) -> bool {
    matches!(speed, None | Some("standard") | Some("normal") | Some("default"))
}

// ─── Codex service tier ───────────────────────────────────────────────
//
// A Codex stage follows the `service_tier` its Codex config layers set
// (`codex_service_tier`; https://learn.chatgpt.com/docs/config-file/config-reference.md: "fast"
// maps to the request value "priority"), which Octopush doesn't pin. The
// stage is priced on its tier only when this table has a row for the model
// at that tier ([`prices_at_speed`]: `fast` scales by
// [`fast_mode_multiplier`], which lists no OpenAI model yet), so today any
// tier but the standard one is unpriced. Its DIRECT row carries the tier in
// `speed`, so the re-pricer keeps it unpriced too.

/// The stage-row value of a Codex stage whose config couldn't be read: its
/// tier is unknown, so it is unpriced.
pub const SERVICE_TIER_UNREADABLE: &str = "unreadable";

/// A Codex stage's cost on `tier` (`None`: the standard tier): `standard`,
/// its cost at the standard rate, on the standard tier; on another, its cost
/// at that tier's prices, or `None` (unpriced) when there are none.
pub fn cost_at_service_tier(
    model: &str,
    tier: Option<&str>,
    standard: f64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
) -> Option<f64> {
    if is_standard_speed(tier) {
        return Some(standard);
    }
    prices_at_speed(model, prices_for(model), tier).map(|p| p.cost(input, output, cache_read, cache_creation))
}

// ─── Inference geography ──────────────────────────────────────────────
//
// A Claude API response says where it ran in `usage.inference_geo`
// (https://platform.claude.com/docs/en/manage-claude/data-residency, checked
// 2026-11-28; the requestable values are "us" and "global"). The pricing page
// (https://platform.claude.com/docs/en/about-claude/pricing, "Data residency
// pricing", checked 2026-11-28): "For Claude 4.6 and later models,
// specifying US-only inference through the `inference_geo` parameter incurs
// a 1.1x multiplier on all token pricing categories, including input
// tokens, output tokens, cache writes, and cache reads"; on Haiku 5.5 it
// also applies to the >100K-prompt prices, fast-mode pricing stacks with it,
// global routing uses standard pricing, and earlier models "always use
// standard pricing". Octopush never sets the parameter, but a workspace's
// `default_inference_geo` can make "us" the default.

/// `usage.inference_geo` of a request that ran only in the US.
pub const GEO_US: &str = "us";
/// `usage.inference_geo` of a globally routed request (the default).
pub const GEO_GLOBAL: &str = "global";
/// Stored as a DIRECT row's geo when the stage's requests reported different
/// geos: one aggregate row can't take one multiplier, so the re-pricer, which
/// knows no such geo, leaves it unpriced.
pub const GEO_MIXED: &str = "mixed";

/// `usage.inference_geo`, when the provider reported one.
pub fn usage_inference_geo(usage: &serde_json::Value) -> Option<String> {
    usage
        .get("inference_geo")
        .and_then(|g| g.as_str())
        .filter(|g| !g.is_empty())
        .map(str::to_string)
}

/// Whether `model` is Claude 4.6 or later (`Some(true)`), an earlier Claude
/// model (`Some(false)`: no `inference_geo`, always the standard price), or
/// a model this table can't place (`None`: not a Claude id).
///
/// Every Claude model before 4.6 is listed, so any other Claude id is 4.6 or
/// later: a model newer than the pricing table, whose US-only requests
/// re-price at 1.1× once the catalog has its price.
fn geo_priced_generation(model: &str) -> Option<bool> {
    match normalize_model_id(model).as_str() {
        "claude-opus-4-5" | "claude-opus-4-1" | "claude-opus-4" | "claude-sonnet-4-5" | "claude-sonnet-4"
        | "claude-haiku-4-5" => Some(false),
        id if id.starts_with("claude-3") || id.starts_with("claude-2") || id.starts_with("claude-instant") => Some(false),
        id if id.starts_with("claude-") => Some(true),
        _ => None,
    }
}

/// The multiplier a request's inference geography puts on every price
/// column of `model`: 1.1 for `"us"` on Claude 4.6 and later, 1.0 for
/// `"global"`, for no reported geo and for an earlier Claude model (which
/// always costs the standard price). `None` when the price is unknown: a geo
/// value Octopush doesn't know, or `"us"` on a model that isn't Claude. That
/// request is unpriced, never billed at the standard rate.
pub fn geo_multiplier(model: &str, geo: Option<&str>) -> Option<f64> {
    match geo {
        None | Some(GEO_GLOBAL) => Some(1.0),
        Some(geo) => match geo_priced_generation(model) {
            Some(false) => Some(1.0),
            Some(true) if geo == GEO_US => Some(1.1),
            _ => None,
        },
    }
}

/// The prices of a request that ran at `geo`, on top of `base` (already
/// fast-mode and per-request-tier prices, when those apply; the multipliers
/// stack). `None` means unpriced.
pub fn prices_at_geo(model: &str, base: Option<ModelPrices>, geo: Option<&str>) -> Option<ModelPrices> {
    let base = base?;
    let k = geo_multiplier(model, geo)?;
    if k == 1.0 {
        return Some(base);
    }
    Some(ModelPrices {
        input_per_m: base.input_per_m * k,
        output_per_m: base.output_per_m * k,
        cache_read_per_m: base.cache_read_per_m * k,
        cache_creation_per_m: base.cache_creation_per_m * k,
        cache_creation_1h_per_m: base.cache_creation_1h_per_m * k,
    })
}

/// Cost of ONE provider request that ran at `geo`, priced on `base` with its
/// per-request tier ([`request_prices`]) and [`prices_at_geo`]. `None` when
/// the geo makes it unpriced.
pub fn request_cost_at_geo(
    model: &str,
    base: ModelPrices,
    geo: Option<&str>,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
) -> Option<f64> {
    let tiered = request_prices(model, base, input + cache_read + cache_creation);
    prices_at_geo(model, Some(tiered), geo).map(|p| p.cost(input, output, cache_read, cache_creation))
}

/// [`request_cost_for`] for a request that ran at `geo` (an API response's
/// `inference_geo`). `None` means the request has no price: its model has
/// none, or its geo can't be priced (see [`geo_multiplier`]). The caller
/// counts it as unpriced ([`UnpricedRequests`]) and keeps its geo, so a later
/// re-price applies the right multiplier; never the standard rate, and never
/// a $0 that reads as free.
pub fn request_cost_for_geo(
    model: &str,
    geo: Option<&str>,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
) -> Option<f64> {
    request_cost_at_geo(model, prices_for(model)?, geo, input, output, cache_read, cache_creation)
}

/// Requests that came back with no price: their model had none, or their
/// `inference_geo` can't be priced. Their tokens stay in the caller's
/// totals; their cost is in no figure, and the caller flags the spend
/// instead of billing it at the standard rate.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct UnpricedRequests {
    pub requests: u32,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    /// The first geo they reported, kept on their ledger row so the
    /// re-pricer applies its multiplier once the model has a price, or
    /// leaves an unknown geo unpriced.
    pub inference_geo: Option<String>,
}

impl UnpricedRequests {
    /// Count one more unpriced request.
    pub fn add(&mut self, input: u64, output: u64, cache_read: u64, cache_creation: u64, geo: Option<&str>) {
        self.requests += 1;
        self.input_tokens += input;
        self.output_tokens += output;
        self.cache_read_tokens += cache_read;
        self.cache_creation_tokens += cache_creation;
        if self.inference_geo.is_none() {
            self.inference_geo = geo.map(str::to_string);
        }
    }

    /// Both sets of requests (an escalated or continued sub-agent's runs).
    pub fn merged(&self, other: &Self) -> Self {
        Self {
            requests: self.requests + other.requests,
            input_tokens: self.input_tokens + other.input_tokens,
            output_tokens: self.output_tokens + other.output_tokens,
            cache_read_tokens: self.cache_read_tokens + other.cache_read_tokens,
            cache_creation_tokens: self.cache_creation_tokens + other.cache_creation_tokens,
            inference_geo: self.inference_geo.clone().or_else(|| other.inference_geo.clone()),
        }
    }

    /// These requests less `part`, a share of them booked elsewhere. Nothing
    /// left keeps no geo.
    pub fn less(&self, part: &Self) -> Self {
        let requests = self.requests.saturating_sub(part.requests);
        Self {
            requests,
            input_tokens: self.input_tokens.saturating_sub(part.input_tokens),
            output_tokens: self.output_tokens.saturating_sub(part.output_tokens),
            cache_read_tokens: self.cache_read_tokens.saturating_sub(part.cache_read_tokens),
            cache_creation_tokens: self.cache_creation_tokens.saturating_sub(part.cache_creation_tokens),
            inference_geo: if requests == 0 { None } else { self.inference_geo.clone() },
        }
    }

    pub fn tokens(&self) -> u64 {
        self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_creation_tokens
    }
}

/// The ledger `cost_basis` of a computed row, from whether its model had a
/// price: `'unpriced'` when it carries tokens at $0 with no price — so the
/// Usage page can flag it and savings leave it out — else `'computed'`.
pub fn basis_for(priced: bool, cost_usd: f64, tokens: i64) -> &'static str {
    if !priced && cost_usd == 0.0 && tokens > 0 {
        "unpriced"
    } else {
        "computed"
    }
}

/// [`basis_for`] resolving the model's price (cached catalog lookup — no
/// `providers.json` reload). Only consults the catalog in the rare
/// $0-with-tokens case.
pub fn ledger_cost_basis(model: &str, cost_usd: f64, tokens: i64) -> &'static str {
    if cost_usd == 0.0 && tokens > 0 {
        basis_for(is_priced(model), cost_usd, tokens)
    } else {
        "computed"
    }
}

/// Canonical cost for a usage tuple, via [`prices_for`], at the base tier
/// (for aggregated usage; one request's usage takes [`request_cost_for`]).
/// An unpriced model yields `0.0` — callers that care about the distinction
/// consult [`prices_for`] directly.
pub fn cost_for(
    model: &str,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
) -> f64 {
    cost_for_split(model, input, output, cache_read, cache_creation, 0)
}

/// [`cost_for`] with `cache_creation_1h` of the writes at the 1-hour rate.
pub fn cost_for_split(model: &str, input: u64, output: u64, cache_read: u64, cache_creation: u64, cache_creation_1h: u64) -> f64 {
    prices_for(model)
        .map(|p| p.cost_split(input, output, cache_read, cache_creation, cache_creation_1h))
        .unwrap_or(0.0)
}

/// A dollar amount the way the frontend's `formatUsd` shows it: two decimals,
/// thousands grouped ("$1,234.50", "-$3.00"), for budget messages the app
/// shows verbatim.
pub fn format_usd(n: f64) -> String {
    let fixed = format!("{:.2}", n.abs());
    let (int, frac) = fixed.split_once('.').unwrap_or((&fixed, "00"));
    let mut grouped = String::with_capacity(int.len() + int.len() / 3);
    for (i, d) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(d);
    }
    let sign = if n < 0.0 && fixed != "0.00" { "-" } else { "" };
    format!("{sign}${grouped}.{frac}")
}

// ─── Engine ───────────────────────────────────────────────────────────

pub struct TokenEngine {
    db: Arc<Mutex<Db>>,
    /// Per source, the disk-log replay this engine is reading
    /// ([`scan_and_record`](Self::scan_and_record)). A scanner hook keeps one
    /// engine for its attach, so a replay's chunks and its end meet here.
    replays: Mutex<std::collections::HashMap<String, Replay>>,
    /// Per source, the shell life this engine scans, as its hook heard it
    /// from the PTY manager ([`enter_life`](Self::enter_life)).
    lives: Mutex<std::collections::HashMap<String, crate::pty_manager::Life>>,
}

/// A disk-log replay one engine is reading, for one source.
#[derive(Default)]
struct Replay {
    /// Usage lines that may be new, in order: booked when the replay ends,
    /// dropped when a line the ledger holds comes after them.
    held: Vec<FoundUsage>,
    /// Its last chunk (`u64::MAX - 1`) has been read.
    whole: bool,
}

/// One lock per source, striped: a source's chunks are scanned by one
/// engine at a time. A pane reopened while its earlier attach's scanner
/// still drains a backlog runs two engines on one terminal, and the new
/// attach's replay must not interleave with the old one's live chunks
/// (#1799).
static SCAN_LOCKS: [Mutex<()>; 32] = [const { parking_lot::const_mutex(()) }; 32];

fn scan_lock(source: &str) -> &'static Mutex<()> {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    source.hash(&mut hasher);
    &SCAN_LOCKS[(hasher.finish() % SCAN_LOCKS.len() as u64) as usize]
}

impl TokenEngine {
    pub fn new(db: Arc<Mutex<Db>>) -> Self {
        Self {
            db,
            replays: Mutex::new(std::collections::HashMap::new()),
            lives: Mutex::new(std::collections::HashMap::new()),
        }
    }

    /// Record a token usage event into the canonical `spend_events` ledger, and
    /// update the session's aggregate counters. `surface` names the mode that
    /// produced the spend ('talk' | 'run' | 'review' | 'adhoc') — the ledger
    /// carries it explicitly instead of overloading `session_id`, and attribution
    /// (workspace/project) is derived from what `session_id` actually is.
    pub fn record(&self, event: TokenEvent, surface: &str) -> AppResult<()> {
        self.record_in_thread(event, surface, None, None)
    }

    /// [`record`](Self::record) with Talk attribution: the thread the spend
    /// belongs to and whether the director or a sub-agent
    /// (`subagent:<call id>`) spent it.
    ///
    /// The event may aggregate several requests (a sub-agent attempt, which
    /// brings its own per-request cost), so a $0 event is priced at the base
    /// tier; use
    /// [`record_request_in_thread`](Self::record_request_in_thread) for ONE
    /// provider response.
    pub fn record_in_thread(
        &self,
        event: TokenEvent,
        surface: &str,
        thread_id: Option<&str>,
        origin: Option<&str>,
    ) -> AppResult<()> {
        self.record_priced(event, surface, thread_id, origin, false, None)
    }

    /// [`record_in_thread`](Self::record_in_thread) for an event whose every
    /// request ran at `geo`: a geo Octopush can't price
    /// ([`geo_multiplier`] `None`) records the row unpriced at $0, whatever
    /// cost the event carried, and keeps the geo on the row so the re-pricer
    /// leaves it unpriced. A sub-agent's unpriced requests take this path.
    pub fn record_in_thread_at_geo(
        &self,
        event: TokenEvent,
        surface: &str,
        thread_id: Option<&str>,
        origin: Option<&str>,
        geo: Option<&str>,
    ) -> AppResult<()> {
        self.record_priced(event, surface, thread_id, origin, false, geo)
    }

    /// [`record_in_thread`](Self::record_in_thread) for an event that is ONE
    /// provider request, which ran at `geo` (its `usage.inference_geo`): a $0
    /// event is priced with per-request tiers (Haiku 5.5's >100K-prompt tier)
    /// and the geo's multiplier (US-only inference at 1.1×). A geo Octopush
    /// can't price records the row unpriced, never at the standard rate.
    pub fn record_request_in_thread(
        &self,
        event: TokenEvent,
        surface: &str,
        thread_id: Option<&str>,
        origin: Option<&str>,
        geo: Option<&str>,
    ) -> AppResult<()> {
        self.record_priced(event, surface, thread_id, origin, true, geo)
    }

    fn record_priced(
        &self,
        mut event: TokenEvent,
        surface: &str,
        thread_id: Option<&str>,
        origin: Option<&str>,
        single_request: bool,
        geo: Option<&str>,
    ) -> AppResult<()> {
        let tokens = (event.input_tokens + event.output_tokens + event.cache_read_tokens + event.cache_creation_tokens) as i64;
        // Resolve the price ONCE, before the DB lock (single pricing
        // authority, catalog-first, cache-aware); its absence is what marks
        // the row unpriced.
        let mut priced = true;
        if tokens > 0 && geo_multiplier(&event.model, geo).is_none() {
            // Any cost the event carried could only be the standard rate.
            event.cost_usd = 0.0;
            priced = false;
        } else if event.cost_usd == 0.0 && tokens > 0 {
            match prices_at_geo(&event.model, prices_for(&event.model), geo) {
                Some(p) => {
                    let (i, o, cr, cc) = (event.input_tokens, event.output_tokens, event.cache_read_tokens, event.cache_creation_tokens);
                    event.cost_usd = if single_request {
                        request_cost(&event.model, p, i, o, cr, cc)
                    } else {
                        p.cost(i, o, cr, cc)
                    };
                }
                None => priced = false,
            }
        }
        let basis = basis_for(priced, event.cost_usd, tokens);
        if event.timestamp.is_empty() {
            event.timestamp = Utc::now().to_rfc3339();
        }
        let db = self.db.lock();
        // The ledger row and the session's counters land together or not at
        // all, so a caller that retries a failed record (the PTY scanner,
        // #1799) never books the row twice.
        db.execute_batch("SAVEPOINT record_token_spend")?;
        let written = db
            .record_token_spend_with_basis(&event, surface, thread_id, origin, basis, geo)
            .and_then(|()| db.increment_session_tokens(&event.session_id, event.input_tokens, event.output_tokens));
        match written {
            Ok(()) => db.execute_batch("RELEASE record_token_spend"),
            Err(e) => {
                let _ = db.execute_batch("ROLLBACK TO record_token_spend; RELEASE record_token_spend");
                Err(e)
            }
        }
    }

    /// Feed one output of a terminal's PTY to the scanner: the shell life
    /// its attach is in ([`Self::enter_life`]), a chunk
    /// ([`Self::scan_and_record`]) or the end of an attach's replay
    /// ([`Self::replay_done`]).
    pub fn scan_output(&self, session_id: &str, out: crate::pty_manager::Output<'_>) {
        match out {
            crate::pty_manager::Output::Began { life } | crate::pty_manager::Output::Joined { life } => {
                self.enter_life(session_id, life)
            }
            crate::pty_manager::Output::Data { seq, bytes } => self.scan_and_record(session_id, seq, bytes),
            crate::pty_manager::Output::ReplayDone { next_seq } => self.replay_done(session_id, next_seq),
        }
    }

    /// This engine's attach to terminal `session_id` is in `life`, which
    /// the PTY manager numbered when it spawned the shell or attached
    /// (#1808): from here on, once a later life begins, what this engine is
    /// handed is ignored ([`life_is_over`](Self::life_is_over)). A life
    /// already over when its hook gets here is kept all the same, so this
    /// engine ignores everything: its attach's replay is of a shell replaced
    /// since, and scanned against the new life's cleared mark and total it
    /// would book that shell's usage twice.
    ///
    /// The first engine to enter a fresh life starts it
    /// ([`new_life`](Self::new_life)): usually the fresh shell's own hook,
    /// but an attach made for the same pane while that spawn was in flight
    /// can get there first, and its scans must follow the reset, not
    /// precede it. A life over starts nothing
    /// ([`Life::take_start`](crate::pty_manager::Life::take_start)).
    pub fn enter_life(&self, session_id: &str, life: &crate::pty_manager::Life) {
        let _scanning = scan_lock(session_id).lock();
        self.enter_life_locked(session_id, life);
    }

    /// [`enter_life`](Self::enter_life), its caller holding the source's
    /// `scan_lock`.
    fn enter_life_locked(&self, session_id: &str, life: &crate::pty_manager::Life) {
        self.lives.lock().insert(session_id.to_string(), life.clone());
        if life.take_start() {
            self.new_life(session_id);
        }
    }

    /// A fresh shell began under terminal `session_id` (#1805). The daemon
    /// numbers its chunks from 0 again, so the earlier life's high-water mark
    /// would skip the new shell's first output: it goes, with the running
    /// total, which belonged to a `claude` that ran in the earlier shell.
    /// Called under the source's `scan_lock`, once per life
    /// ([`enter_life`](Self::enter_life)).
    ///
    /// The daemon appends the new life's output to the earlier life's log,
    /// so the new life's first disk-log replay reads the earlier life's
    /// tail. A line there the scan never kept (a summary a live read cut
    /// short, a second one in one chunk, one printed while nothing scanned)
    /// would be booked against a running total that is gone (#1799). So if
    /// the earlier life scanned anything, that first whole replay only learns
    /// its lines (`pty_scan_learn:<id>`, [`learning`](Self::learning)): it
    /// can miss usage, never count it twice.
    ///
    /// The earlier life's hook may still be draining its output on its own
    /// thread: whatever it hands its engine after the new shell's spawn is
    /// ignored ([`life_is_over`](Self::life_is_over), #1808).
    fn new_life(&self, session_id: &str) {
        self.replays.lock().remove(session_id);
        let db = self.db.lock();
        let set = |key: String| db.meta_get(&key).ok().flatten().is_some();
        let scanned = set(pty_seq_key(session_id))
            || set(pty_total_key(session_id))
            || set(keyed_key(session_id))
            || db.pty_scan_has_lines(session_id).unwrap_or(true);
        if scanned {
            let _ = db.meta_set(&learn_key(session_id), "1");
        }
        let _ = db.meta_delete(&pty_seq_key(session_id));
        let _ = db.meta_delete(&pty_total_key(session_id));
    }

    /// A later life of `source`'s shell began after the one this engine
    /// scans: what its hook still hands over is the replaced shell's output,
    /// whose seqs and running totals mean nothing to the new life's mark and
    /// total (#1808). Asked under the source's `scan_lock`, so a scan is
    /// wholly before a new life's reset or ignored: the manager begins a
    /// life before the new shell's hook can enter it.
    ///
    /// The life is the one the manager attached this engine's hook to, so
    /// when the engine was made doesn't matter. An engine that was never
    /// told one (no PTY behind it) scans as before.
    fn life_is_over(&self, source: &str) -> bool {
        self.lives.lock().get(source).is_some_and(crate::pty_manager::Life::is_over)
    }

    /// Scan a PTY output chunk for a token-usage pattern and record it.
    ///
    /// **Live output** carries the session's own seq, counting up from 0. It
    /// is gated by a persisted per-source high-water mark (`app_meta`
    /// `pty_scan_seq:<id>`): a reattach whose history still fits the
    /// daemon's ring replays those chunks with their real seqs, and a chunk
    /// at or below the last seq that yielded an event is already-counted
    /// history, so it is skipped. The mark moves when a chunk yields an
    /// event, which keeps DB writes rare (a match is uncommon; a re-scan of
    /// an unmatched chunk is a cheap string search), and when a disk-log
    /// replay ends (below). A mark in the disk-log range, which only a
    /// replay could have left before #1799, is read as unset, so that
    /// terminal's scan resumes on its next live chunk.
    ///
    /// **A chunk of the daemon's disk log** (`pty_client::from_disk_log`,
    /// numbered down from `u64::MAX`) comes from a reattach whose history
    /// the ring no longer holds. It has no live seq, and its usage lines are
    /// told apart by content instead: every line the scan accounts for, live
    /// or replayed, is kept in `pty_scan_seen` (`FoundUsage::key`). A line
    /// already there, and every line before it in the log, is history. The
    /// lines after the last such line were printed while nothing scanned
    /// them, and are booked once, in order, when the replay ends
    /// ([`replay_done`](Self::replay_done)). A source scanned before #1799
    /// holds ledger rows for lines that were never kept: its first whole
    /// replay only learns its lines and books none (`pty_scan_keyed:<id>` is
    /// set once it has; a source with no mark yet starts keyed). So does the
    /// first whole replay after a new life that followed any scanning
    /// ([`new_life`](Self::new_life)).
    ///
    /// One source is scanned by one engine at a time (`scan_lock`): a pane
    /// reopened while its earlier attach's scanner still drains a backlog
    /// runs two scanners on one terminal. A chunk of a shell replaced since
    /// ([`life_is_over`](Self::life_is_over)) is ignored.
    pub fn scan_and_record(&self, session_id: &str, seq: u64, buf: &[u8]) {
        let _scanning = scan_lock(session_id).lock();
        if self.life_is_over(session_id) {
            return;
        }
        if crate::pty_client::from_disk_log(seq) {
            self.scan_disk_log(session_id, seq, buf);
            return;
        }
        // A replay whose end never came is over: what it held back waits
        // for the next replay, which reads the whole log again.
        self.replays.lock().remove(session_id);
        let key = pty_seq_key(session_id);
        let stored = self.db.lock().meta_get(&key).ok().flatten();
        if live_mark(stored.as_deref()).is_some_and(|mark| seq <= mark) {
            return;
        }
        let Some(found) = scan_pty_output_found(session_id, buf) else { return };
        if !self.account(session_id, found) {
            return;
        }
        let db = self.db.lock();
        let _ = db.meta_set(&key, &seq.to_string());
        // A source with no mark has had nothing scanned in this life: every
        // line it accounts for is in `pty_scan_seen` from the start (a
        // replay still learning after a new life aside, `learning`).
        if stored.is_none() {
            let _ = db.meta_set(&keyed_key(session_id), "1");
        }
    }

    /// One chunk of a disk-log replay ([`scan_and_record`](Self::scan_and_record)).
    fn scan_disk_log(&self, session_id: &str, seq: u64, buf: &[u8]) {
        let found = scan_disk_chunk(session_id, buf);
        let last_chunk = seq == u64::MAX - 1;
        if found.is_empty() && !last_chunk {
            return;
        }
        let learning = self.learning(session_id);
        let mut replay = self.replays.lock().remove(session_id).unwrap_or_default();
        if replay.whole {
            // An earlier replay read to its end but never ended: this is a
            // new one.
            replay = Replay::default();
        }
        for line in found {
            let db = self.db.lock();
            let seen = if learning {
                let _ = db.claim_pty_scan_line(session_id, &line.key);
                true
            } else {
                db.pty_scan_seen(session_id, &line.key).unwrap_or(false)
            };
            drop(db);
            if seen {
                replay.held.clear();
            } else {
                replay.held.push(line);
            }
        }
        replay.whole = last_chunk;
        self.replays.lock().insert(session_id.to_string(), replay);
    }

    /// The end of an attach's replay: it covered every seq below
    /// `next_seq`. A disk-log replay read to its last chunk is settled
    /// here: the live mark moves to `next_seq - 1`, then the lines it held
    /// are booked.
    ///
    /// The mark moves first because the attach this one replaced may still
    /// be draining output it was sent before: chunks below `next_seq`, with
    /// their live seqs, that this replay read too. Past the mark, that
    /// scanner skips them. A line it booked meanwhile is kept by now, so it
    /// drops itself and every held line before it. A daemon from before
    /// #1746 doesn't say where its replay ended: such a replay books
    /// nothing, rather than risk a line being booked twice.
    pub fn replay_done(&self, session_id: &str, next_seq: Option<u64>) {
        let _scanning = scan_lock(session_id).lock();
        let Some(replay) = self.replays.lock().remove(session_id) else { return };
        // A replay of a shell replaced since books nothing (#1808).
        if self.life_is_over(session_id) {
            return;
        }
        // A replay that never reached its last chunk might have shown its
        // held lines were already counted: the next replay decides.
        if !replay.whole {
            return;
        }
        if self.learning(session_id) {
            // This replay only learned its lines.
            let db = self.db.lock();
            let _ = db.meta_set(&keyed_key(session_id), "1");
            let _ = db.meta_set(&learn_key(session_id), "done");
            return;
        }
        let Some(covered) = next_seq.and_then(|n| n.checked_sub(1)) else { return };
        let held = {
            let db = self.db.lock();
            let key = pty_seq_key(session_id);
            let stored = db.meta_get(&key).ok().flatten();
            if live_mark(stored.as_deref()).is_none_or(|mark| covered > mark) {
                let _ = db.meta_set(&key, &covered.to_string());
                if stored.is_none() {
                    let _ = db.meta_set(&keyed_key(session_id), "1");
                }
            }
            let mut held = replay.held;
            if let Some(last_kept) = held.iter().rposition(|line| db.pty_scan_seen(session_id, &line.key).unwrap_or(false)) {
                held.drain(..=last_kept);
            }
            held
        };
        for line in held {
            // Claimed before it is booked: of two replays of one terminal
            // ending at once, one books the line.
            let key = line.key.clone();
            if !self.db.lock().claim_pty_scan_line(session_id, &key).unwrap_or(false) {
                continue;
            }
            if !self.account(session_id, line) {
                let _ = self.db.lock().release_pty_scan_line(session_id, &key);
            }
        }
    }

    /// The source's next whole disk-log replay only learns its lines (claims
    /// them in `pty_scan_seen`, books none, leaves the mark alone): a source
    /// scanned before #1799 (a mark, never keyed), whose booked lines were
    /// never kept, or one whose shell began a new life after scanning
    /// anything ([`new_life`](Self::new_life)).
    fn learning(&self, source: &str) -> bool {
        let db = self.db.lock();
        let get = |key: String| db.meta_get(&key).ok().flatten();
        get(learn_key(source)).as_deref() == Some("1")
            || (get(keyed_key(source)).is_none() && get(pty_seq_key(source)).is_some())
    }

    /// Book one usage line the scan found, by the rules for a scraped line,
    /// and keep it in `pty_scan_seen`. False only when recording failed
    /// (logged), so the caller can leave the line for a later chunk.
    fn account(&self, session_id: &str, found: FoundUsage) -> bool {
        let FoundUsage { ev, cumulative, key } = found;
        let keep = |db: &Db| {
            let _ = db.claim_pty_scan_line(session_id, &key);
        };
        // While Claude Code's own telemetry meters this terminal per
        // request (#1304, `otel_run_cost::metering`: only while the
        // receiver that booked it runs), the summary would count the same
        // requests again. Its running total is still kept, so a scrape
        // that resumes once the receiver stops books only what is new.
        let metered_by_telemetry = crate::otel_run_cost::metering(&self.db.lock(), session_id);
        if metered_by_telemetry {
            let db = self.db.lock();
            if cumulative {
                let total = format!("{},{},{}", ev.cost_usd, ev.input_tokens, ev.output_tokens);
                let _ = db.meta_set(&pty_total_key(session_id), &total);
            }
            keep(&db);
            return true;
        }
        // Once Claude Code's transcript meters this session (exact model
        // and cache split per API call — see `transcripts.rs`), the
        // screen-scraped summary would count the same run twice: drop the
        // event.
        let metered_by_transcript = {
            let db = self.db.lock();
            let flagged = db
                .meta_get(&format!("transcript_seen:{session_id}"))
                .ok()
                .flatten()
                .is_some();
            // The flag lags one ingestion pass; the transcript directory
            // exists from the moment `claude` starts in that cwd, so a
            // first run that prints its summary before the next pass is
            // still caught here.
            flagged
                || db
                    .run_cwd_for_source(session_id)
                    .ok()
                    .flatten()
                    .is_some_and(|cwd| crate::transcripts::has_transcript_dir(&cwd))
        };
        if metered_by_transcript {
            keep(&self.db.lock());
            return true;
        }
        // The summary is the session's running total: record only what
        // it adds over the last one seen for this source.
        let total = cumulative.then(|| format!("{},{},{}", ev.cost_usd, ev.input_tokens, ev.output_tokens));
        let ev = if cumulative {
            let last = self.db.lock().meta_get(&pty_total_key(session_id)).ok().flatten();
            match cumulative_delta(ev, last.as_deref()) {
                Some(ev) => ev,
                None => {
                    keep(&self.db.lock());
                    return true;
                }
            }
        } else {
            ev
        };
        // PTY scraping is the RUN-mode (terminal CLI agent) path.
        if let Err(e) = self.record(ev, "run") {
            tracing::warn!(session_id = %session_id, error = %e, "token scan record failed");
            return false;
        }
        let db = self.db.lock();
        if let Some(total) = total {
            let _ = db.meta_set(&pty_total_key(session_id), &total);
        }
        keep(&db);
        true
    }

    /// Build an aggregate report, optionally filtered to a single session.
    pub fn report(&self, session_id: Option<&str>) -> AppResult<TokenReport> {
        self.db.lock().token_report(session_id)
    }

    /// Return the budget status for a session.
    pub fn budget_status(&self, session_id: &str) -> AppResult<BudgetStatus> {
        let db = self.db.lock();
        let session = db
            .get_session(session_id)?
            .ok_or_else(|| crate::error::AppError::SessionNotFound(session_id.to_string()))?;
        let used = session.tokens_input + session.tokens_output;
        let remaining = session.token_budget.map(|b| b.saturating_sub(used));
        let pct = session
            .token_budget
            .map(|b| if b == 0 { 100.0 } else { used as f64 / b as f64 * 100.0 });
        Ok(BudgetStatus {
            session_id: session_id.to_string(),
            budget: session.token_budget,
            used,
            remaining,
            percent_used: pct,
        })
    }

    /// Set (or clear) the token budget for a session.
    pub fn set_budget(&self, session_id: &str, budget: Option<u64>) -> AppResult<()> {
        self.db.lock().set_session_budget(session_id, budget)
    }
}

// ─── PTY Output Scanner ──────────────────────────────────────────────
//
// Scans raw PTY output for known token-usage patterns. This is best-effort;
// the patterns are fragile and will need updating as agent UIs evolve.

/// Try to extract a `TokenEvent` from a chunk of PTY output.
/// Returns `None` if no usage pattern is found.
pub fn scan_pty_output(session_id: &str, buf: &[u8]) -> Option<TokenEvent> {
    scan_pty_output_found(session_id, buf).map(|found| found.ev)
}

/// One usage line found in PTY output.
struct FoundUsage {
    ev: TokenEvent,
    /// A session-CUMULATIVE total (Claude Code's `Total cost:` summary —
    /// printed again by every `/cost` and on a redraw) rather than one
    /// call's usage.
    cumulative: bool,
    /// What tells this line from the source's others in `pty_scan_seen`: a
    /// summary by the values it prints (`total:<cost>,<input>,<output>`), a
    /// JSON block by a SHA-256 of its text (`json:<hex>`). The same line
    /// gives the same key whether it was scanned live or from the disk log,
    /// which holds the same bytes.
    key: String,
}

/// The first usage line of a live chunk, as [`scan_pty_output`] finds it.
fn scan_pty_output_found(session_id: &str, buf: &[u8]) -> Option<FoundUsage> {
    let text = std::str::from_utf8(buf).ok()?;

    // Pattern 1: JSON `"usage"` block from API response logging.
    // e.g. {"usage":{"input_tokens":1234,"output_tokens":567}}
    if let Some(ev) = try_parse_api_usage_json(session_id, text) {
        return Some(ev);
    }

    // Pattern 2: Claude Code cost summary line.
    // e.g. "Total cost: $1.23 | Input: 45.2K | Output: 12.1K"
    try_parse_claude_code_summary(session_id, text)
}

/// Every usage line of a disk-log chunk, in the order the screen shows
/// them. The daemon cuts its log into 16 KiB chunks wherever the bytes fall,
/// so the chunk is read lossily (a character split at either end doesn't
/// lose the rest), and a summary that runs to the chunk's end, which may be
/// cut short, is left out (a JSON block is only read once it closes).
fn scan_disk_chunk(session_id: &str, buf: &[u8]) -> Vec<FoundUsage> {
    let raw = String::from_utf8_lossy(buf);
    if !raw.contains("\"usage\"") && !raw.contains("Total") {
        return Vec::new();
    }
    // Text without escapes reads the same as the screen shows it.
    let text = if raw.contains('\x1b') { screen_text(&raw) } else { raw.into_owned() };
    let mut found: Vec<(usize, FoundUsage)> = Vec::new();
    let mut from = 0;
    while let Some(i) = text[from..].find(USAGE_FIELD) {
        let at = from + i;
        match api_usage_block(session_id, &text, from, at) {
            Some((start, found_usage, end)) => {
                found.push((start, found_usage));
                from = end;
            }
            None => from = at + USAGE_FIELD.len(),
        }
    }
    for (at, _) in text.match_indices(SUMMARY_LABEL) {
        let rest = &text[at..];
        let Some(line) = rest.lines().next() else { continue };
        if line.len() == rest.len() {
            continue;
        }
        if let Some(found_usage) = summary_usage(session_id, line) {
            found.push((at, found_usage));
        }
    }
    found.sort_by_key(|(at, _)| *at);
    found.into_iter().map(|(_, found_usage)| found_usage).collect()
}

/// Meta key set once every usage line a source accounts for is kept in
/// `pty_scan_seen` (#1799).
fn keyed_key(session_id: &str) -> String {
    format!("pty_scan_keyed:{session_id}")
}

/// Meta key set to `1` when a source's next whole disk-log replay only
/// learns its lines ([`TokenEngine::new_life`]), and to `done` once one has.
fn learn_key(session_id: &str) -> String {
    format!("pty_scan_learn:{session_id}")
}

/// The live high-water seq a stored mark stands for: none (nothing scanned
/// yet in this life) when it is unset or unreadable, and when it is in the
/// disk-log range, which only a replay before #1799 could have left there.
fn live_mark(stored: Option<&str>) -> Option<u64> {
    stored.and_then(|v| v.parse::<u64>().ok()).filter(|mark| !crate::pty_client::from_disk_log(*mark))
}

/// Meta key holding the last cumulative `Total cost:` recorded for a source
/// (`cost,input,output`), so a repeated summary records nothing and a grown
/// one records only the growth.
/// Where a terminal's scanner keeps the seq of the last chunk it booked:
/// within one shell's life ([`TokenEngine::new_life`]).
fn pty_seq_key(session_id: &str) -> String {
    format!("pty_scan_seq:{session_id}")
}

fn pty_total_key(session_id: &str) -> String {
    format!("pty_scan_total:{session_id}")
}

/// Turn a cumulative summary into the spend not yet recorded: `None` when
/// it repeats the last one (a second `/cost`, a redraw); the difference when
/// it grew; the whole summary when it is lower (a new `claude` run in the
/// same terminal starts again from zero).
fn cumulative_delta(mut ev: TokenEvent, last: Option<&str>) -> Option<TokenEvent> {
    let Some(last) = last else { return Some(ev) };
    let mut parts = last.split(',').map(|p| p.trim().parse::<f64>().unwrap_or(0.0));
    let (cost, input, output) = (
        parts.next().unwrap_or(0.0),
        parts.next().unwrap_or(0.0) as u64,
        parts.next().unwrap_or(0.0) as u64,
    );
    if (ev.cost_usd - cost).abs() < 1e-9 {
        return None;
    }
    if ev.cost_usd > cost {
        ev.cost_usd -= cost;
        ev.input_tokens = ev.input_tokens.saturating_sub(input);
        ev.output_tokens = ev.output_tokens.saturating_sub(output);
    }
    Some(ev)
}

/// The JSON key the usage pattern looks for.
const USAGE_FIELD: &str = "\"usage\"";
/// The words that begin Claude Code's summary line.
const SUMMARY_LABEL: &str = "Total cost:";

fn try_parse_api_usage_json(session_id: &str, text: &str) -> Option<FoundUsage> {
    // Look for a JSON object containing "usage" with token counts.
    let usage_start = text.find(USAGE_FIELD)?;
    api_usage_block(session_id, text, 0, usage_start).map(|(_, found, _)| found)
}

/// The JSON object around the `"usage"` at `at` in `text`, opening at or
/// after `from`: where it starts, its usage, and where it ends.
fn api_usage_block(session_id: &str, text: &str, from: usize, at: usize) -> Option<(usize, FoundUsage, usize)> {
    // Walk back to find the enclosing {
    let block_start = from + text[from..at].rfind('{')?;
    // Find matching } — simple brace counting.
    let block = extract_json_object(&text[block_start..])?;
    let block_end = block_start + block.len();
    if block_end <= at {
        return None;
    }

    let v: serde_json::Value = serde_json::from_str(block).ok()?;
    let usage = v.get("usage")?;

    let input = usage.get("input_tokens")?.as_u64()?;
    let output = usage.get("output_tokens")?.as_u64()?;
    let cache_read = usage
        .get("cache_read_input_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_create = usage
        .get("cache_creation_input_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_create_1h = one_hour_cache_writes(usage);
    let model = v
        .get("model")
        .and_then(|m| m.as_str())
        .unwrap_or("unknown")
        .to_string();

    let ev = TokenEvent {
        id: None,
        session_id: session_id.to_string(),
        timestamp: Utc::now().to_rfc3339(),
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_create,
        model: model.clone(),
        // Price via the single authority (catalog-first) rather than the raw
        // hardcoded table, matching every other ledger path. One API
        // response = one request, so per-request tiers apply.
        cost_usd: request_cost_for_split(&model, input, output, cache_read, cache_create, cache_create_1h),
    };
    let digest: String = Sha256::digest(block.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    Some((block_start, FoundUsage { ev, cumulative: false, key: format!("json:{digest}") }, block_end))
}

fn try_parse_claude_code_summary(session_id: &str, text: &str) -> Option<FoundUsage> {
    // Look for pattern like: "Total cost: $X.XX"
    // And optionally "Input: NNK" / "Output: NNK"
    // Claude Code's TUI positions words with cursor moves (`ESC[<col>G`)
    // rather than spaces, so the raw PTY bytes never contain the literal
    // "Total cost:" — match against the text as the screen shows it. The
    // words themselves arrive intact, so a chunk without "Total" is skipped
    // before any normalisation (the scan runs on every PTY chunk).
    if !text.contains("Total") {
        return None;
    }
    let screen;
    let text = if text.contains('\x1b') {
        screen = screen_text(text);
        screen.as_str()
    } else {
        text
    };
    let cost_idx = text.find(SUMMARY_LABEL)?;
    let line = text[cost_idx..].lines().next()?;
    summary_usage(session_id, line)
}

/// The usage a `Total cost:` summary line prints, as the screen shows it.
fn summary_usage(session_id: &str, line: &str) -> Option<FoundUsage> {
    let cost = parse_dollar_amount(line)?;

    let input_tokens = parse_k_value(line, "Input:").unwrap_or(0);
    let output_tokens = parse_k_value(line, "Output:").unwrap_or(0);

    let ev = TokenEvent {
        id: None,
        session_id: session_id.to_string(),
        timestamp: Utc::now().to_rfc3339(),
        input_tokens,
        output_tokens,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        model: "unknown".to_string(),
        cost_usd: cost,
    };
    Some(FoundUsage { ev, cumulative: true, key: format!("total:{cost},{input_tokens},{output_tokens}") })
}

/// PTY bytes → the text a terminal would show, roughly: CSI sequences are
/// dropped, except horizontal cursor moves (`ESC[<n>G` absolute column,
/// `ESC[<n>C` forward), which Claude Code's renderer uses between words and
/// which become one space. OSC (`ESC]…BEL`) and DCS/SOS/PM/APC strings
/// (`ESC P|X|^|_ … ESC\\`) are dropped whole, charset designators
/// (`ESC ( B`, `ESC ) 0`, `ESC * X`, `ESC + X`) with their final byte, and
/// any other escape with its one following byte.
pub(crate) fn screen_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                // Parameter/intermediate bytes, then one final byte 0x40–0x7E.
                for f in chars.by_ref() {
                    if ('\x40'..='\x7e').contains(&f) {
                        if f == 'G' || f == 'C' {
                            out.push(' ');
                        }
                        break;
                    }
                }
            }
            Some(']') | Some('P') | Some('X') | Some('^') | Some('_') => {
                // String sequences end at BEL (OSC) or ST (`ESC \\`).
                while let Some(f) = chars.next() {
                    if f == '\x07' {
                        break;
                    }
                    if f == '\x1b' {
                        chars.next();
                        break;
                    }
                }
            }
            Some('(') | Some(')') | Some('*') | Some('+') => {
                chars.next(); // the charset's final byte
            }
            _ => {}
        }
    }
    out
}

fn extract_json_object(s: &str) -> Option<&str> {
    if !s.starts_with('{') {
        return None;
    }
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escape = false;
    for (i, ch) in s.char_indices() {
        if escape {
            escape = false;
            continue;
        }
        if ch == '\\' && in_str {
            escape = true;
            continue;
        }
        if ch == '"' {
            in_str = !in_str;
            continue;
        }
        if in_str {
            continue;
        }
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&s[..=i]);
                }
            }
            _ => {}
        }
    }
    None
}

/// Upper bounds guarding against garbled/hostile PTY text. A single event
/// cannot realistically exceed these; without the caps a huge parsed value
/// saturates on the `as u64` cast and then wraps NEGATIVE on the later
/// `as i64` DB insert, poisoning aggregates.
const MAX_EVENT_TOKENS: u64 = 1_000_000_000_000; // 1e12
const MAX_EVENT_COST_USD: f64 = 1_000_000.0;

fn parse_dollar_amount(s: &str) -> Option<f64> {
    let dollar = s.find('$')?;
    let rest = &s[dollar + 1..];
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(rest.len());
    let v: f64 = rest[..end].parse().ok()?;
    if !v.is_finite() || v < 0.0 {
        return None;
    }
    Some(v.min(MAX_EVENT_COST_USD))
}

fn parse_k_value(s: &str, prefix: &str) -> Option<u64> {
    let idx = s.find(prefix)?;
    let rest = s[idx + prefix.len()..].trim_start();
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '.' && c != 'K' && c != 'k')
        .unwrap_or(rest.len());
    let raw = &rest[..end];
    let value = if raw.ends_with('K') || raw.ends_with('k') {
        let num: f64 = raw[..raw.len() - 1].parse().ok()?;
        if !num.is_finite() || num < 0.0 {
            return None;
        }
        (num * 1000.0) as u64
    } else {
        raw.parse().ok()?
    };
    Some(value.min(MAX_EVENT_TOKENS))
}

#[cfg(test)]
mod pty_scan_tests {
    use super::*;
    use crate::db::Db;
    use tempfile::NamedTempFile;

    const ALL: (&str, &str) = ("2000-01-01T00:00:00+00:00", "2100-01-01T00:00:00+00:00");

    fn engine_with_terminal() -> (TokenEngine, Arc<Mutex<Db>>, NamedTempFile) {
        let tmp = NamedTempFile::new().unwrap();
        let db = Arc::new(Mutex::new(Db::open(tmp.path()).unwrap()));
        {
            let d = db.lock();
            d.insert_project("p1", "Atlas", "/tmp/atlas-pty-scan").unwrap();
            d.insert_workspace("w1", "p1", "ws", "", "main", Some("/tmp/atlas-pty-scan/wt/one"), "", None).unwrap();
            d.conn_ref()
                .execute(
                    "INSERT INTO terminals (id, workspace_id, label, position, created_at) VALUES ('term-1','w1','Terminal',0,0)",
                    [],
                )
                .unwrap();
        }
        (TokenEngine::new(Arc::clone(&db)), db, tmp)
    }

    fn totals(db: &Arc<Mutex<Db>>) -> (i64, f64) {
        let rep = db.lock().usage_report(ALL.0, ALL.1, None, 0).unwrap();
        (rep.totals.calls, rep.totals.cost_usd)
    }

    #[test]
    fn a_repeated_cost_summary_is_recorded_once_and_growth_only_as_the_difference() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", 1, b"Total cost: $1.00 | Input: 10K | Output: 1K");
        assert_eq!(totals(&db).0, 1);
        // A second `/cost` (or a redraw) prints the same running total.
        engine.scan_and_record("term-1", 2, b"Total cost: $1.00 | Input: 10K | Output: 1K");
        engine.scan_and_record("term-1", 3, b"\x1b[2GTotal\x1b[8Gcost:\x1b[24G$1.00");
        assert_eq!(totals(&db).0, 1, "a repeated running total adds nothing");
        // The total grew: only the growth is new spend.
        engine.scan_and_record("term-1", 4, b"Total cost: $1.50 | Input: 15K | Output: 2K");
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 1.50).abs() < 1e-9, "ledger holds the running total, not the sum of summaries: {cost}");
        // A lower total is a new `claude` run in the same terminal.
        engine.scan_and_record("term-1", 5, b"Total cost: $0.20");
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 3);
        assert!((cost - 1.70).abs() < 1e-9, "{cost}");
    }

    /// #1805: a shell re-spawned under a terminal's id numbers its chunks
    /// from 0 again; the earlier life's mark (500) must not swallow the new
    /// one's first output, and its `claude` starts a running total of its own.
    #[test]
    fn a_respawned_terminal_records_its_new_lifes_first_output() {
        use crate::pty_manager::{Lives, Output};
        let (engine, db, _tmp) = engine_with_terminal();
        let summary = b"Total cost: $1.00 | Input: 10K | Output: 1K";
        engine.scan_output("term-1", Output::Data { seq: 500, bytes: summary });
        assert_eq!(totals(&db).0, 1);
        assert_eq!(db.lock().meta_get("pty_scan_seq:term-1").unwrap().as_deref(), Some("500"));

        engine.scan_output("term-1", Output::Began { life: &Lives::default().begin("term-1") });
        engine.scan_output("term-1", Output::Data { seq: 3, bytes: summary });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2, "the new life's usage at seq 3 is recorded");
        assert!((cost - 2.00).abs() < 1e-9, "{cost}");
        // Within the new life the mark holds again: its replay is not re-counted.
        engine.scan_output("term-1", Output::Data { seq: 3, bytes: b"Total cost: $2.00" });
        assert_eq!(totals(&db).0, 2);
    }

    /// #1808: the replaced shell's hook still drains its output on its own
    /// thread after the new life began. What it scans then books nothing
    /// and leaves the new life's mark and total alone.
    #[test]
    fn the_replaced_shells_late_output_is_ignored_after_a_new_life() {
        use crate::pty_manager::{Lives, Output};
        let (old, db, _tmp) = engine_with_terminal();
        let lives = Lives::default();
        let first = lives.begin("term-1");
        old.scan_output("term-1", Output::Began { life: &first });
        old.scan_output("term-1", Output::Data { seq: 500, bytes: b"Total cost: $1.00" });
        assert_eq!(totals(&db).0, 1);

        let new = TokenEngine::new(Arc::clone(&db));
        let second = lives.begin("term-1");
        new.scan_output("term-1", Output::Began { life: &second });
        // The old life's last chunks, scanned late: a grown total, and one
        // that would move the mark past the new life's first output.
        old.scan_output("term-1", Output::Data { seq: 501, bytes: b"Total cost: $1.50" });
        old.scan_output("term-1", Output::Data { seq: 502, bytes: b"Total cost: $1.80" });
        old.scan_output("term-1", Output::ReplayDone { next_seq: Some(600) });
        // Nor does the old hook's own late start of its life count.
        old.scan_output("term-1", Output::Began { life: &first });
        old.scan_output("term-1", Output::Data { seq: 0, bytes: b"Total cost: $9.00" });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "the old life's late output books nothing");
        assert!((cost - 1.00).abs() < 1e-9, "{cost}");
        assert_eq!(db.lock().meta_get("pty_scan_seq:term-1").unwrap(), None, "the mark is the new life's");
        assert_eq!(db.lock().meta_get("pty_scan_total:term-1").unwrap(), None, "and so is the running total");

        // The new life's first output is recorded, from a fresh total.
        new.scan_output("term-1", Output::Data { seq: 2, bytes: b"Total cost: $0.40" });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 1.40).abs() < 1e-9, "{cost}");
        // An attach made in the new life scans it too.
        let attach = TokenEngine::new(Arc::clone(&db));
        attach.scan_output("term-1", Output::Joined { life: &lives.current("term-1") });
        attach.scan_output("term-1", Output::Data { seq: 3, bytes: b"Total cost: $0.70" });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 3);
        assert!((cost - 1.70).abs() < 1e-9, "{cost}");
    }

    /// #1808 review: two spawn-or-attach calls for one pane overlap. The
    /// second call's engine is made before the first spawns a fresh shell,
    /// and its reattach lands on that new life, its hook entering it before
    /// the fresh shell's own hook does. It is scanned as the life it
    /// attached to: it settles its replay and books the new life's output,
    /// and the fresh hook's late start resets nothing it booked.
    #[test]
    fn an_attach_made_while_a_fresh_spawn_was_in_flight_scans_the_new_life() {
        use crate::pty_manager::{Lives, Output};
        let (earlier, db, _tmp) = engine_with_terminal();
        let lives = Lives::default();
        let first = lives.begin("term-1");
        earlier.scan_output("term-1", Output::Began { life: &first });
        earlier.scan_output("term-1", Output::Data { seq: 500, bytes: summary("1.00").as_bytes() });
        assert_eq!(totals(&db).0, 1);

        // Both calls build their engines, then the first spawns fresh.
        let attach = TokenEngine::new(Arc::clone(&db));
        let fresh = TokenEngine::new(Arc::clone(&db));
        let second = lives.begin("term-1");
        // The second reattaches to the new shell, whose log ends with the
        // earlier life's tail: a fresh life's first replay only learns it.
        attach.scan_output("term-1", Output::Joined { life: &lives.current("term-1") });
        let log = format!("{}$ claude\r\n", summary("1.00"));
        replay(&attach, &[log.as_bytes()], 3);
        assert_eq!(db.lock().meta_get("pty_scan_learn:term-1").unwrap().as_deref(), Some("done"), "the replay is settled");
        attach.scan_output("term-1", Output::Data { seq: 3, bytes: b"Total cost: $0.70" });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2, "the new life's output is booked");
        assert!((cost - 1.70).abs() < 1e-9, "{cost}");

        // The fresh shell's hook enters its life late: the reset is done.
        fresh.scan_output("term-1", Output::Began { life: &second });
        assert_eq!(db.lock().meta_get("pty_scan_seq:term-1").unwrap().as_deref(), Some("3"));
        attach.scan_output("term-1", Output::Data { seq: 4, bytes: b"Total cost: $0.90" });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 3, "only the growth is booked");
        assert!((cost - 1.90).abs() < 1e-9, "{cost}");
    }

    /// #1808: a new life's reset can't land between a late old-life scan
    /// reading the mark and moving it. Raced from threads, the replaced
    /// shell's chunks either landed whole before the reset or not at all.
    #[test]
    fn a_new_life_and_the_replaced_shells_late_scans_never_interleave() {
        use crate::pty_manager::{Lives, Output};
        for _ in 0..20 {
            let (old, db, _tmp) = engine_with_terminal();
            let lives = Lives::default();
            old.scan_output("term-1", Output::Began { life: &lives.begin("term-1") });
            let old = Arc::new(old);
            let new = TokenEngine::new(Arc::clone(&db));
            let draining = {
                let old = Arc::clone(&old);
                std::thread::spawn(move || {
                    for seq in 1..=50u64 {
                        let line = format!("Total cost: ${seq}.00");
                        old.scan_output("term-1", Output::Data { seq: seq + 100, bytes: line.as_bytes() });
                    }
                })
            };
            let second = lives.begin("term-1");
            new.scan_output("term-1", Output::Began { life: &second });
            draining.join().unwrap();
            assert_eq!(db.lock().meta_get("pty_scan_seq:term-1").unwrap(), None, "no old-life seq outlives the reset");
            assert_eq!(db.lock().meta_get("pty_scan_total:term-1").unwrap(), None);
            new.scan_output("term-1", Output::Data { seq: 0, bytes: b"Total cost: $0.25" });
            let booked_new = db.lock().meta_get("pty_scan_seq:term-1").unwrap();
            assert_eq!(booked_new.as_deref(), Some("0"), "the new life's first output is recorded");
        }
    }

    /// #1808 review: a pane reattaches while life 1 is current, and before
    /// its hook enters that life a restart begins life 2 and resets the
    /// scanner. The stale attach then replays life 1's ring (live seqs):
    /// scanned against the cleared mark and total, it would book life 1's
    /// spend a second time and leave a mark that skips life 2's first
    /// output. It books nothing.
    #[test]
    fn an_attach_whose_life_ended_before_its_hook_entered_it_books_nothing() {
        use crate::pty_manager::{Lives, Output};
        let (earlier, db, _tmp) = engine_with_terminal();
        let lives = Lives::default();
        let first = lives.begin("term-1");
        earlier.scan_output("term-1", Output::Began { life: &first });
        earlier.scan_output("term-1", Output::Data { seq: 500, bytes: b"Total cost: $1.00" });
        assert_eq!(totals(&db).0, 1);

        let attach = TokenEngine::new(Arc::clone(&db));
        let joined = lives.current("term-1");
        let fresh = TokenEngine::new(Arc::clone(&db));
        let second = lives.begin("term-1");
        fresh.scan_output("term-1", Output::Began { life: &second });
        // The attach's hook enters its life only now, and replays it.
        attach.scan_output("term-1", Output::Joined { life: &joined });
        attach.scan_output("term-1", Output::Data { seq: 500, bytes: b"Total cost: $1.00" });
        attach.scan_output("term-1", Output::ReplayDone { next_seq: Some(501) });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "life 1's spend is booked once");
        assert!((cost - 1.00).abs() < 1e-9, "{cost}");
        assert_eq!(db.lock().meta_get("pty_scan_seq:term-1").unwrap(), None, "the mark is the new life's");
        assert_eq!(db.lock().meta_get("pty_scan_total:term-1").unwrap(), None, "and so is the running total");

        fresh.scan_output("term-1", Output::Data { seq: 0, bytes: b"Total cost: $0.25" });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2, "the new life's first output is recorded");
        assert!((cost - 1.25).abs() < 1e-9, "{cost}");
    }

    /// #1808 review: whether a life is over is asked under the scan lock,
    /// not before it. A late old-life scan already waiting on that lock
    /// when the new life begins and resets the scanner books nothing once
    /// it gets the lock.
    #[test]
    fn a_late_scan_waiting_on_the_lock_while_a_new_life_resets_books_nothing() {
        use crate::pty_manager::{Lives, Output};
        let (old, db, _tmp) = engine_with_terminal();
        let lives = Lives::default();
        old.scan_output("term-1", Output::Began { life: &lives.begin("term-1") });
        old.scan_output("term-1", Output::Data { seq: 500, bytes: b"Total cost: $1.00" });
        assert_eq!(totals(&db).0, 1);
        let old = Arc::new(old);
        let new = TokenEngine::new(Arc::clone(&db));

        let held = scan_lock("term-1").lock();
        let late = {
            let old = Arc::clone(&old);
            std::thread::spawn(move || old.scan_output("term-1", Output::Data { seq: 501, bytes: b"Total cost: $1.50" }))
        };
        // Long enough for the late scan to be past anything asked before
        // the lock, and waiting on it.
        std::thread::sleep(std::time::Duration::from_millis(200));
        let second = lives.begin("term-1");
        new.enter_life_locked("term-1", &second);
        drop(held);
        late.join().unwrap();

        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "the late scan books nothing");
        assert!((cost - 1.00).abs() < 1e-9, "{cost}");
        assert_eq!(db.lock().meta_get("pty_scan_seq:term-1").unwrap(), None, "no old-life seq outlives the reset");
        assert_eq!(db.lock().meta_get("pty_scan_total:term-1").unwrap(), None);
    }

    #[test]
    fn a_terminal_metered_by_claude_codes_telemetry_is_not_scraped_too_and_resumes_on_the_difference() {
        use crate::otel_run_cost::{seen_key, with_live_generation};
        let (engine, db, _tmp) = engine_with_terminal();
        db.lock().meta_set(&seen_key("term-1"), "7").unwrap();
        with_live_generation(7, || {
            engine.scan_and_record("term-1", 1, b"Total cost: $1.00 | Input: 10K | Output: 1K");
        });
        assert_eq!(totals(&db).0, 0, "the telemetry rows already hold these requests");
        // The switch goes off (no receiver: generation 0). The scrape resumes,
        // and books only what the running total grew by since.
        with_live_generation(0, || {
            engine.scan_and_record("term-1", 2, b"Total cost: $1.50 | Input: 15K | Output: 2K");
        });
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1);
        assert!((cost - 0.50).abs() < 1e-9, "only the growth since telemetry stopped: {cost}");
    }

    #[test]
    fn a_flag_left_by_an_earlier_receiver_doesnt_stop_the_scrape() {
        use crate::otel_run_cost::{seen_key, with_live_generation};
        let (engine, db, _tmp) = engine_with_terminal();
        // An app restart: the flag names the old receiver, a new one runs.
        db.lock().meta_set(&seen_key("term-1"), "7").unwrap();
        with_live_generation(9, || {
            engine.scan_and_record("term-1", 1, b"Total cost: $1.00 | Input: 10K | Output: 1K");
        });
        assert_eq!(totals(&db).0, 1);
    }

    #[test]
    fn cumulative_delta_rules() {
        let ev = |c: f64| TokenEvent {
            id: None,
            session_id: "s".into(),
            timestamp: String::new(),
            input_tokens: 100,
            output_tokens: 10,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            model: "unknown".into(),
            cost_usd: c,
        };
        assert!((cumulative_delta(ev(1.0), None).unwrap().cost_usd - 1.0).abs() < 1e-9);
        assert!(cumulative_delta(ev(1.0), Some("1,100,10")).is_none());
        let d = cumulative_delta(ev(1.25), Some("1,40,4")).unwrap();
        assert!((d.cost_usd - 0.25).abs() < 1e-9);
        assert_eq!((d.input_tokens, d.output_tokens), (60, 6));
        assert!((cumulative_delta(ev(0.5), Some("1,100,10")).unwrap().cost_usd - 0.5).abs() < 1e-9);
        // A garbled stored total never panics.
        assert!(cumulative_delta(ev(0.5), Some("garbage")).is_some());
    }

    #[test]
    fn screen_text_turns_cursor_moves_into_spaces() {
        assert_eq!(screen_text("Total\x1b[8Gcost:\x1b[3C$1"), "Total cost: $1");
        assert_eq!(screen_text("\x1b[31mred\x1b[39m \x1b[?25lx"), "red x");
    }

    #[test]
    fn screen_text_drops_charset_designators_whole() {
        assert_eq!(screen_text("\x1b(BTotal\x1b)0 cost"), "Total cost");
        assert_eq!(screen_text("a\x1b*Ab\x1b+Bc"), "abc");
    }

    #[test]
    fn screen_text_skips_dcs_and_osc_strings() {
        assert_eq!(screen_text("a\x1bP1$r0m\x1b\\b"), "ab");
        assert_eq!(screen_text("a\x1b]0;title\x07b\x1b]8;;http://x\x1b\\c"), "abc");
        assert_eq!(screen_text("a\x1b_apc\x1b\\b\x1b^pm\x1b\\c"), "abc");
        // Unterminated strings and a trailing ESC end quietly.
        assert_eq!(screen_text("a\x1bPnever"), "a");
        assert_eq!(screen_text("a\x1b"), "a");
    }

    #[test]
    fn summary_scan_needs_the_word_total() {
        assert!(scan_pty_output("s", b"\x1b[2Gcost:\x1b[8G$1.00").is_none());
        assert!(scan_pty_output("s", b"\x1b[2GTotal\x1b[8Gcost:\x1b[24G$1.00").is_some());
    }

    // ─── Disk-log replays (#1799) ────────────────────────────────────────

    /// A usage JSON block, as an API-logging tool prints it.
    const JSON_USAGE: &[u8] = br#"{"model":"claude-sonnet-4-6","usage":{"input_tokens":1000,"output_tokens":500}}"#;
    /// Another request's usage block.
    const JSON_USAGE_2: &[u8] = br#"{"model":"claude-sonnet-4-6","usage":{"input_tokens":2000,"output_tokens":700}}"#;

    /// The seq of the disk-log chunk `back` chunks from the end of a replay:
    /// `disk(1)` is its last.
    fn disk(back: u64) -> u64 {
        u64::MAX - back
    }

    /// A `Total cost:` summary as Claude Code prints it, line end included.
    fn summary(cost: &str) -> String {
        format!("\x1b[3GTotal\x1b[9Gcost:\x1b[27G${cost}\r\n")
    }

    fn mark(db: &Arc<Mutex<Db>>) -> Option<String> {
        db.lock().meta_get("pty_scan_seq:term-1").unwrap()
    }

    /// Feed `engine` a whole disk-log replay of `source` (`chunks`, oldest
    /// first), then its end: live output starts at `next_seq`.
    fn replay_of(engine: &TokenEngine, source: &str, chunks: &[&[u8]], next_seq: u64) {
        let n = chunks.len() as u64;
        for (i, chunk) in chunks.iter().enumerate() {
            engine.scan_and_record(source, disk(n - i as u64), chunk);
        }
        engine.replay_done(source, Some(next_seq));
    }

    fn replay(engine: &TokenEngine, chunks: &[&[u8]], next_seq: u64) {
        replay_of(engine, "term-1", chunks, next_seq);
    }

    fn concat(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    #[test]
    fn a_replayed_line_is_not_counted_again_and_the_live_scan_goes_on() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", 10, JSON_USAGE);
        assert_eq!(totals(&db).0, 1);
        // The same line, replayed from the daemon's disk log.
        replay(&engine, &[JSON_USAGE], 11);
        assert_eq!(totals(&db).0, 1, "a line the ledger holds isn't counted again");
        assert_eq!(mark(&db).as_deref(), Some("10"), "never a disk-log seq");
        // Live output after the replay is scanned as before.
        engine.scan_and_record("term-1", 11, JSON_USAGE);
        assert_eq!(totals(&db).0, 2);
        engine.scan_and_record("term-1", 11, JSON_USAGE);
        engine.scan_and_record("term-1", 4, JSON_USAGE);
        assert_eq!(totals(&db).0, 2, "a live chunk at or below the mark is still history");
        assert_eq!(mark(&db).as_deref(), Some("11"));
    }

    #[test]
    fn usage_printed_while_the_app_was_closed_is_recorded_once() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", 5, summary("1.00").as_bytes());
        assert_eq!(totals(&db).0, 1);
        // The app closes; the run goes on and prints a new total. On reopen
        // the ring no longer reaches back, so the whole log is replayed.
        let log = format!("$ claude\r\n{}more work\r\n{}$ ", summary("1.00"), summary("1.50"));
        let chunks: [&[u8]; 2] = [log.as_bytes(), b"$ ls\r\n"];
        replay(&engine, &chunks, 9);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2, "only the total printed while the app was closed is new");
        assert!((cost - 1.50).abs() < 1e-9, "booked as the growth of the running total: {cost}");
        assert_eq!(mark(&db).as_deref(), Some("8"), "the replay covered every seq below 9");
        // A later replay, in a new attach's engine, adds nothing.
        replay(&TokenEngine::new(Arc::clone(&db)), &chunks, 9);
        replay(&engine, &chunks, 9);
        assert_eq!(totals(&db).0, 2, "a replay after a replay never counts twice");
        // Live output starts at the seq the replay ended at.
        engine.scan_and_record("term-1", 9, summary("2.00").as_bytes());
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 3);
        assert!((cost - 2.00).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_line_only_in_the_disk_log_is_held_until_the_replay_ends_then_recorded_once() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", disk(3), JSON_USAGE);
        engine.scan_and_record("term-1", disk(2), b"output with no usage");
        engine.scan_and_record("term-1", disk(1), b"$ ");
        assert_eq!(totals(&db).0, 0, "held until the replay ends");
        engine.replay_done("term-1", Some(4));
        assert_eq!(totals(&db).0, 1);
        // Replayed again, cut into chunks some other way.
        for _ in 0..2 {
            replay(&engine, &[b"output with no usage", JSON_USAGE], 4);
        }
        assert_eq!(totals(&db).0, 1);
    }

    #[test]
    fn a_replay_that_never_ends_whole_records_nothing_from_it() {
        let (engine, db, _tmp) = engine_with_terminal();
        // Its end comes before its last chunk.
        engine.scan_and_record("term-1", disk(2), JSON_USAGE);
        engine.replay_done("term-1", Some(4));
        // The attach goes live before its replay ends.
        engine.scan_and_record("term-1", disk(2), JSON_USAGE);
        engine.scan_and_record("term-1", disk(1), b"$ ");
        engine.scan_and_record("term-1", 4, b"$ ");
        engine.replay_done("term-1", Some(4));
        assert_eq!(totals(&db).0, 0, "the rest of the log might have shown it was counted");
        // The next whole replay decides from what it reads (here a log that
        // has since rotated past that line).
        replay(&engine, &[summary("0.25").as_bytes()], 6);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "only what the whole replay read");
        assert!((cost - 0.25).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_replay_that_read_its_last_chunk_but_never_ended_is_not_carried_into_the_next() {
        let (engine, db, _tmp) = engine_with_terminal();
        // Its end never comes (a daemon that doesn't mark it).
        engine.scan_and_record("term-1", disk(1), JSON_USAGE);
        // The next replay reads a log that has since rotated past that line.
        replay(&engine, &[summary("0.25").as_bytes()], 6);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "only what the ended replay read");
        assert!((cost - 0.25).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_daemon_that_doesnt_say_where_its_replay_ended_books_nothing_from_it() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", disk(1), JSON_USAGE);
        engine.replay_done("term-1", None);
        assert_eq!(totals(&db).0, 0);
        assert_eq!(mark(&db), None);
    }

    #[test]
    fn two_attaches_replaying_at_once_book_a_line_once() {
        let (engine, db, _tmp) = engine_with_terminal();
        // A pane reopened mid-replay: each attach's hook has its own engine.
        let other = TokenEngine::new(Arc::clone(&db));
        engine.scan_and_record("term-1", disk(1), JSON_USAGE);
        other.scan_and_record("term-1", disk(1), JSON_USAGE);
        engine.replay_done("term-1", Some(3));
        other.replay_done("term-1", Some(3));
        assert_eq!(totals(&db).0, 1);
    }

    /// The review's case: a pane remounts while its earlier attach's
    /// scanner is behind (the DB lock was busy). The new attach's replay
    /// holds the output the old scanner hasn't read yet, and books it; the
    /// old scanner then reaches those chunks with their live seqs.
    #[test]
    fn a_replay_while_the_earlier_attachs_scanner_is_behind_counts_its_lines_once() {
        let (old, db, _tmp) = engine_with_terminal();
        old.scan_and_record("term-1", 10, JSON_USAGE);
        // Seq 11 (another request) is queued for the old scanner.
        let new = TokenEngine::new(Arc::clone(&db));
        let log = concat(&[JSON_USAGE, b"\r\n", JSON_USAGE_2, b"\r\n$ "]);
        replay(&new, &[&log], 12);
        assert_eq!(totals(&db).0, 2);
        old.scan_and_record("term-1", 11, JSON_USAGE_2);
        assert_eq!(totals(&db).0, 2, "the replay already booked it");
        new.scan_and_record("term-1", 12, JSON_USAGE_2);
        assert_eq!(totals(&db).0, 3, "the new attach's live output is booked");
    }

    #[test]
    fn running_totals_behind_a_lagging_scanner_are_booked_once() {
        let (old, db, _tmp) = engine_with_terminal();
        old.scan_and_record("term-1", 1, summary("1.00").as_bytes());
        // Seqs 2 and 3 ($2.00, then $3.00) wait for the old scanner.
        let new = TokenEngine::new(Arc::clone(&db));
        let log = format!("{}{}{}$ ", summary("1.00"), summary("2.00"), summary("3.00"));
        replay(&new, &[log.as_bytes()], 4);
        old.scan_and_record("term-1", 2, summary("2.00").as_bytes());
        old.scan_and_record("term-1", 3, summary("3.00").as_bytes());
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 3);
        assert!((cost - 3.00).abs() < 1e-9, "the true running total, not counted twice: {cost}");
    }

    #[test]
    fn a_line_the_lagging_scanner_books_before_the_replay_ends_drops_what_came_before_it() {
        let (old, db, _tmp) = engine_with_terminal();
        old.scan_and_record("term-1", 1, summary("1.00").as_bytes());
        let new = TokenEngine::new(Arc::clone(&db));
        let log = format!("{}{}{}$ ", summary("1.00"), summary("1.20"), summary("1.50"));
        new.scan_and_record("term-1", disk(1), log.as_bytes());
        // Before the replay ends, the old scanner catches up: it misses
        // $1.20 (split between two reads) and books $1.50.
        old.scan_and_record("term-1", 2, b"\x1b[3GTotal\x1b[9Gco");
        old.scan_and_record("term-1", 3, b"st:\x1b[27G$1.20\r\n");
        old.scan_and_record("term-1", 4, summary("1.50").as_bytes());
        new.replay_done("term-1", Some(5));
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 1.50).abs() < 1e-9, "$1.20 is inside $1.50: {cost}");
    }

    #[test]
    fn a_line_before_one_the_ledger_holds_is_history() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", 1, summary("1.00").as_bytes());
        // A total the live scan never read whole: its line was split
        // between two reads.
        engine.scan_and_record("term-1", 2, b"\x1b[3GTotal\x1b[9Gco");
        engine.scan_and_record("term-1", 3, b"st:\x1b[27G$1.20\r\n");
        engine.scan_and_record("term-1", 4, summary("1.50").as_bytes());
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 1.50).abs() < 1e-9, "{cost}");
        // The replay reads the missed total whole, but a total the ledger
        // holds comes after it: it is already inside that one.
        let log = format!("{}{}{}$ ", summary("1.00"), summary("1.20"), summary("1.50"));
        replay(&engine, &[log.as_bytes()], 5);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 1.50).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_summary_cut_at_the_end_of_a_disk_chunk_is_left_out() {
        let (engine, db, _tmp) = engine_with_terminal();
        replay(&engine, &[b"$ claude\r\n\x1b[3GTotal\x1b[9Gcost:\x1b[27G$12", b".34\r\n$ "], 3);
        assert_eq!(totals(&db).0, 0, "$12 is not what the line says");
        // A replay whose chunks hold the line whole records it.
        replay(&engine, &[summary("12.34").as_bytes()], 3);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1);
        assert!((cost - 12.34).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_terminal_whose_mark_a_replay_corrupted_scans_again() {
        let (engine, db, _tmp) = engine_with_terminal();
        // What a replay left before #1799: every live chunk was skipped.
        db.lock().meta_set("pty_scan_seq:term-1", &(u64::MAX - 1).to_string()).unwrap();
        engine.scan_and_record("term-1", 12, JSON_USAGE);
        assert_eq!(totals(&db).0, 1, "the next live chunk is scanned");
        assert_eq!(mark(&db).as_deref(), Some("12"), "and the mark is a live one again");
        engine.scan_and_record("term-1", 12, JSON_USAGE);
        assert_eq!(totals(&db).0, 1);
    }

    #[test]
    fn a_terminal_scanned_before_the_fix_learns_its_log_before_recording_from_it() {
        let (engine, db, _tmp) = engine_with_terminal();
        // Scanned before #1799: both totals are in the ledger, neither kept.
        db.lock().meta_set("pty_scan_seq:term-1", "40").unwrap();
        db.lock().meta_set("pty_scan_total:term-1", "1,0,0").unwrap();
        let log = format!("{}{}", summary("0.50"), summary("1.00"));
        replay(&engine, &[log.as_bytes()], 45);
        assert_eq!(totals(&db).0, 0, "its first replay only learns the lines");
        assert_eq!(db.lock().meta_get("pty_scan_keyed:term-1").unwrap().as_deref(), Some("1"));
        assert_eq!(mark(&db).as_deref(), Some("40"), "a learning replay leaves the live scan alone");
        let log = format!("{}{}{}", summary("0.50"), summary("1.00"), summary("1.80"));
        replay(&engine, &[log.as_bytes()], 50);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "a later replay records what is new");
        assert!((cost - 0.80).abs() < 1e-9, "{cost}");
        assert_eq!(mark(&db).as_deref(), Some("49"));
    }

    #[test]
    fn a_terminal_scanned_before_the_fix_still_learns_its_log_after_a_new_life() {
        use crate::pty_manager::{Lives, Output};
        let (engine, db, _tmp) = engine_with_terminal();
        // Scanned before #1799: $0.50 is in the ledger, never kept.
        db.lock().meta_set("pty_scan_seq:term-1", "40").unwrap();
        engine.scan_output("term-1", Output::Began { life: &Lives::default().begin("term-1") });
        // A reattach of the new life replays the log, the earlier life's
        // total included.
        replay(&engine, &[summary("0.50").as_bytes()], 3);
        assert_eq!(totals(&db).0, 0, "the earlier life's total is learned, not booked");
        let log = format!("{}{}", summary("0.50"), summary("0.70"));
        replay(&engine, &[log.as_bytes()], 5);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1);
        assert!((cost - 0.70).abs() < 1e-9, "{cost}");
    }

    /// The re-review's first case: a live read cut the earlier life's total
    /// ("$2" of "$2.25"), then the shell began a new life, and the new life's
    /// first disk replay (before it kept a line) reads the earlier tail.
    #[test]
    fn a_new_lifes_first_replay_doesnt_book_the_earlier_lifes_cut_total_again() {
        use crate::pty_manager::{Lives, Output};
        let (earlier, db, _tmp) = engine_with_terminal();
        earlier.scan_and_record("term-1", 1, b"\x1b[3GTotal\x1b[9Gcost:\x1b[27G$2");
        earlier.scan_and_record("term-1", 2, b".25\r\n$ ");
        assert!((totals(&db).1 - 2.00).abs() < 1e-9, "the cut read booked $2");
        // The daemon restarts: a new shell under the id, its output appended
        // to the earlier life's log.
        let new_life = TokenEngine::new(Arc::clone(&db));
        new_life.scan_output("term-1", Output::Began { life: &Lives::default().begin("term-1") });
        new_life.scan_output("term-1", Output::Data { seq: 0, bytes: b"$ " });
        let attach = TokenEngine::new(Arc::clone(&db));
        let log = format!("$ claude\r\n{}$ $ ", summary("2.25"));
        replay(&attach, &[log.as_bytes()], 1);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1);
        assert!(cost <= 2.25 + 1e-9, "never more than the true $2.25: {cost}");
    }

    /// The re-review's second case: the earlier life's last total was
    /// printed while nothing scanned it.
    #[test]
    fn a_new_lifes_first_replay_doesnt_book_an_earlier_unscanned_total_against_a_dropped_total() {
        use crate::pty_manager::{Lives, Output};
        let (earlier, db, _tmp) = engine_with_terminal();
        earlier.scan_and_record("term-1", 1, summary("3.00").as_bytes());
        // $5.00 is printed while the app is closed; then the daemon restarts.
        let new_life = TokenEngine::new(Arc::clone(&db));
        new_life.scan_output("term-1", Output::Began { life: &Lives::default().begin("term-1") });
        let attach = TokenEngine::new(Arc::clone(&db));
        let log = format!("{}{}$ ", summary("3.00"), summary("5.00"));
        replay(&attach, &[log.as_bytes()], 2);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1);
        assert!(cost <= 5.00 + 1e-9, "never more than the true $5.00: {cost}");
        // Only that first replay learns: the new life's later usage, printed
        // while nothing scanned, is booked by the next one.
        let log = format!("{}{}$ claude\r\n{}$ ", summary("3.00"), summary("5.00"), summary("0.40"));
        replay(&TokenEngine::new(Arc::clone(&db)), &[log.as_bytes()], 4);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 3.40).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_terminal_with_no_scanning_behind_it_books_from_its_first_replay() {
        use crate::pty_manager::{Lives, Output};
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_output("term-1", Output::Began { life: &Lives::default().begin("term-1") });
        replay(&engine, &[summary("0.60").as_bytes()], 3);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 1, "a brand-new terminal's first replay is not learn-only");
        assert!((cost - 0.60).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_new_terminal_keeps_its_lines_from_its_first_event() {
        let (engine, db, _tmp) = engine_with_terminal();
        engine.scan_and_record("term-1", 3, summary("0.70").as_bytes());
        assert_eq!(db.lock().meta_get("pty_scan_keyed:term-1").unwrap().as_deref(), Some("1"));
        let log = format!("{}{}", summary("0.70"), summary("0.90"));
        replay(&engine, &[log.as_bytes()], 6);
        let (calls, cost) = totals(&db);
        assert_eq!(calls, 2);
        assert!((cost - 0.90).abs() < 1e-9, "{cost}");
    }

    #[test]
    fn a_line_whose_booking_fails_is_booked_by_a_later_replay() {
        let (engine, db, _tmp) = engine_with_terminal();
        let fail = "CREATE TRIGGER fail_spend BEFORE INSERT ON spend_events BEGIN SELECT RAISE(ABORT, 'test'); END;";
        db.lock().conn_ref().execute_batch(fail).unwrap();
        replay(&engine, &[JSON_USAGE], 3);
        assert_eq!(totals(&db).0, 0);
        let digest: String = Sha256::digest(JSON_USAGE).iter().map(|b| format!("{b:02x}")).collect();
        assert!(!db.lock().pty_scan_seen("term-1", &format!("json:{digest}")).unwrap(), "the claim is given back");
        db.lock().conn_ref().execute_batch("DROP TRIGGER fail_spend;").unwrap();
        replay(&engine, &[JSON_USAGE], 3);
        assert_eq!(totals(&db).0, 1);
    }

    #[test]
    fn a_booking_that_fails_halfway_leaves_no_row_to_book_twice() {
        let (engine, db, _tmp) = engine_with_terminal();
        let spend_rows = |db: &Arc<Mutex<Db>>| -> i64 {
            db.lock()
                .conn_ref()
                .query_row("SELECT COUNT(*) FROM spend_events WHERE source_id = 'sess-1799'", [], |r| r.get(0))
                .unwrap()
        };
        {
            let d = db.lock();
            d.conn_ref()
                .execute_batch(
                    "INSERT INTO sessions (id, name, color, icon, project_root, agent_config, status, created_at, last_active)
                     VALUES ('sess-1799', 's', 'c', 'i', '/tmp/no-such-root-1799', '{}', 'idle', '2026-01-01', '2026-01-01');
                     CREATE TRIGGER fail_tokens BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'test'); END;",
                )
                .unwrap();
        }
        // The ledger row is written, then the session's counters fail.
        replay_of(&engine, "sess-1799", &[JSON_USAGE], 3);
        assert_eq!(spend_rows(&db), 0, "the row went with the counters");
        db.lock().conn_ref().execute_batch("DROP TRIGGER fail_tokens;").unwrap();
        replay_of(&engine, "sess-1799", &[JSON_USAGE], 3);
        assert_eq!(spend_rows(&db), 1);
    }

    #[test]
    fn live_mark_reads_a_disk_log_seq_as_unset() {
        assert_eq!(live_mark(None), None);
        assert_eq!(live_mark(Some("garbage")), None);
        assert_eq!(live_mark(Some("17")), Some(17));
        assert_eq!(live_mark(Some(&(u64::MAX / 2 - 1).to_string())), Some(u64::MAX / 2 - 1));
        assert_eq!(live_mark(Some(&(u64::MAX / 2).to_string())), None);
        assert_eq!(live_mark(Some(&(u64::MAX - 1).to_string())), None);
    }

    #[test]
    fn a_disk_chunk_yields_every_usage_line_in_screen_order() {
        let mut chunk = vec![0x9c, b'x']; // the tail of a character cut by the chunk before
        chunk.extend_from_slice(summary("0.10").as_bytes());
        chunk.extend_from_slice(JSON_USAGE);
        chunk.extend_from_slice(b"\r\n");
        chunk.extend_from_slice(summary("0.30").as_bytes());
        chunk.extend_from_slice(b"\x1b[3GTotal\x1b[9Gcost:\x1b[27G$0.4"); // cut short
        let keys: Vec<String> = scan_disk_chunk("s", &chunk).into_iter().map(|f| f.key).collect();
        assert_eq!(keys.len(), 3, "{keys:?}");
        assert_eq!(keys[0], "total:0.1,0,0");
        assert!(keys[1].starts_with("json:") && keys[1].len() == 5 + 64, "{}", keys[1]);
        assert_eq!(keys[2], "total:0.3,0,0");
        // The key of a line is the same live and replayed.
        assert_eq!(scan_pty_output_found("s", JSON_USAGE).unwrap().key, keys[1]);
        assert_eq!(scan_pty_output_found("s", summary("0.10").as_bytes()).unwrap().key, keys[0]);
    }
}

#[cfg(test)]
mod retirement_tests {
    use super::*;

    #[test]
    fn every_retirement_is_a_normalized_id_a_date_and_a_priced_replacement() {
        for row in MODEL_RETIREMENTS {
            let prefix = row.prefix;
            assert_eq!(normalize_model_id(prefix), prefix, "{prefix} is normalized");
            assert!(chrono::NaiveDate::parse_from_str(row.retires, "%Y-%m-%d").is_ok(), "{} is a date", row.retires);
            assert!(!row.label.is_empty());
            match (row.platform, row.replacement) {
                (ModelPlatform::FirstParty, Some((replacement, replacement_label))) => {
                    assert!(builtin_prices(replacement).is_some(), "{replacement} is priced");
                    assert!(model_retirement(replacement).is_none(), "{replacement} doesn't retire itself");
                    assert!(!replacement_label.is_empty());
                }
                (ModelPlatform::FirstParty, None) => panic!("{prefix}: a first-party row names its replacement"),
                (_, Some(_)) => panic!("{prefix}: a partner row is never offered a first-party replacement"),
                (_, None) => {}
            }
        }
    }

    #[test]
    fn model_platform_reads_each_id_shape() {
        use ModelPlatform::*;
        for (id, platform, base) in [
            ("claude-opus-4-1", FirstParty, "claude-opus-4-1"),
            ("claude-opus-4-1-20250805", FirstParty, "claude-opus-4-1-20250805"),
            ("gpt-6.1-terra", FirstParty, "gpt-6.1-terra"),
            ("anthropic.claude-opus-4-1-20250805-v1:0", Bedrock, "claude-opus-4-1-20250805"),
            ("us.anthropic.claude-opus-4-1-20250805-v1:0", Bedrock, "claude-opus-4-1-20250805"),
            ("global.anthropic.claude-opus-4-1-20250805-v1:0", Bedrock, "claude-opus-4-1-20250805"),
            ("us-gov.anthropic.claude-opus-4-1-20250805-v1:0", Bedrock, "claude-opus-4-1-20250805"),
            ("anthropic.claude-opus-4-1-20250805-v1", Bedrock, "claude-opus-4-1-20250805"),
            ("anthropic.claude-opus-4-1-20250805", Bedrock, "claude-opus-4-1-20250805"),
            ("claude-opus-4-1@20250805", Vertex, "claude-opus-4-1"),
            ("claude-opus-4-1@latest", FirstParty, "claude-opus-4-1@latest"),
        ] {
            assert_eq!(model_platform(id), (platform, base), "{id}");
        }
    }

    #[test]
    fn opus_4_1_retires_on_bedrock_and_vertex_on_their_own_dates() {
        for id in [
            "anthropic.claude-opus-4-1-20250805-v1:0",
            "us.anthropic.claude-opus-4-1-20250805-v1:0",
            "eu.anthropic.claude-opus-4-1-20250805-v1:0",
        ] {
            let r = model_retirement(id).unwrap_or_else(|| panic!("{id} retires on Bedrock"));
            assert_eq!(r.model, id);
            assert_eq!((r.label.as_str(), r.platform, r.retires.as_str()), ("Opus 4.1", ModelPlatform::Bedrock, "2027-01-08"));
            assert_eq!((r.replacement, r.replacement_label), (None, None), "no first-party swap");
        }
        let v = model_retirement("claude-opus-4-1@20250805").expect("the Vertex id retires");
        assert_eq!((v.platform, v.retires.as_str()), (ModelPlatform::Vertex, "2026-09-14"));
        assert_eq!(v.replacement, None, "no first-party swap");
        // First-party Opus 4.1 has no published date, nor do Opus 4 or 4.5
        // on a partner platform.
        assert!(model_retirement("claude-opus-4-1").is_none());
        assert!(model_retirement("claude-opus-4-1-20250805").is_none());
        assert!(model_retirement("anthropic.claude-opus-4-20250514-v1:0").is_none());
        assert!(model_retirement("claude-opus-4-5@20251101").is_none());
        assert!(model_retirement("anthropic.claude-opus-4-10-20260101-v1:0").is_none(), "a prefix only ends at a dash");
    }

    #[test]
    fn sonnet_4_5_retires_by_prefix_dated_id_included() {
        let r = model_retirement("claude-sonnet-4-5-20250929").expect("the dated id matches the prefix");
        assert_eq!(r.model, "claude-sonnet-4-5-20250929");
        assert_eq!(r.label, "Sonnet 4.5");
        assert_eq!(r.platform, ModelPlatform::FirstParty);
        assert_eq!(r.retires, "2026-11-30");
        assert_eq!(r.replacement.as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!(r.replacement_label.as_deref(), Some("Sonnet 5.5"));
        assert!(model_retirement("claude-sonnet-4-5").is_some());
        assert!(model_retirement(" claude-sonnet-4-5 ").is_some(), "the raw id is trimmed");
        assert!(model_retirement("claude-sonnet-4-6").is_none());
        assert!(model_retirement("claude-sonnet-4-50").is_none(), "a prefix only ends at a dash");
        assert!(model_retirement("claude-sonnet-5-5").is_none());
        assert!(model_retirement("claude-sonnet-4-5-latest").is_none(), "only a dated snapshot follows the dash");
    }

    #[test]
    fn opus_4_5_retires_on_the_claude_api_bare_and_dated() {
        for id in ["claude-opus-4-5", "claude-opus-4-5-20251101"] {
            let r = model_retirement(id).unwrap_or_else(|| panic!("{id} retires"));
            assert_eq!(r.model, id);
            assert_eq!((r.label.as_str(), r.platform, r.retires.as_str()), ("Opus 4.5", ModelPlatform::FirstParty, "2027-01-22"));
            assert_eq!(r.replacement.as_deref(), Some("claude-opus-5-6"));
            assert_eq!(r.replacement_label.as_deref(), Some("Opus 5.6"));
        }
        // The newest Opus the builtin catalog offers, so a switched crew
        // isn't asked to move again.
        let opus: Vec<String> = crate::provider_router::builtin_providers()
            .into_values()
            .flat_map(|p| p.models)
            .map(|m| m.id)
            .filter(|id| id.starts_with("claude-opus-"))
            .collect();
        assert_eq!(opus.iter().max().map(String::as_str), Some("claude-opus-5-6"), "{opus:?}");
        assert!(model_retirement("claude-opus-4-6").is_none());
        assert!(model_retirement("claude-opus-4-50").is_none(), "a prefix only ends at a dash");
        // Bedrock and Vertex set their own dates.
        for id in [
            "claude-opus-4-5@20251101",
            "anthropic.claude-opus-4-5-20251101-v1:0",
            "us.anthropic.claude-opus-4-5-20251101-v1:0",
            "global.anthropic.claude-opus-4-5-20251101-v1:0",
        ] {
            assert!(model_retirement(id).is_none(), "{id}");
        }
    }

    #[test]
    fn partner_platform_ids_never_retire_on_the_first_party_date() {
        // Bedrock and Vertex set their own schedules (Sonnet 4.5 has no
        // published one there), and Switch would rewrite these to a bare
        // first-party id, changing the provider.
        for id in [
            "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
            "anthropic.claude-sonnet-4-5-20250929-v1:0",
            "claude-sonnet-4-5@20250929",
        ] {
            assert!(model_retirement(id).is_none(), "{id}");
        }
        assert!(model_retirements(&["claude-sonnet-4-5@20250929".to_string()]).is_empty());
    }

    #[test]
    fn model_retirements_lists_each_retiring_id_once() {
        let models: Vec<String> = ["claude-sonnet-4-5", "claude-opus-5-5", "claude-sonnet-4-5", "claude-sonnet-4-5-20250929"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let ids: Vec<String> = model_retirements(&models).into_iter().map(|r| r.model).collect();
        assert_eq!(ids, vec!["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"]);
        assert!(model_retirements(&[]).is_empty());
    }
}
