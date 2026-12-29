//! CLI substrate: runs a stage via headless Claude Code (`claude -p`).
//!
//! All parsing/arg-building is pure and unit-tested; the live spawn lives in
//! `CliRunner::run` (added in a later task). The agent runs with
//! `--permission-mode bypassPermissions` inside the workspace's isolated git
//! worktree, bounded by `--max-turns`, with the post-stage checkpoint as the
//! human control point.

use crate::error::{AppError, AppResult};
use crate::orchestrator::runner::{parse_verdict, user_input_for, AgentRunner, StageContext};
use crate::orchestrator::types::{ArtifactKind, StageArtifact, StageInput, StageOutcome, StageSpec, StageStatus};
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

/// Fail a CLI stage if it emits NO output for this long — a hung CLI, not a
/// busy one. A stage that keeps streaming (a long build/release) stays alive.
const IDLE_TIMEOUT_SECS: u64 = 300; // 5 minutes of silence
/// Claude Code's default ceiling on one foreground Bash/PowerShell command
/// (`BASH_MAX_TIMEOUT_MS`, 10 minutes). While such a call is open the CLI is
/// silent by design, so the idle window stretches to it ([`command_idle_window`]).
const BASH_MAX_TIMEOUT_DEFAULT_MS: u64 = 600_000;
/// Slack on top of the command ceiling for the CLI to report the result.
const COMMAND_RESULT_SLACK_SECS: u64 = 60;
/// Absolute backstop: even a trickle of output can't run forever.
const ABS_CAP_SECS: u64 = 3600; // 60 minutes total
/// Claude Code only: how long the process may stay open after its terminal
/// `result` event. Recent CLIs keep `-p` alive to wait for background work
/// the turn started (a dev server, a watch build); the stage's hand-off is the
/// `result`, so the runner stops the CLI once this grace runs out. A `result`
/// that leaves a background subagent or workflow running waits longer
/// ([`BACKGROUND_WAIT_SECS`]): that work brings another turn.
const SETTLE_AFTER_RESULT_SECS: u64 = 30;
/// Claude Code only: the CLI's own ceiling on waiting for background work
/// after a turn (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`). Its default, passed
/// explicitly so that it stays below [`BACKGROUND_WAIT_SECS`].
pub(crate) const BG_WAIT_CEILING_MS: u64 = 600_000;
/// How long a stage waits after a `result` for the background work it left
/// ([`BackgroundWatch`], #1820): the CLI's own ceiling plus the settle grace,
/// so its next turn, or its own exit, comes first.
const BACKGROUND_WAIT_SECS: u64 = BG_WAIT_CEILING_MS / 1000 + SETTLE_AFTER_RESULT_SECS;

#[derive(Deserialize, Debug, Default)]
struct CliResult {
    #[serde(default)]
    result: String,
    #[serde(default)]
    is_error: bool,
    /// "success" on a clean finish; "error_max_turns"/"error_during_execution"
    /// otherwise — sometimes with `is_error: false` (a success-shaped failure).
    #[serde(default)]
    subtype: Option<String>,
    #[serde(default)]
    total_cost_usd: f64,
    #[serde(default)]
    usage: CliUsage,
    /// The CLI session ID from the result event — carries forward for resume.
    #[serde(default)]
    session_id: Option<String>,
    /// Why the run ended (Claude Code ≥ 2.1.319), e.g. [`TOOL_DEFERRED`] or
    /// [`DEFERRED_TOOL_UNAVAILABLE`]. Older CLIs leave it unset.
    #[serde(default)]
    terminal_reason: Option<String>,
    /// The tool call a PreToolUse hook deferred (`permissionDecision: "defer"`).
    #[serde(default)]
    deferred_tool_use: Option<CliDeferredToolUse>,
    /// Start-up errors (Claude Code ≥ 2.1.323), e.g. the settings that failed
    /// validation ([`refused_setting`]). Kept untyped: only strings are read.
    #[serde(default)]
    errors: Option<serde_json::Value>,
    /// Why the CLI never started the session (Claude Code ≥ 2.1.323), e.g.
    /// [`SANDBOX_REQUIRED_UNAVAILABLE`]. Older CLIs leave it unset.
    #[serde(default)]
    startup_failure_reason: Option<String>,
    /// Turns the session ran; a start-up stop reports 0.
    #[serde(default)]
    num_turns: Option<u64>,
    /// The tool calls Claude Code refused with nobody to ask (`bypassPermissions`
    /// asks or denies some calls since 2.1.326). Kept untyped: a missing or
    /// malformed list reads as none ([`refused_calls`]).
    #[serde(default)]
    permission_denials: Option<serde_json::Value>,
}

#[derive(Deserialize, Debug, Default)]
struct CliDeferredToolUse {
    /// The paused call's `tool_use` id. Kept so the halt names the exact
    /// call; nothing reads it yet.
    #[serde(default)]
    #[allow(dead_code)]
    id: String,
    #[serde(default)]
    name: String,
    /// The paused call's arguments — previewed in the halt
    /// ([`deferred_call_preview`]).
    #[serde(default)]
    input: Option<Value>,
}

#[derive(Deserialize, Debug, Default, Clone, PartialEq)]
pub(crate) struct CliUsage {
    #[serde(default)]
    pub(crate) input_tokens: u64,
    #[serde(default)]
    pub(crate) output_tokens: u64,
    #[serde(default)]
    pub(crate) cache_read_input_tokens: u64,
    #[serde(default)]
    pub(crate) cache_creation_input_tokens: u64,
    /// `cache_creation.ephemeral_1h_input_tokens`: the part of
    /// `cache_creation_input_tokens` written with a 1-hour TTL (`0` without
    /// the breakdown).
    #[serde(default, rename = "cache_creation", deserialize_with = "one_hour_writes")]
    pub(crate) cache_creation_1h_input_tokens: u64,
    /// One streamed message ran in fast mode (`usage.speed: "fast"`). Only
    /// set per message by [`usage_from_stream_event`]; a sum doesn't carry it.
    #[serde(skip)]
    pub(crate) fast: bool,
    /// The model that answered one streamed message (`message.model`) — a
    /// subagent's can differ from the stage's. Only set per message by
    /// [`usage_from_stream_event`]; `None` means the stage's model.
    #[serde(skip)]
    pub(crate) model: Option<String>,
    /// The usage is ONE request's (a Claude Code `assistant` message), so its
    /// own prompt size picks a per-request price tier
    /// ([`crate::token_engine::request_prices`]). Only set per message by
    /// [`usage_from_stream_event`]; a Codex turn total or a sum spans many
    /// requests and keeps the base tier.
    #[serde(skip)]
    pub(crate) one_request: bool,
}

fn one_hour_writes<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let v = Value::deserialize(d)?;
    Ok(v.get("ephemeral_1h_input_tokens").and_then(Value::as_u64).unwrap_or(0))
}

impl CliUsage {
    fn add(&mut self, other: &CliUsage) {
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cache_read_input_tokens += other.cache_read_input_tokens;
        self.cache_creation_input_tokens += other.cache_creation_input_tokens;
        self.cache_creation_1h_input_tokens += other.cache_creation_1h_input_tokens;
    }

    /// Every token the usage counts (input, output, cache reads and writes).
    fn total(&self) -> u64 {
        self.input_tokens + self.output_tokens + self.cache_read_input_tokens + self.cache_creation_input_tokens
    }
}

/// Per-message usage from an `assistant` NDJSON stream event: the message id
/// (the CLI emits ONE assistant event per content block, each repeating the
/// same message's usage — summing raw events double/triple-counts multi-block
/// turns) plus the usage tuple. Callers keep the LATEST usage per id and sum
/// across ids, so a stop/timeout that never sees the terminal `result` event
/// still reports an honest ESTIMATE of the burned spend instead of zero.
/// A missing id yields `None` for the id — the caller keys it uniquely.
/// The usage carries the message's own `message.model` (a subagent may run
/// on another model than the stage; `None` when the event names none).
pub(crate) fn usage_from_stream_event(v: &Value) -> Option<(Option<String>, CliUsage)> {
    if v.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let msg = v.get("message")?;
    let u = msg.get("usage")?;
    let g = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    let id = msg.get("id").and_then(Value::as_str).map(str::to_string);
    Some((
        id,
        CliUsage {
            input_tokens: g("input_tokens"),
            output_tokens: g("output_tokens"),
            cache_read_input_tokens: g("cache_read_input_tokens"),
            cache_creation_input_tokens: g("cache_creation_input_tokens"),
            cache_creation_1h_input_tokens: crate::token_engine::one_hour_cache_writes(u),
            fast: crate::token_engine::is_fast(crate::token_engine::usage_speed(u).as_deref()),
            model: msg.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()).map(str::to_string),
            one_request: true,
        },
    ))
}

// ─── Context size (the Direct stage context meter, #895) ─────────────────

/// The context size of one top-level `assistant` stream event: input + cache
/// read + cache write — the size of the prompt that message answered, the
/// same definition as Talk's `contextTokens` — with the message's own
/// `message.model` (`None` when it names none). `None` for any other event,
/// for a sub-agent's message (`parent_tool_use_id` set: its context is its
/// own, not the stage's), for the CLI's synthetic notices
/// (`model: "<synthetic>"`) and for a message with no prompt tokens.
pub(crate) fn context_from_stream_event(v: &Value) -> Option<(u64, Option<String>)> {
    if v.get("type").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
        return None;
    }
    let msg = v.get("message")?;
    let model = msg.get("model").and_then(Value::as_str).filter(|m| !m.is_empty());
    if model == Some("<synthetic>") {
        return None;
    }
    let u = msg.get("usage")?;
    let g = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    let tokens = g("input_tokens") + g("cache_read_input_tokens") + g("cache_creation_input_tokens");
    (tokens > 0).then(|| (tokens, model.map(str::to_string)))
}

/// The window Claude Code gives a model id that carries the `[1m]`
/// capability suffix (`claude-opus-5-5[1m]`, `sonnet[1m]`).
const ONE_M_CONTEXT: u64 = 1_000_000;

/// True when a model id asks for the 1M window (`[1m]`, any case).
pub(crate) fn has_1m_suffix(model: &str) -> bool {
    model.to_ascii_lowercase().contains("[1m]")
}

/// The window Claude Code runs a built-in model at when the model reaches 1M
/// only through its `[1m]` variant: "A model that reaches 1M only through its
/// `[1m]` variant, such as Opus 4.6, runs at 200K without it"
/// (<https://code.claude.com/docs/en/model-config>, checked 2026-12-03).
const CLAUDE_CODE_WINDOW_WITHOUT_1M: u64 = 200_000;

/// Whether Claude Code runs `model` at [`CLAUDE_CODE_WINDOW_WITHOUT_1M`]
/// whatever the catalog lists (#1447): a built-in Anthropic id
/// ([`is_builtin_claude_model`]) without a native 1M window
/// ([`is_native_1m_claude`]), such as plain `claude-opus-4-6`, which the
/// catalog lists at the API's 1M. A gateway's model is sized by the catalog
/// ([`context_window_env`]), so it is not capped here.
fn capped_without_1m(model: &str) -> bool {
    is_builtin_claude_model(model) && !is_native_1m_claude(model)
}

/// The context window of the model a Claude Code stage runs on (`model`:
/// the stage's configured model, or the one Claude Code ran it on instead):
/// 1M when the id carries `[1m]` — the catalog lists the base id's window,
/// which that session doesn't have — else `catalog`'s window for it, at most
/// 200K for a built-in model that reaches 1M only through `[1m]`
/// ([`capped_without_1m`]). `None` when unknown: the meter is then hidden,
/// never drawn against a guessed 200k. Pure (the built-in catalog it reads
/// is static).
pub(crate) fn stage_context_window(model: &str, catalog: impl FnOnce(&str) -> Option<u64>) -> Option<u64> {
    if has_1m_suffix(model) {
        return Some(ONE_M_CONTEXT);
    }
    let window = catalog(model).filter(|w| *w > 0)?;
    if capped_without_1m(model) {
        return Some(window.min(CLAUDE_CODE_WINDOW_WITHOUT_1M));
    }
    Some(window)
}

/// The window of an interactive Claude Code session (Run's Context section)
/// whose transcript names `model` and last held `tokens`, given the
/// catalog's `window` for it. The transcript's `message.model` drops the
/// `[1m]` suffix, so for a built-in model that reaches 1M only through
/// `[1m]` while the catalog lists 1M ([`capped_without_1m`]) it can't say
/// which variant runs: a session past 200K is on `[1m]`, so 1M; else `None`,
/// the meter hidden rather than drawn against a guess (#1447). Any other
/// model: [`stage_context_window`]. Pure.
pub(crate) fn session_context_window(model: &str, tokens: Option<u64>, window: Option<u64>) -> Option<u64> {
    let window = window.filter(|w| *w > 0)?;
    if capped_without_1m(model) && window > CLAUDE_CODE_WINDOW_WITHOUT_1M {
        return tokens.filter(|t| *t > CLAUDE_CODE_WINDOW_WITHOUT_1M).map(|_| ONE_M_CONTEXT);
    }
    stage_context_window(model, |_| Some(window))
}

/// A Claude Code stage's context window from the provider catalog (gateway
/// and custom entries included), through [`stage_context_window`]: what the
/// Direct stage meter reads.
pub(crate) fn catalog_context_window(model: &str) -> Option<u64> {
    stage_context_window(model, |m| {
        crate::token_engine::catalog().and_then(|r| r.find_model(m).map(|(_, info)| info.max_context))
    })
}

/// A model's context window as the provider's API gives it, for Talk's own
/// engine, which calls the API directly: 1M for a `[1m]` id, else the
/// catalog's window, never Claude Code's 200K for a model that reaches 1M
/// only through `[1m]` there (#1447). `None` when unknown.
pub(crate) fn api_context_window(model: &str) -> Option<u64> {
    if has_1m_suffix(model) {
        return Some(ONE_M_CONTEXT);
    }
    crate::token_engine::catalog()
        .and_then(|r| r.find_model(model).map(|(_, info)| info.max_context))
        .filter(|w| *w > 0)
}

/// Folds a Claude stage's stream into its latest context reading. The CLI
/// sends one `assistant` event per content block, each repeating its
/// message's usage, so a reading is handed on only when it CHANGED: at most
/// one per message, never a DB write per block. A stage's watch
/// ([`Self::for_stage`]) also knows what its compaction point depends on
/// besides the window (#1422), and [`Self::reading`] hands each reading on
/// with that point.
#[derive(Default, Debug)]
pub(crate) struct ContextWatch {
    last: Option<(u64, Option<u64>)>,
    windows: std::collections::HashMap<String, Option<u64>>,
    /// A reading clearly passed the stage's compaction point this attempt
    /// (#1422): the point is not sent again ([`Self::compaction_point`])
    /// unless a compaction brings it back ([`Self::compacted_at`]).
    past_point: bool,
    /// The window of the last reading (`None`: unknown, or no reading yet).
    window: Option<u64>,
    /// The point [`claude_compaction_point`] gave with the last reading,
    /// sent or dropped.
    point: Option<(u64, Certainty)>,
    /// The stage's Claude Code version (`None`: unknown).
    version: Option<String>,
    /// The user's own auto-compact variables, as the stage's CLI sees them.
    user: UserCompaction,
    /// The user's own [`DISABLE_1M_CONTEXT_ENV`] is on: each window goes
    /// through [`window_without_1m`] (#1449).
    no_1m: bool,
}

impl ContextWatch {
    /// The watch for one attempt of a Claude stage on Claude Code `version`,
    /// with the user's own auto-compact variables read the way its CLI
    /// process will see them ([`UserCompaction::from_env`] through
    /// [`stage_env_value`]), its [`DISABLE_1M_CONTEXT_ENV`] included
    /// ([`user_1m_context_off`]).
    pub(crate) fn for_stage(version: Option<String>) -> Self {
        Self {
            version,
            user: UserCompaction::from_env(stage_env_value),
            no_1m: user_1m_context_off(stage_env_value),
            ..Self::default()
        }
    }

    /// Feed one stream event. `window_model` is the model whose window the
    /// stage has — its configured model (a `[1m]` id included), or the one
    /// Claude Code ran it on instead — never the message's `message.model`,
    /// which drops the `[1m]` suffix. `window_of` looks a model's window up
    /// (once per model), held to 200K while the user turned 1M context off
    /// ([`window_without_1m`]). Returns the reading to persist —
    /// `(tokens, window)` — when it changed.
    pub(crate) fn observe(
        &mut self,
        v: &Value,
        window_model: &str,
        window_of: impl FnOnce(&str) -> Option<u64>,
    ) -> Option<(u64, Option<u64>)> {
        let (tokens, _) = context_from_stream_event(v)?;
        let no_1m = self.no_1m;
        let window = *self.windows.entry(window_model.to_string()).or_insert_with_key(|m| {
            let window = window_of(m);
            if no_1m {
                window_without_1m(m, window)
            } else {
                window
            }
        });
        self.window = window;
        let reading = (tokens, window);
        if self.last == Some(reading) {
            return None;
        }
        self.last = Some(reading);
        Some(reading)
    }

    /// [`Self::observe`], with where Claude Code will compact the stage
    /// (#1422): [`claude_compaction_point`] for `window_model`, this watch's
    /// version and the user's variables, dropped once a reading passed it
    /// ([`Self::compaction_point`]). What the stream fold emits.
    pub(crate) fn reading(
        &mut self,
        v: &Value,
        window_model: &str,
        window_of: impl FnOnce(&str) -> Option<u64>,
    ) -> Option<ContextReading> {
        let (tokens, window) = self.observe(v, window_model, window_of)?;
        let point = claude_compaction_point(self.version.as_deref(), window, window_model, &self.user);
        Some((tokens, window, self.compaction_point(tokens, point)))
    }

    /// Feed one stream event: true when it is the stage's own
    /// `compact_boundary` ([`is_stage_compact_boundary`]). The last reading
    /// is then forgotten, so the first one after the compaction is handed
    /// on even if it repeats it (#1422), and a compaction Claude Code made on
    /// its own may bring a dropped point back ([`Self::compacted_at`]).
    pub(crate) fn compacted(&mut self, v: &Value) -> bool {
        if !is_stage_compact_boundary(v) {
            return false;
        }
        self.last = None;
        if let Some(pre_tokens) = auto_compaction_pre_tokens(v) {
            self.compacted_at(pre_tokens);
        }
        true
    }

    /// What Claude Code compacting the stage on its own, with `pre_tokens`
    /// in context just before, says about its point (#1446). Near the point
    /// it confirms it: the point is kept. Near the window's end (from
    /// [`NEAR_WINDOW_PERCENT`] of it) after a dropped Likely point, the
    /// attempt ran on the full window until now, and the point comes back,
    /// still Likely: a session that starts by resuming a conversation
    /// already past 400K uses "1M until the conversation compacts", then
    /// Claude Code's `auto` setting again, which compacts near 400K
    /// (<https://code.claude.com/docs/en/model-config>, "Sessions that run
    /// past 400K by default", checked 2026-12-03). Still Likely, since the
    /// rollout and the user's settings files decide as before; if the
    /// session doesn't compact there after all, the next reading past the
    /// point drops it again. Anywhere else (the user's own `/autocompact`,
    /// say at 700K) the point stays dropped, and so does a Certain one: the
    /// user's own window takes precedence over every other setting, and the
    /// docs line is about the default window, so a session that ran past it
    /// gives no reason to claim it again.
    pub(crate) fn compacted_at(&mut self, pre_tokens: u64) {
        let (Some((at, Certainty::Likely)), Some(window)) = (self.point, self.window) else {
            return;
        };
        let near_window = pre_tokens.saturating_mul(100) >= window.saturating_mul(NEAR_WINDOW_PERCENT);
        if self.past_point && pre_tokens > at && near_window {
            self.past_point = false;
        }
    }

    /// The compaction point to send with a reading of `tokens` (#1422):
    /// `point` ([`claude_compaction_point`]) until a reading clearly passes
    /// it — above [`PAST_POINT_PERCENT`] of it, which only a stage that did
    /// not compact there reaches, since a compaction starts the reading over
    /// — then none for the rest of the attempt. Such a session compacts
    /// later than the point said: it is not in the rollout yet, the user's
    /// own `/autocompact` or settings chose another window, it resumed a
    /// conversation already past the point, or Claude Code raised its window
    /// (2.1.335: "Fixed the context usage indicator showing full after a
    /// session went back from the 400K auto-compact window to 1M"). Only a
    /// compaction near the window's end brings it back ([`Self::compacted_at`]).
    pub(crate) fn compaction_point(&mut self, tokens: u64, point: Option<(u64, Certainty)>) -> Option<(u64, Certainty)> {
        self.point = point;
        if self.past_point {
            return None;
        }
        let (at, _) = point?;
        if tokens.saturating_mul(100) > at.saturating_mul(PAST_POINT_PERCENT) {
            self.past_point = true;
            return None;
        }
        point
    }
}

/// What [`ContextWatch::reading`] hands on: the tokens, the window (`None`:
/// unknown) and where Claude Code will compact the stage (`None`: the
/// window's end).
pub(crate) type ContextReading = (u64, Option<u64>, Option<(u64, Certainty)>);

/// How far a reading must be past its compaction point, in percent of the
/// point, before [`ContextWatch::compaction_point`] stops sending it: Claude
/// Code compacts "near" the point, so a reading just over it proves nothing
/// yet.
pub const PAST_POINT_PERCENT: u64 = 110;

/// How full the window must have been, in percent of it, for a compaction
/// to count as one at the window's end ([`ContextWatch::compacted_at`]):
/// Claude Code compacts the full window some way short of its end, keeping
/// room for the summary.
pub const NEAR_WINDOW_PERCENT: u64 = 80;

/// The context just before a compaction Claude Code made on its own: a
/// `compact_boundary`'s `compact_metadata.pre_tokens` when its `trigger` is
/// `auto` (the Agent SDK's `SDKCompactBoundaryMessage`,
/// <https://code.claude.com/docs/en/agent-sdk/typescript>). A manual
/// `/compact` says nothing about where Claude Code compacts: `None`, as for
/// a boundary that carries no count.
pub(crate) fn auto_compaction_pre_tokens(v: &Value) -> Option<u64> {
    let meta = v.get("compact_metadata")?;
    if meta.get("trigger").and_then(Value::as_str) != Some("auto") {
        return None;
    }
    meta.get("pre_tokens").and_then(Value::as_u64)
}

/// Whether a stream event is Claude Code compacting the stage's own
/// conversation: a `system` event with subtype `compact_boundary` (the
/// marker `transcripts` also reads) that no sub-agent sent — a sub-agent's
/// context is its own, not the stage's.
pub(crate) fn is_stage_compact_boundary(v: &Value) -> bool {
    v.get("type").and_then(Value::as_str) == Some("system")
        && v.get("subtype").and_then(Value::as_str) == Some("compact_boundary")
        && v.get("parent_tool_use_id").is_none_or(Value::is_null)
}

// ─── Where Claude Code compacts (#1422) ──────────────────────────────────
//
// Sources, checked 2026-12-03:
// - the changelog, <https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md>;
// - the environment variable reference, <https://code.claude.com/docs/en/env-vars>;
// - model configuration, <https://code.claude.com/docs/en/model-config>
//   ("Set the auto-compact window", "Default auto-compact thresholds",
//   "Compaction near 400K on a 1M model").

/// The first Claude Code that compacts a 1M session well before the window
/// fills. 2.1.334: "Changed auto-compact's per-model auto setting to near
/// 400K on most current 1M models, `-p` and SDK runs too (rolling out; on
/// now with third-party providers or telemetry off); see `/autocompact`"
/// (<https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md>).
pub const CLAUDE_AUTO_COMPACT_400K_FLOOR: &str = "2.1.334";
/// Where that release compacts a 1M session: "near 400K".
pub const AUTO_COMPACT_POINT_1M: u64 = 400_000;

/// Whether `model` is one of the "current models with a native 1M window"
/// that Claude Code's `auto` setting compacts near 400K: "These models
/// include the Fable models, Sonnet 5 and later, Haiku 5.5, and Opus 4.7 and
/// later" (<https://code.claude.com/docs/en/model-config>, "Default
/// auto-compact thresholds", checked 2026-12-03). Opus 4.6 and Sonnet 4.6
/// are not: they reach 1M only through `[1m]` and "compact at the 200K
/// boundary" without it, so a `[1m]` suffix never makes a model native.
/// Decided on the normalized id ([`crate::token_engine::normalize_model_id`]:
/// no `[1m]`, date, Bedrock version or provider prefix), which must read
/// `claude-<family>-<major>[-<minor>]`; anything else (an alias such as
/// `sonnet`, which a provider or the user's `ANTHROPIC_DEFAULT_*_MODEL` can
/// point at an older model; `claude-sonnet-latest`; an older
/// `claude-3-5-sonnet` id) is not. Pure.
pub(crate) fn is_native_1m_claude(model: &str) -> bool {
    let id = crate::token_engine::normalize_model_id(&model.trim().to_ascii_lowercase());
    let Some(rest) = id.strip_prefix("claude-") else {
        return false;
    };
    let number = |p: &str| -> Option<u32> {
        if (1..=2).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()) {
            p.parse().ok()
        } else {
            None
        }
    };
    let mut parts = rest.split('-');
    let family = parts.next().unwrap_or_default();
    let Some(major) = parts.next().and_then(number) else {
        return false;
    };
    let minor = match parts.next() {
        None => 0,
        Some(p) => match number(p) {
            Some(n) => n,
            None => return false,
        },
    };
    if parts.next().is_some() {
        return false;
    }
    match family {
        "fable" => true,
        "sonnet" => major >= 5,
        "haiku" => (major, minor) == (5, 5),
        "opus" => (major, minor) >= (4, 7),
        _ => false,
    }
}

/// The user's own auto-compact window. The environment variable reference
/// (<https://code.claude.com/docs/en/env-vars>, checked 2026-12-03): "Set
/// the auto-compact window, which is how full the context gets before
/// compaction, to a token count of `100000` or more". Model configuration
/// (<https://code.claude.com/docs/en/model-config>, "Set the auto-compact
/// window", checked 2026-12-03): it "takes precedence over the command, the
/// flag, and the `autoCompactWindow` setting", and "Claude Code caps it at
/// the model's context window".
pub const AUTO_COMPACT_WINDOW_ENV: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
/// The first Claude Code that reads [`AUTO_COMPACT_WINDOW_ENV`] as
/// documented today. 2.1.304: "Fixed `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200k`
/// silently setting a 100K window: the variable now accepts `k` and `M`
/// suffixes like `--autocompact`, and warns when a value is out of range or
/// ignored"
/// (<https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md>).
pub const AUTO_COMPACT_WINDOW_FLOOR: &str = "2.1.304";
/// The smallest auto-compact window: a smaller value "reads as <N> tokens,
/// so Claude Code treats it as the 100k minimum"
/// (<https://code.claude.com/docs/en/model-config>, "Values and warnings for
/// `CLAUDE_CODE_AUTO_COMPACT_WINDOW`", checked 2026-12-03).
const AUTO_COMPACT_WINDOW_MIN: u64 = 100_000;
/// The user's own on/off variables that leave no compaction point to claim,
/// from the environment variable reference
/// (<https://code.claude.com/docs/en/env-vars>, checked 2026-12-03):
/// `DISABLE_COMPACT` ("Set to `1` to disable all compaction"),
/// `DISABLE_AUTO_COMPACT` ("Set to `1` to disable automatic compaction") and
/// [`DISABLE_1M_CONTEXT_ENV`] ("Set to `1` to turn off 1M context window
/// support … holds models that run with the 1M window by default to a 200K
/// window"). Each counts only when on ([`env_switch_on`]).
pub const COMPACTION_SWITCH_ENVS: [&str; 3] = ["DISABLE_COMPACT", "DISABLE_AUTO_COMPACT", DISABLE_1M_CONTEXT_ENV];
/// The user's own trigger percentage, which also leaves no point to claim:
/// "Set the percentage (1-100) of the auto-compact window at which
/// auto-compaction triggers … On native 1M models outside cloud sessions, it
/// makes the default window 1M" (<https://code.claude.com/docs/en/env-vars>,
/// checked 2026-12-03). Any value counts.
pub const AUTOCOMPACT_PCT_ENV: &str = "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE";

/// The values that turn an on/off variable off. The reference: on/off
/// variables take `1`, `true`, `yes` or `on` to turn on and `0`, `false`,
/// `no` or `off` to turn off, in any casing
/// (<https://code.claude.com/docs/en/env-vars>, checked 2026-12-04; #1449).
const ENV_SWITCH_OFF: [&str; 4] = ["0", "false", "no", "off"];

/// Whether an on/off variable's value turns it on: set, not empty, and not
/// one of [`ENV_SWITCH_OFF`] (any case). Any other value counts as on, so
/// the app never claims a point Claude Code may have turned off. Pure.
pub(crate) fn env_switch_on(value: Option<&str>) -> bool {
    value.map(str::trim).is_some_and(|v| !v.is_empty() && !ENV_SWITCH_OFF.iter().any(|off| v.eq_ignore_ascii_case(off)))
}

/// The window Claude Code gives `model` while the user's own
/// [`DISABLE_1M_CONTEXT_ENV`] is on (#1449), given the meter's `window` for
/// it: "turn off 1M context window support … holds models that run with the
/// 1M window by default to a 200K window" (<https://code.claude.com/docs/en/env-vars>,
/// checked 2026-12-03), and 2.1.323 for an id Claude Code doesn't recognize,
/// which it would otherwise assume at 1M: "`CLAUDE_CODE_DISABLE_1M_CONTEXT=1`
/// to keep 200K". So [`KEPT_CONTEXT_WITHOUT_1M`] for a built-in id, a `[1m]`
/// id, and any window of 1M or more. A gateway's window between 200K and 1M
/// stands: the stage gives it [`MAX_CONTEXT_TOKENS_ENV`]
/// ([`context_window_env`]), and which of the two Claude Code follows is not
/// documented. Pure (the built-in catalog it reads is static).
pub(crate) fn window_without_1m(model: &str, window: Option<u64>) -> Option<u64> {
    let window = window?;
    if window <= KEPT_CONTEXT_WITHOUT_1M {
        return Some(window);
    }
    let held = is_builtin_claude_model(model) || has_1m_suffix(model) || window >= UNRECOGNIZED_MODEL_CONTEXT;
    Some(if held { KEPT_CONTEXT_WITHOUT_1M } else { window })
}

/// Whether the user's own [`DISABLE_1M_CONTEXT_ENV`] is on, read through
/// `get` ([`stage_env_value`]: as a stage's CLI process will see it).
pub(crate) fn user_1m_context_off(get: impl Fn(&str) -> Option<String>) -> bool {
    env_switch_on(get(DISABLE_1M_CONTEXT_ENV).as_deref())
}

/// The user's own settings in a stage's environment that bear on where
/// Claude Code compacts it (#1422). Settings files (`/autocompact`, the
/// one-time 400K prompt's answer, `autoCompactWindow`, a settings `env`
/// block) are not visible here: that is why Claude Code's own `auto` point
/// is never more than [`Certainty::Likely`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct UserCompaction {
    /// [`AUTO_COMPACT_WINDOW_ENV`], as set.
    pub window: Option<String>,
    /// One of [`COMPACTION_SWITCH_ENVS`] is on, or [`AUTOCOMPACT_PCT_ENV`]
    /// is set: no point to claim.
    pub off: bool,
}

impl UserCompaction {
    /// Read through `get`: [`stage_env_value`] for a stage, the way its CLI
    /// process will see the variables. An empty value counts as unset.
    pub(crate) fn from_env(get: impl Fn(&str) -> Option<String>) -> Self {
        let set = |k: &str| get(k).filter(|v| !v.trim().is_empty());
        let switched = COMPACTION_SWITCH_ENVS.iter().any(|&k| env_switch_on(get(k).as_deref()));
        Self { window: set(AUTO_COMPACT_WINDOW_ENV), off: switched || set(AUTOCOMPACT_PCT_ENV).is_some() }
    }
}

/// The window a [`AUTO_COMPACT_WINDOW_ENV`] value sets on Claude Code
/// `version`: a token count, or one with the `k` or `M` suffix the docs
/// name, raised to [`AUTO_COMPACT_WINDOW_MIN`]. `None` when the app can't be
/// sure how Claude Code reads it: a version below
/// [`AUTO_COMPACT_WINDOW_FLOOR`] or unknown, zero, a fraction, or any other
/// form. Pure.
pub(crate) fn user_compact_window(raw: &str, version: Option<&str>) -> Option<u64> {
    if !version.is_some_and(|v| crate::agent_adapter::version_at_least(v, AUTO_COMPACT_WINDOW_FLOOR)) {
        return None;
    }
    let raw = raw.trim();
    let (digits, scale) = if let Some(d) = raw.strip_suffix('k') {
        (d, 1_000)
    } else if let Some(d) = raw.strip_suffix('M') {
        (d, 1_000_000)
    } else {
        (raw, 1)
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let tokens = digits.parse::<u64>().ok()?.checked_mul(scale)?;
    (tokens > 0).then_some(tokens.max(AUTO_COMPACT_WINDOW_MIN))
}

/// How sure the app is that a stage compacts at [`claude_compaction_point`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Certainty {
    /// The user's own [`AUTO_COMPACT_WINDOW_ENV`], which takes precedence
    /// over every other way to set the window.
    Certain,
    /// Claude Code's own `auto` setting: it is rolling out, and the user's
    /// settings files, which the app can't see, can choose another window.
    Likely,
}

/// Where Claude Code will compact a stage on `model` (the model whose window
/// the stage has), when that is not the window's end (`model_window`, the
/// meter's; unknown: `None`). In order:
/// - the user turned compaction off or 1M context off, or set a trigger
///   percentage ([`UserCompaction::off`]): `None`;
/// - the user's own [`AUTO_COMPACT_WINDOW_ENV`]: that window
///   ([`user_compact_window`]), `Certain`, on any model, since it takes
///   precedence over every other setting; `None` when the app can't read it
///   or it is not short of the window;
/// - a model Claude Code doesn't recognize ([`is_gateway_model`]): `None`.
///   Claude Code "assumes 1M; use `/autocompact` to compact earlier"
///   (2.1.323, [`DISABLE_1M_CONTEXT_ENV`]), and such a session compacts "at
///   the context window Claude Code assumes for the ID"
///   (<https://code.claude.com/docs/en/model-config>, "Default auto-compact
///   thresholds", checked 2026-12-03);
/// - a model without a native 1M window ([`is_native_1m_claude`]), a
///   `[1m]` id of an older model included: `None`;
/// - otherwise, on Claude Code [`CLAUDE_AUTO_COMPACT_400K_FLOOR`] or newer
///   with a window of at least 1M: near [`AUTO_COMPACT_POINT_1M`], `Likely`
///   (the rollout, and settings files the app can't see), Quiet Claude Code
///   or not;
/// - an older or unknown version, or a window below 1M: `None`.
///
/// A stage can still run past the point (the user's `/autocompact` or
/// settings files, a resumed conversation already past it):
/// [`ContextWatch::compaction_point`] then drops it. Pure (the built-in
/// catalog [`is_gateway_model`] reads is static).
pub(crate) fn claude_compaction_point(
    version: Option<&str>,
    model_window: Option<u64>,
    model: &str,
    user: &UserCompaction,
) -> Option<(u64, Certainty)> {
    let window = model_window?;
    if user.off {
        return None;
    }
    if let Some(raw) = user.window.as_deref() {
        return user_compact_window(raw, version).filter(|w| *w < window).map(|w| (w, Certainty::Certain));
    }
    if is_gateway_model(model) || !is_native_1m_claude(model) {
        return None;
    }
    if !crate::agent_adapter::version_at_least(version?, CLAUDE_AUTO_COMPACT_400K_FLOOR) || window < ONE_M_CONTEXT {
        return None;
    }
    Some((AUTO_COMPACT_POINT_1M, Certainty::Likely))
}

// ─── Claude plan windows (`rate_limit_event`) ────────────────────────────
//
// A subscription-authenticated (`claude login`, Pro/Max) CLI streams
// `rate_limit_event` lines whose `rate_limit_info` describes the plan's
// rolling windows. Every field is optional: older CLIs send no
// `unifiedWindows`, top-level `utilization` only appears once a threshold is
// crossed, and `rateLimitType` grows new values — an unknown one is kept
// verbatim, never dropped. `utilization` is a fraction (0.62 = 62%).

/// One plan window as a `rate_limit_event` reported it.
#[derive(serde::Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanWindow {
    /// `five_hour` · `seven_day` · `seven_day_opus` · `seven_day_sonnet` · …
    pub kind: String,
    /// Fraction of the window used, when the CLI said.
    pub utilization: Option<f64>,
    /// When the window resets, epoch seconds.
    pub resets_at: Option<i64>,
    /// `allowed` · `allowed_warning` · `rejected` · …; `None` when the event
    /// only described this window in passing (another window was the subject).
    pub status: Option<String>,
    pub overage_status: Option<String>,
    pub using_overage: bool,
}

/// Epoch seconds from a number that may be seconds or milliseconds.
fn epoch_secs(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_f64()?;
    let secs = if n > 1e12 { n / 1000.0 } else { n };
    Some(secs as i64)
}

/// The plan windows a `rate_limit_event` carries — empty for any other
/// event, and for a rate-limit event without `rate_limit_info` (what an
/// API-key session and the recorded fixtures send). The event's subject
/// window (`rateLimitType`) comes first and carries the status; windows
/// listed only in `unifiedWindows` get the status too when it is `allowed`
/// (nothing is limited), otherwise none.
pub(crate) fn plan_windows_from_stream_event(v: &Value) -> Vec<PlanWindow> {
    if v.get("type").and_then(Value::as_str) != Some("rate_limit_event") {
        return vec![];
    }
    let Some(info) = v.get("rate_limit_info").filter(|i| i.is_object()) else {
        return vec![];
    };
    let s = |k: &str| info.get(k).and_then(Value::as_str).map(str::to_string);
    let status = s("status");
    let overage_status = s("overageStatus");
    let using_overage = info.get("isUsingOverage").and_then(Value::as_bool).unwrap_or(false);
    let unified = info.get("unifiedWindows").and_then(Value::as_object);
    let mut out: Vec<PlanWindow> = Vec::new();
    if let Some(kind) = s("rateLimitType") {
        let listed = unified.and_then(|u| u.get(&kind));
        out.push(PlanWindow {
            utilization: info
                .get("utilization")
                .and_then(Value::as_f64)
                .or_else(|| listed.and_then(|w| w.get("utilization")).and_then(Value::as_f64)),
            resets_at: epoch_secs(info.get("resetsAt"))
                .or_else(|| epoch_secs(listed.and_then(|w| w.get("resetsAt")))),
            status: status.clone(),
            overage_status: overage_status.clone(),
            using_overage,
            kind,
        });
    }
    for (kind, w) in unified.into_iter().flatten() {
        if out.iter().any(|p| p.kind == *kind) || !w.is_object() {
            continue;
        }
        out.push(PlanWindow {
            kind: kind.clone(),
            utilization: w.get("utilization").and_then(Value::as_f64),
            resets_at: epoch_secs(w.get("resetsAt")),
            status: status.clone().filter(|st| st == "allowed"),
            overage_status: overage_status.clone(),
            using_overage,
        });
    }
    out
}

/// How a Claude CLI session is authenticated, from its `system/init` event.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CliAuth {
    /// `claude login` with a Claude plan (`apiKeySource: "none"`).
    Subscription,
    /// An API key (`ANTHROPIC_API_KEY`, a helper, a proxy token…).
    ApiKey,
}

/// The session's auth from a `system/init` event; `None` for other events
/// and for an init that doesn't say (older CLIs).
pub(crate) fn cli_auth_from_init(v: &Value) -> Option<CliAuth> {
    if v.get("type").and_then(Value::as_str) != Some("system")
        || v.get("subtype").and_then(Value::as_str) != Some("init")
    {
        return None;
    }
    match v.get("apiKeySource").and_then(Value::as_str)? {
        "none" => Some(CliAuth::Subscription),
        _ => Some(CliAuth::ApiKey),
    }
}

/// The model a Claude session runs on, from its `system/init` event's
/// `model`; `None` for any other event or an init without one.
pub(crate) fn init_model(v: &Value) -> Option<&str> {
    if v.get("type").and_then(Value::as_str) != Some("system")
        || v.get("subtype").and_then(Value::as_str) != Some("init")
    {
        return None;
    }
    v.get("model").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty())
}

/// Claude Code's own aliases cover any id of their family: `sonnet` (or
/// `sonnet[1m]`, already stripped) runs as some `claude-sonnet-*`;
/// `opusplan` as Opus or Sonnet; `default`/`best` as whatever the account
/// resolves them to.
fn alias_covers(alias: &str, id: &str) -> bool {
    match alias {
        "default" | "best" => true,
        "opusplan" => id.starts_with("claude-opus") || id.starts_with("claude-sonnet"),
        "sonnet" | "opus" | "haiku" | "fable" | "mythos" => id.starts_with(&format!("claude-{alias}")),
        _ => false,
    }
}

/// True when a stage that asked for `requested` and ran on `ran` ran on the
/// model it asked for: equal after `token_engine::normalize_model_id`
/// (gateway prefixes, Bedrock/Vertex suffixes, dated snapshots, dotted
/// gateway versions, `[1m]`), or one is a Claude Code alias covering the
/// other (`sonnet` vs `claude-sonnet-5-5`). Pure.
pub fn same_model(requested: &str, ran: &str) -> bool {
    let norm = |m: &str| crate::token_engine::normalize_model_id(&m.trim().to_ascii_lowercase());
    let (a, b) = (norm(requested), norm(ran));
    a == b || alias_covers(&a, &b) || alias_covers(&b, &a)
}

/// True when `id`, normalised, names a Claude family: a `claude-*` id or a
/// Claude Code alias (`sonnet`, `opusplan`, `default`…).
fn has_claude_family(id: &str) -> bool {
    let m = crate::token_engine::normalize_model_id(&id.trim().to_ascii_lowercase());
    m.starts_with("claude-")
        || matches!(m.as_str(), "default" | "best" | "opusplan" | "sonnet" | "opus" | "haiku" | "fable" | "mythos")
}

/// The model a Claude stage ran on when it isn't the one it asked for: the
/// `system/init` event's `model` that [`same_model`] says differs. A missing
/// or empty `model` changes nothing. Nor does a provider-native id with no
/// Claude family (a Bedrock application-inference-profile ARN, a Foundry
/// deployment name) for a stage that asked for a Claude model: it is most
/// likely the requested model under another name, so the stage keeps its
/// requested model (no note, cost priced as asked). Pure.
pub fn substituted_model(requested: &str, init: &Value) -> Option<String> {
    init_model(init)
        .filter(|ran| !same_model(requested, ran))
        .filter(|ran| has_claude_family(ran) || !has_claude_family(requested))
        .map(str::to_string)
}

/// A model's short display name for the journal: the catalog's name
/// without "Claude " ("Sonnet 5.5"), else the id as given.
fn model_display(model: &str, router: Option<&crate::provider_router::ProviderRouter>) -> String {
    router
        .and_then(|r| r.find_model(model))
        .map(|(_, m)| m.display_name.trim_start_matches("Claude ").to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| model.to_string())
}

/// The journal line when a Claude stage runs on another model than it
/// asked for: "ran on Sonnet 5.5, not Opus 5.5 — Claude Code's model
/// settings picked another model". Since 2.1.323 `claude -p` "now warns on
/// stderr" when settings block the requested model in text output only;
/// a stream-json stage says nothing, so this is the only notice.
pub fn ran_on_notice(requested: &str, ran: &str, router: Option<&crate::provider_router::ProviderRouter>) -> String {
    format!(
        "ran on {}, not {} — Claude Code's model settings picked another model",
        model_display(ran, router),
        model_display(requested, router)
    )
}

/// Hand a Claude stream event's plan windows and sign-in end to
/// `PersistingSink`, which keeps them for Readiness, Usage and the notes.
/// `auth` is the session's, from its `system/init`. An API-key session's
/// rate limits are not plan windows and it reports no sign-in end, so its
/// init clears the stored end instead: no later stage would replace it.
pub(crate) fn forward_plan_and_login(
    auth: &mut Option<CliAuth>,
    value: &Value,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
) {
    if let Some(a) = cli_auth_from_init(value) {
        *auth = Some(a);
        if a == CliAuth::ApiKey {
            emitter.login_cleared();
        }
    }
    if *auth == Some(CliAuth::ApiKey) {
        return;
    }
    let windows = plan_windows_from_stream_event(value);
    if !windows.is_empty() {
        emitter.plan_windows(&windows);
    }
    if let Some(expires_at) = credential_expiry_from_result(value) {
        emitter.login_expiry(expires_at);
    }
}

// ─── Claude plan limit (a stage stopped at the plan's wall) ───────────────
//
// When a subscription session hits a plan window, Claude Code streams a
// `rate_limit_event` whose `rate_limit_info.status` is `rejected` (with the
// window's `resetsAt`), then a synthetic assistant message (`model:
// "<synthetic>"`, `error: "rate_limit"`, text like "You've hit your 5-hour
// limit · resets 7:40pm") and ends the turn. A `rejected` event with
// `isUsingOverage: true` is not a stop: extra usage covers the request.

/// The marker in the error of a stage that a Claude plan limit stopped.
/// The drive parks such a stage until the window resets ([`is_plan_limit`]).
pub const PLAN_LIMIT_MARKER: &str = "(plan_limit)";

/// True when a stage error is a Claude plan limit (see [`apply_plan_limit`]):
/// never escalated (a stronger model meets the same wall), and resumable.
pub fn is_plan_limit(error: &str) -> bool {
    error.contains(PLAN_LIMIT_MARKER)
}

/// The plan window that stopped a stage, and when it resets (epoch seconds).
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanLimit {
    pub window: String,
    pub resets_at: i64,
}

/// Watches one Claude stage's stream for a plan limit, and for an expired
/// sign-in (#1501). Fed only for a session that is not API-key
/// authenticated, so API-key users see no change.
#[derive(Default, Debug)]
pub(crate) struct PlanLimitWatch {
    rejected: Option<PlanLimit>,
    /// The CLI wrote its own limit notice (`error: "rate_limit"`).
    limit_notice: bool,
    /// The last rate-limit event seen was that rejection: nothing allowed a
    /// request after it, so it is what ended the turn.
    rejection_last: bool,
    /// At least one message was fed: the session is not API-key
    /// authenticated (its `system/init` comes first).
    fed: bool,
    /// The CLI wrote its own sign-in failure (`error: "authentication_failed"`).
    auth_failed: bool,
    /// The stage's own `result` came, and no turn began after it.
    result_seen: bool,
    /// Rate-limit events that came after that `result` (#2007): a limit
    /// reported after the answer didn't stop the turn. They count only once
    /// another turn begins (background work the CLI picks up).
    after_result: Vec<Value>,
}

impl PlanLimitWatch {
    /// Feed one stream message. Only the stage's own top-level messages
    /// count: a sub-agent's (`parent_tool_use_id` set) is not the stage's
    /// stop.
    pub(crate) fn observe(&mut self, v: &Value) {
        if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return;
        }
        self.fed = true;
        match v.get("type").and_then(Value::as_str) {
            Some("result") => {
                self.result_seen = true;
                self.after_result.clear();
                return;
            }
            Some("rate_limit_event") if self.result_seen => {
                self.after_result.push(v.clone());
                return;
            }
            Some("assistant") | Some("user") if self.result_seen => {
                self.result_seen = false;
                for late in std::mem::take(&mut self.after_result) {
                    self.observe(&late);
                }
            }
            _ => {}
        }
        let windows = plan_windows_from_stream_event(v);
        if !windows.is_empty() {
            // A rate-limit event: the rejection is the last one only if this
            // event rejects too (other windows it lists may be allowed).
            self.rejection_last = false;
        }
        for w in windows {
            match w.status.as_deref() {
                Some("rejected") if !w.using_overage => {
                    if let Some(resets_at) = w.resets_at {
                        self.rejected = Some(PlanLimit { window: w.kind, resets_at });
                        self.rejection_last = true;
                    }
                }
                // The same window allowed again: the wall is gone.
                Some("allowed") | Some("allowed_warning")
                    if self.rejected.as_ref().is_some_and(|r| r.window == w.kind) =>
                {
                    self.rejected = None;
                }
                _ => {}
            }
        }
        if v.get("type").and_then(Value::as_str) == Some("assistant") {
            let err = v
                .get("error")
                .or_else(|| v.get("message").and_then(|m| m.get("error")))
                .and_then(Value::as_str);
            if err == Some("rate_limit") {
                self.limit_notice = true;
            }
            if err == Some(AUTH_FAILED_ERROR) {
                self.auth_failed = true;
            }
        }
    }

    pub(crate) fn limit(&self) -> Option<&PlanLimit> {
        self.rejected.as_ref()
    }
}

/// The full name of a plan window, for the halt copy.
pub fn plan_window_name(kind: &str) -> String {
    match kind {
        "five_hour" => "5-hour window".into(),
        "seven_day" => "weekly window".into(),
        k if k.starts_with("seven_day_") => {
            let model = k["seven_day_".len()..].replace('_', " ");
            let mut c = model.chars();
            let cap = c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default();
            format!("weekly {cap} window")
        }
        k => format!("{} window", k.replace('_', " ")),
    }
}

/// Mark `outcome` as stopped by a Claude plan limit when the stream showed a
/// `rejected` window and the stage didn't finish: Failed, with the plan copy
/// and [`PLAN_LIMIT_MARKER`], its spend and session kept for Resume, and
/// `cli.plan_limit` set so the drive parks it. A result that only *looks*
/// finished (the CLI's own limit notice as the reply) is a stop too. A
/// budget stop, a deferred tool, an unsaved session and a compaction thrash
/// keep their own cause.
pub(crate) fn apply_plan_limit(mut outcome: StageOutcome, watch: &PlanLimitWatch) -> StageOutcome {
    let Some(limit) = watch.limit().cloned() else {
        return outcome;
    };
    let own_cause = outcome.error.as_deref().is_some_and(|e| {
        is_budget_stop(e)
            || is_tool_deferred(e)
            || is_deferred_tool_unavailable(e)
            || is_session_not_saved(e)
            || is_compaction_thrash(e)
            || is_account_switch_refused(e)
            || is_skill_prompt_failed(e)
    });
    if own_cause {
        return outcome;
    }
    let stopped = match outcome.status {
        // A failure is the plan's only with the CLI's own limit notice, or
        // when the rejection was the last rate-limit event before the result
        // (a failure after a later allowed request has another cause).
        StageStatus::Failed => watch.limit_notice || watch.rejection_last,
        // The reply is the CLI's own limit notice, not the agent's work.
        StageStatus::Done | StageStatus::AwaitingCheckpoint => watch.limit_notice,
        _ => false,
    };
    if !stopped {
        return outcome;
    }
    let detail = outcome
        .error
        .take()
        .filter(|e| !e.trim().is_empty())
        .or_else(|| Some(outcome.artifact.text.trim().to_string()).filter(|t| !t.is_empty()));
    let mut error = format!(
        "Paused by your Claude plan — the {} is used up until it resets.\n{PLAN_LIMIT_MARKER}",
        plan_window_name(&limit.window)
    );
    if let Some(d) = detail {
        error.push('\n');
        error.push_str(&d);
    }
    outcome.status = StageStatus::Failed;
    outcome.error = Some(error);
    outcome.verdict = None;
    outcome.blocked = None;
    outcome.artifact = StageArtifact {
        kind: ArtifactKind::Note,
        text: String::new(),
        payload: None,
        refs_worktree: false,
    };
    outcome.cli.plan_limit = Some(limit);
    outcome
}

// ─── A gateway that refuses the token on 2.1.353+ (#1819) ─────────────────
//
// Since 2.1.353 Claude Code no longer sends `ANTHROPIC_AUTH_TOKEN` as
// `x-api-key` to a custom `ANTHROPIC_BASE_URL`. A gateway that reads that
// header answers 401; Claude Code retries (`system/api_retry` with
// `error_status: 401`), then the stage fails. A stronger model sends the same
// headers, so the stage halts on the cause instead of escalating
// (`agent_adapter::GATEWAY_KEY_LINE`, also on the Readiness card).

/// The marker line in the error of such a stage ([`is_gateway_key_refused`]).
pub const GATEWAY_KEY_REFUSED: &str = "(halt: gateway_key_refused)";

/// The first line of such a halt: what the journal, the run bar and Mission
/// Control show. Never the token itself.
pub const GATEWAY_KEY_REFUSED_LINE: &str = "Your gateway answered 401: Claude Code 2.1.353+ no longer sends \
     ANTHROPIC_AUTH_TOKEN as x-api-key. Set ANTHROPIC_API_KEY to the same token, or add an apiKeyHelper, \
     then run the stage again.";

/// True when a stage error is a gateway refusing the token on 2.1.353+:
/// never escalated (a stronger model sends the same headers), never
/// transient.
pub fn is_gateway_key_refused(error: &str) -> bool {
    error.lines().any(|l| l == GATEWAY_KEY_REFUSED)
}

/// Watches one Claude stage's stream for retries the API refused with 401,
/// and for the version that runs it.
#[derive(Default, Debug)]
pub(crate) struct GatewayAuthWatch {
    /// The last retry was a 401 and no reply came through since.
    unauthorized: bool,
    /// From `system/init`, read as `claude --version` is; `None` when it
    /// doesn't parse, so the probed one counts.
    version: Option<String>,
}

impl GatewayAuthWatch {
    /// Feed one stream message. A sub-agent's (`parent_tool_use_id` set)
    /// doesn't count.
    pub(crate) fn observe(&mut self, v: &Value) {
        if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return;
        }
        match v.get("type").and_then(Value::as_str) {
            Some("system") if is_init_event(v) => {
                self.version = v
                    .get("claude_code_version")
                    .and_then(Value::as_str)
                    .and_then(crate::agent_adapter::parse_claude_version);
            }
            // The latest retry's status is the one that counts.
            Some("system") if crate::orchestrator::live::api_retry_cause(v).is_some() => {
                self.unauthorized = v.get("error_status").and_then(Value::as_u64) == Some(401);
            }
            // A reply from the model: a request got through.
            Some("assistant") => {
                let message = v.get("message");
                let synthetic = message.and_then(|m| m.get("model")).and_then(Value::as_str) == Some("<synthetic>");
                let errored = v.get("error").is_some_and(|e| !e.is_null());
                if !synthetic && !errored {
                    self.unauthorized = false;
                }
            }
            _ => {}
        }
    }

    pub(crate) fn unauthorized(&self) -> bool {
        self.unauthorized
    }
}

/// Whether the env a stage runs with points Claude Code at a custom base URL
/// (`ANTHROPIC_BASE_URL` set, not blank). Blocking (it may resolve the login
/// shell's env).
pub(crate) fn stage_has_custom_base_url() -> bool {
    stage_env_value("ANTHROPIC_BASE_URL").is_some_and(|v| !v.trim().is_empty())
}

/// Mark `outcome` as refused by the gateway: a failed Claude stage on a
/// custom base URL (`custom_base_url`) whose last retry was a 401 with no
/// reply after it, on Claude Code [`crate::agent_adapter::GATEWAY_X_API_KEY_CHANGE`]
/// or later (the stream's version, else `probed`; an unknown one isn't
/// named). The session and spend are kept. A budget or turn stop and every
/// other named halt keep their own cause. Pure.
pub(crate) fn apply_gateway_key_refused(
    mut outcome: StageOutcome,
    watch: &GatewayAuthWatch,
    probed: Option<&str>,
    custom_base_url: bool,
) -> StageOutcome {
    if !custom_base_url || outcome.status != StageStatus::Failed || !watch.unauthorized() {
        return outcome;
    }
    let version = watch.version.as_deref().or(probed);
    if !version.is_some_and(|v| crate::agent_adapter::version_at_least(v, crate::agent_adapter::GATEWAY_X_API_KEY_CHANGE)) {
        return outcome;
    }
    let error = outcome.error.as_deref().unwrap_or_default();
    let own_cause = is_plan_limit(error)
        || is_budget_stop(error)
        || error.contains("error_max_turns")
        || is_tool_deferred(error)
        || is_deferred_tool_unavailable(error)
        || is_session_not_saved(error)
        || is_compaction_thrash(error)
        || is_settings_refused(error)
        || is_sign_in_expired(error)
        || is_account_switch_refused(error)
        || is_skill_prompt_failed(error)
        || is_gateway_key_refused(error);
    if own_cause {
        return outcome;
    }
    let mut text = format!("{GATEWAY_KEY_REFUSED_LINE}\n{GATEWAY_KEY_REFUSED}");
    if !error.trim().is_empty() {
        text.push('\n');
        text.push_str(error);
    }
    outcome.error = Some(text);
    outcome.verdict = None;
    outcome.blocked = None;
    outcome
}

// ─── A rule of the model an alias moved to (#1855) ───────────────────────
//
// The `opus` alias now resolves to Claude Opus 5.6, which the API refuses
// with a 400 unless the organization keeps 30-day data retention (or is
// cleared for zero data retention with it). The `sonnet` alias resolves to
// Sonnet 5.6, which refuses thinking set to `disabled` or `between_tools`
// (from `CLAUDE_CODE_EXTRA_BODY`). A stage that ran yesterday fails today with
// no change of its own, and a retry or a stronger model meets the same rule:
// the stage halts on the rule, with its two fixes. Matched on the error's
// meaning (a 400 that names the rule), on a stage whose model is that one.

/// The marker line of a stage Opus 5.6's retention rule refused
/// ([`is_opus_retention_refused`]).
pub const OPUS_RETENTION_REFUSED: &str = "(halt: opus_retention_required)";

/// The first line of such a halt: what the journal, the run bar and Mission
/// Control show.
pub const OPUS_RETENTION_REFUSED_LINE: &str = "Claude Opus 5.6 requires 30-day data retention, and the API refused \
     this stage with a 400: set ANTHROPIC_DEFAULT_OPUS_MODEL to claude-opus-5-5, or pin the stage to claude-opus-5-5, \
     then run it again.";

/// The marker line of a stage Sonnet 5.6's thinking rule refused
/// ([`is_sonnet_thinking_refused`]).
pub const SONNET_THINKING_REFUSED: &str = "(halt: sonnet_thinking_refused)";

/// The first line of such a halt.
pub const SONNET_THINKING_REFUSED_LINE: &str = "Sonnet 5.6 refuses thinking set to disabled or between_tools, and the \
     API refused this stage with a 400: remove the thinking override from CLAUDE_CODE_EXTRA_BODY, or pin the stage \
     to claude-sonnet-5-5, then run it again.";

/// True when a stage error is Opus 5.6's retention rule: never escalated,
/// never transient.
pub fn is_opus_retention_refused(error: &str) -> bool {
    error.lines().any(|l| l == OPUS_RETENTION_REFUSED)
}

/// True when a stage error is Sonnet 5.6's thinking rule: never escalated,
/// never transient.
pub fn is_sonnet_thinking_refused(error: &str) -> bool {
    error.lines().any(|l| l == SONNET_THINKING_REFUSED)
}

/// Either rule ([`is_opus_retention_refused`], [`is_sonnet_thinking_refused`]).
pub fn is_model_rule_refused(error: &str) -> bool {
    is_opus_retention_refused(error) || is_sonnet_thinking_refused(error)
}

/// A model id or alias, lowercased, without a context suffix (`[1m]`).
fn bare_model(model: &str) -> String {
    let m = model.trim().to_ascii_lowercase();
    match m.find('[') {
        Some(i) => m[..i].trim_end().to_string(),
        None => m,
    }
}

/// Whether a stage on `model` runs on Claude Opus 5.6: its id (a dated or a
/// Bedrock/Vertex form too), or an alias that resolves to it (`opus`,
/// `opusplan`, `default`, `best`). Pure.
pub(crate) fn runs_opus_5_6(model: &str) -> bool {
    let m = bare_model(model);
    m.contains("claude-opus-5-6") || matches!(m.as_str(), "opus" | "opusplan" | "default" | "best")
}

/// Whether a stage on `model` runs on Sonnet 5.6: its id, or `sonnet`. Pure.
pub(crate) fn runs_sonnet_5_6(model: &str) -> bool {
    let m = bare_model(model);
    m.contains("claude-sonnet-5-6") || m == "sonnet"
}

/// Whether `text` is an API 400 (or an `invalid_request_error`). Pure.
fn bad_request_text(text: &str) -> bool {
    static BAD_REQUEST: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b400\b|\binvalid_request_error\b").expect("bad request pattern")
    });
    BAD_REQUEST.is_match(text)
}

/// Whether `text` is the API refusing a request for its data retention: a
/// line that is a 400 and names data retention (or zero data retention,
/// ZDR). Words spread over several lines don't count (#2093). Pure.
pub(crate) fn retention_refused_text(text: &str) -> bool {
    static RETENTION: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\bdata[- ]retention\b|\bZDR\b").expect("retention pattern")
    });
    text.lines().any(|l| bad_request_text(l) && RETENTION.is_match(l))
}

/// Whether `text` is the API refusing a request's thinking setting: a line
/// that is a 400 and names thinking and `disabled` or `between_tools`. Pure.
pub(crate) fn thinking_refused_text(text: &str) -> bool {
    static THINKING: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\bthinking\b").expect("thinking pattern"));
    static SETTING: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\bdisabled\b|\bbetween_tools\b").expect("thinking setting pattern")
    });
    text.lines().any(|l| bad_request_text(l) && THINKING.is_match(l) && SETTING.is_match(l))
}

/// Mark `outcome` as refused by the rule of the model its alias moved to: a
/// failed Claude stage on Opus 5.6 ([`runs_opus_5_6`]) whose error or
/// `evidence` (stderr) holds [`retention_refused_text`], or on Sonnet 5.6
/// ([`runs_sonnet_5_6`]) with [`thinking_refused_text`]. The model is the
/// one the session ran on (`ran_model`, from `system/init`), else the one the
/// stage asked for (`requested`). The session and spend are kept. A budget
/// or turn stop and every other named halt keep their own cause. Pure.
pub(crate) fn apply_model_rule_refused(
    outcome: StageOutcome,
    requested: &str,
    ran_model: Option<&str>,
    evidence: &str,
) -> StageOutcome {
    model_rule_refused(outcome, requested, ran_model, evidence, true)
}

/// [`apply_model_rule_refused`] for a stage with no `result` line, judged on
/// `stderr` alone: its error may be the last lines of the stage's own
/// stream, the agent's words, not the API's (#2093). Pure.
pub(crate) fn apply_model_rule_refused_by_stderr(
    outcome: StageOutcome,
    requested: &str,
    ran_model: Option<&str>,
    stderr: &str,
) -> StageOutcome {
    model_rule_refused(outcome, requested, ran_model, stderr, false)
}

fn model_rule_refused(
    mut outcome: StageOutcome,
    requested: &str,
    ran_model: Option<&str>,
    evidence: &str,
    judge_error: bool,
) -> StageOutcome {
    if outcome.status != StageStatus::Failed || outcome.cli.plan_limit.is_some() {
        return outcome;
    }
    let error = outcome.error.as_deref().unwrap_or_default();
    let own_cause = is_plan_limit(error)
        || is_budget_stop(error)
        || error.contains("error_max_turns")
        || is_tool_deferred(error)
        || is_deferred_tool_unavailable(error)
        || is_session_not_saved(error)
        || is_compaction_thrash(error)
        || is_settings_refused(error)
        || is_sign_in_expired(error)
        || is_account_switch_refused(error)
        || is_skill_prompt_failed(error)
        || is_gateway_key_refused(error)
        || is_output_lost(error)
        || is_inner_sandbox_off(error)
        // The stage stopped before Claude Code started: no request was sent.
        || crate::orchestrator::launch::is_repo_hooks_on(error)
        || is_model_rule_refused(error);
    if own_cause {
        return outcome;
    }
    let model = ran_model.filter(|m| !m.trim().is_empty()).unwrap_or(requested);
    let said = |f: fn(&str) -> bool| (judge_error && f(error)) || f(evidence);
    let (line, marker) = if runs_opus_5_6(model) && said(retention_refused_text) {
        (OPUS_RETENTION_REFUSED_LINE, OPUS_RETENTION_REFUSED)
    } else if runs_sonnet_5_6(model) && said(thinking_refused_text) {
        (SONNET_THINKING_REFUSED_LINE, SONNET_THINKING_REFUSED)
    } else {
        return outcome;
    };
    let mut text = format!("{line}\n{marker}");
    if !error.trim().is_empty() {
        text.push('\n');
        text.push_str(error);
    }
    outcome.error = Some(text);
    outcome.verdict = None;
    outcome.blocked = None;
    outcome
}

// ─── An expired Claude sign-in (a stage stopped mid-run, #1501) ───────────
//
// Since 2.1.340 Claude Code "usually" stops when a Team or Enterprise login
// expires, instead of carrying on on a saved Console sign-in. The stage ends
// on an error no model can fix: the director signs in again
// (`claude auth login`), then resumes the same session.

/// The `error` of the synthetic assistant message Claude Code writes when the
/// API refuses its credentials (also a documented `StopFailure` matcher value).
pub const AUTH_FAILED_ERROR: &str = "authentication_failed";

/// The marker line in the error of a stage an expired Claude sign-in stopped
/// ([`is_sign_in_expired`]).
pub const SIGN_IN_EXPIRED: &str = "(halt: sign_in_expired)";

/// The first line of such a halt: what the journal, the run bar, Mission
/// Control and the menu bar show.
pub const SIGN_IN_EXPIRED_LINE: &str = "Claude sign-in expired: run `claude auth login`, then resume.";

/// True when a stage error is an expired Claude sign-in: never escalated (a
/// stronger model meets the same sign-in), never transient, and resumable
/// once signed in again.
pub fn is_sign_in_expired(error: &str) -> bool {
    error.lines().any(|l| l == SIGN_IN_EXPIRED)
}

/// Whether `text` holds Claude Code's own words for an expired or refused
/// sign-in. The exact 2.1.340 wording isn't recorded yet, so this keys on the
/// phrases its auth errors use ("OAuth token has expired", "Please run
/// /login") and on a login or sign-in that "expired". Pure.
pub(crate) fn sign_in_expired_text(text: &str) -> bool {
    static SIGN_IN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)\boauth token (?:has )?expired\b|\b(?:log-?in|sign[- ]?in) (?:has )?expired\b|\bplease run /login\b",
        )
        .expect("sign-in pattern")
    });
    SIGN_IN.is_match(text)
}

/// Mark `outcome` as stopped by an expired Claude sign-in: a stage of a
/// signed-in (not API-key) session that didn't finish, with the CLI's own
/// `authentication_failed` notice or its words for an expired sign-in in the
/// error. A reply that only *looks* finished (the notice as the result) is a
/// stop too. The spend and session are kept for Resume. A plan limit, a
/// budget or turn stop and every other named halt keep their own cause.
pub(crate) fn apply_sign_in_expired(mut outcome: StageOutcome, watch: &PlanLimitWatch) -> StageOutcome {
    if !watch.fed || outcome.cli.plan_limit.is_some() {
        return outcome;
    }
    let own_cause = outcome.error.as_deref().is_some_and(|e| {
        is_plan_limit(e)
            || is_budget_stop(e)
            || e.contains("error_max_turns")
            || is_tool_deferred(e)
            || is_deferred_tool_unavailable(e)
            || is_session_not_saved(e)
            || is_compaction_thrash(e)
            || is_settings_refused(e)
            || is_sign_in_expired(e)
            || is_account_switch_refused(e)
            || is_skill_prompt_failed(e)
    });
    if own_cause {
        return outcome;
    }
    let stopped = match outcome.status {
        StageStatus::Failed => {
            watch.auth_failed || outcome.error.as_deref().is_some_and(sign_in_expired_text)
        }
        // The reply is the CLI's own sign-in notice, not the agent's work.
        StageStatus::Done | StageStatus::AwaitingCheckpoint => {
            watch.auth_failed && sign_in_expired_text(&outcome.artifact.text)
        }
        _ => false,
    };
    if !stopped {
        return outcome;
    }
    let detail = outcome
        .error
        .take()
        .filter(|e| !e.trim().is_empty())
        .or_else(|| Some(outcome.artifact.text.trim().to_string()).filter(|t| !t.is_empty()));
    let mut error = format!("{SIGN_IN_EXPIRED_LINE}\n{SIGN_IN_EXPIRED}");
    if let Some(d) = detail {
        error.push('\n');
        error.push_str(&d);
    }
    outcome.status = StageStatus::Failed;
    outcome.error = Some(error);
    outcome.verdict = None;
    outcome.blocked = None;
    outcome.artifact = StageArtifact {
        kind: ArtifactKind::Note,
        text: String::new(),
        payload: None,
        refs_worktree: false,
    };
    outcome
}

// ─── A resume refused because the session began on another account (#1530) ─
//
// Since 2.1.341 `claude -p` stops before continuing a session that began on
// another Claude account or API key, unless `--allow-account-switch` is
// passed. A retry or a stronger model meets the same refusal, and passing the
// flag on its own would bill the session's remaining turns to another account
// without the director knowing: the stage parks, and the director chooses.

/// The marker line in the error of such a stage ([`is_account_switch_refused`]).
pub const ACCOUNT_SWITCH_REFUSED: &str = "(halt: account_switch_refused)";

/// The first line of such a halt: what the journal, the run bar and Mission
/// Control show.
pub const ACCOUNT_SWITCH_REFUSED_LINE: &str =
    "This session began on another Claude account or API key, so Claude Code didn't continue it on this one.";

/// The flag that lets `claude -p --resume` continue another account's or API
/// key's session (Claude Code 2.1.341).
pub const ALLOW_ACCOUNT_SWITCH_FLAG: &str = "--allow-account-switch";

/// The journal line of the park: nothing ran on this account yet, and
/// nothing will until the director chooses.
pub const ACCOUNT_SWITCH_PARK_NOTICE: &str = "Parked: this session began on another Claude account or API key. \
     Nothing ran on this one. Continue it on this account, or start the stage fresh.";

/// The journal line of a stage the director continued on this account.
pub const ACCOUNT_SWITCH_CONTINUED_NOTICE: &str = "Continued on the Claude account or API key in use now: from here \
     the session's turns are billed to it. Claude Code had stopped because the session began on another one.";

/// True when a stage error is a resume refused because its session began on
/// another account: never escalated, never transient, never retried on its
/// own. The director continues it on this account or starts it fresh.
pub fn is_account_switch_refused(error: &str) -> bool {
    error.lines().any(|l| l == ACCOUNT_SWITCH_REFUSED)
}

/// Whether `text` holds Claude Code's refusal to continue another account's
/// session. The exact 2.1.341 wording isn't recorded yet, so this keys on the
/// two switches the changelog says let it continue (`--allow-account-switch`,
/// `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`), which a refusal that says how to go
/// on names, and on a session that belongs to, or was started with, another
/// account or API key, or "this session was started with an API key", where
/// the key ends the clause (#1918). Pure.
pub(crate) fn account_switch_refused_text(text: &str) -> bool {
    static REFUSAL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"--allow-account-switch\b|\bCLAUDE_CODE_DISABLE_ACCOUNT_DIALOG\b",
            r"|(?i:\b(?:another|a different) (?:claude )?(?:account|api key)(?:(?:'s)? or (?:an? )?(?:account|api key))?'s session\b)",
            r"|(?i:\bsession (?:that |which )?(?:was )?(?:started|created|began|belongs) (?:on|with|by|under|to) (?:another|a different) (?:claude )?(?:account|api key)\b)",
            r"|(?i:\bthis session (?:was (?:started|created)|began) (?:on|with|under) an api key(?:\s*[.,;:!)]|[ \t]*(?m:$)))",
        ))
        .expect("account switch pattern")
    });
    REFUSAL.is_match(text)
}

/// Mark `outcome` as a refused account switch: a failed Claude `--resume`
/// (`resuming`) whose error or `evidence` (the raw result line and stderr,
/// where an `errors` entry the error text leaves out still shows) holds
/// [`account_switch_refused_text`]. A run that carried
/// [`ALLOW_ACCOUNT_SWITCH_FLAG`] (`switch_allowed`) can't meet the refusal: a
/// failure of it that names the flag has another cause (an older CLI prints
/// `unknown option '--allow-account-switch'`), and offering to continue again
/// would only repeat it. The refusal stops before the first turn,
/// so a resume that ran turns (`ran_turns`) and then failed keeps its own
/// error, whatever its work, `errors` or stderr say about the flag. The
/// session is kept so the director can continue it. A budget or turn stop
/// and every other named halt keep their own cause. Applied before
/// [`apply_plan_limit`] and [`apply_sign_in_expired`], whose words a refusal
/// may share.
pub(crate) fn apply_account_switch_refused(
    mut outcome: StageOutcome,
    resuming: bool,
    switch_allowed: bool,
    ran_turns: bool,
    evidence: &str,
) -> StageOutcome {
    if !resuming || switch_allowed || ran_turns || outcome.status != StageStatus::Failed {
        return outcome;
    }
    let error = outcome.error.as_deref().unwrap_or_default();
    let own_cause = is_budget_stop(error)
        || error.contains("error_max_turns")
        || is_tool_deferred(error)
        || is_deferred_tool_unavailable(error)
        || is_session_not_saved(error)
        || is_compaction_thrash(error)
        || is_settings_refused(error)
        || is_account_switch_refused(error)
        || is_skill_prompt_failed(error);
    if own_cause || !(account_switch_refused_text(error) || account_switch_refused_text(evidence)) {
        return outcome;
    }
    let mut text = format!("{ACCOUNT_SWITCH_REFUSED_LINE}\n{ACCOUNT_SWITCH_REFUSED}");
    if !error.trim().is_empty() {
        text.push('\n');
        text.push_str(error);
    }
    outcome.error = Some(text);
    outcome.verdict = None;
    outcome.blocked = None;
    outcome
}

/// Whether a Claude `result` line reports turns the session ran
/// (`num_turns` > 0). A missing or unreadable count reads as none. Pure.
pub(crate) fn result_ran_turns(line: &str) -> bool {
    serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("num_turns")?.as_u64())
        .is_some_and(|n| n > 0)
}

/// The argv a stage's process gets for continuing another account's
/// session: [`ALLOW_ACCOUNT_SWITCH_FLAG`], only on a Claude `--resume` the
/// director chose to continue on this account. Never the env switch, which
/// would reach every later resume too.
pub fn account_switch_args(dialect: CliDialect, resuming: bool, allow: bool) -> Vec<String> {
    if dialect == CliDialect::Claude && resuming && allow {
        vec![ALLOW_ACCOUNT_SWITCH_FLAG.to_string()]
    } else {
        Vec::new()
    }
}

/// When the stored claude.ai sign-in ends, epoch seconds, from the `result`
/// event's `credential_expires_at` (Claude Code 2.1.318+). `None` for other
/// events, for older CLIs that don't send it and for a value it can't read.
/// The changelog doesn't give the format, so RFC 3339 text and epoch
/// seconds or milliseconds are all accepted.
pub(crate) fn credential_expiry_from_result(v: &Value) -> Option<i64> {
    if !is_result_event(v) {
        return None;
    }
    expiry_secs(v.get("credential_expires_at")?)
}

/// A sign-in end as epoch seconds: RFC 3339 text, or epoch seconds or
/// milliseconds. `None` for anything else (null, `0`, unreadable text).
pub(crate) fn expiry_secs(raw: &Value) -> Option<i64> {
    match raw.as_str() {
        Some(s) => chrono::DateTime::parse_from_rfc3339(s.trim()).ok().map(|d| d.timestamp()),
        None => epoch_secs(Some(raw)).filter(|s| *s > 0),
    }
}

/// Merge PATH-like dir lists into one, de-duplicating while preserving
/// first-seen order and dropping empty segments.
pub fn merge_path_dirs(parts: &[&str]) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for part in parts {
        for dir in part.split(':') {
            if dir.is_empty() {
                continue;
            }
            if seen.insert(dir.to_string()) {
                out.push(dir.to_string());
            }
        }
    }
    out.join(":")
}

/// Find an executable named `name` in the first dir of `path_env` (colon-list)
/// that contains a regular file with an exec bit. Returns its absolute path.
/// Empty and relative entries (`.`, `bin`) are skipped: they'd resolve
/// against whatever the working directory happens to be.
pub fn resolve_executable(name: &str, path_env: &str) -> Option<PathBuf> {
    for dir in path_env.split(':') {
        if !Path::new(dir).is_absolute() {
            continue;
        }
        let candidate = Path::new(dir).join(name);
        if let Ok(meta) = std::fs::metadata(&candidate) {
            let is_exec = meta.is_file()
                && std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o111 != 0;
            if is_exec {
                return Some(candidate);
            }
        }
    }
    None
}

/// Common dirs where user CLIs land, beyond a GUI app's minimal launchd PATH.
fn default_bin_dirs() -> Vec<String> {
    let mut v = Vec::new();
    if let Ok(home) = std::env::var("HOME") {
        for sub in [".local/bin", "bin", ".claude/local", ".bun/bin", ".npm-global/bin", ".deno/bin"] {
            v.push(format!("{home}/{sub}"));
        }
    }
    for d in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin"] {
        v.push(d.to_string());
    }
    v
}

/// Parse `env -0` (null-delimited KEY=VALUE) output into pairs. Skips cwd/shell
/// bookkeeping vars (`current_dir` governs the working directory) and malformed
/// entries. Multi-line values survive because records are null-delimited.
pub fn parse_env0(stdout: &[u8]) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    for chunk in stdout.split(|b| *b == 0) {
        if chunk.is_empty() {
            continue;
        }
        let s = String::from_utf8_lossy(chunk);
        if let Some((k, v)) = s.split_once('=') {
            if matches!(k, "PWD" | "OLDPWD" | "SHLVL" | "_") {
                continue;
            }
            pairs.push((k.to_string(), v.to_string()));
        }
    }
    pairs
}

/// The user's full login+interactive shell environment, captured once. A GUI app
/// (Finder/Dock) starts from launchd's minimal env and never sources ~/.zshrc, so
/// it lacks both the user's PATH AND their exported config — e.g.
/// ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN for a LiteLLM/Bedrock proxy. RUN-mode
/// terminals work because the PTY runs a login shell that sources the rc files;
/// the CLI stage must inherit the same environment.
///
/// Bounded by [`LOGIN_SHELL_PROBE_TIMEOUT`] ([`probe_login_shell_env`]): an rc
/// file that blocks (a prompt, a hung network call) yields no login env, and
/// [`resolved_cli_path`] still gives the app's PATH and the common bin dirs.
/// App setup warms it in the background, so the first caller rarely waits.
pub(crate) fn login_shell_env() -> &'static [(String, String)] {
    if let Some(stub) = login_shell_env_stub() {
        return stub;
    }
    static CACHE: OnceLock<Vec<(String, String)>> = OnceLock::new();
    CACHE.get_or_init(|| {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        probe_login_shell_env(&shell, LOGIN_SHELL_PROBE_TIMEOUT)
    })
}

/// Hard limit on reading the login shell's env ([`probe_login_shell_env`]).
pub(crate) const LOGIN_SHELL_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

/// `shell -lic 'env -0'`, parsed, or empty when it fails or outlives `timeout`.
/// No stdin (an rc file that reads input gets EOF instead of waiting), its
/// own process group, and on timeout the whole group is killed, so a job the
/// rc file started can't keep the pipe open either. When the shell itself
/// exited cleanly and only such a job held the pipe, the env it printed is
/// kept.
pub(crate) fn probe_login_shell_env(shell: &str, timeout: std::time::Duration) -> Vec<(String, String)> {
    use std::io::Read as _;
    use std::os::unix::process::CommandExt as _;
    let mut child = match std::process::Command::new(shell)
        .args(["-lic", "env -0"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(shell, error = %e, "couldn't start the login shell to read its env");
            return Vec::new();
        }
    };
    // What was read so far stays reachable at the deadline, while a job still
    // holds the pipe open.
    let read = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
    let (tx, rx) = std::sync::mpsc::channel();
    if let Some(mut out) = child.stdout.take() {
        let read = std::sync::Arc::clone(&read);
        std::thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            loop {
                match out.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => read.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(&chunk[..n]),
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            let _ = tx.send(());
        });
    }
    let printed = || std::mem::take(&mut *read.lock().unwrap_or_else(|e| e.into_inner()));
    let deadline = std::time::Instant::now() + timeout;
    let mut exited = None;
    let closed = loop {
        if exited.is_none() {
            exited = child.try_wait().ok().flatten();
        }
        if exited.is_some() {
            // Exited: its output is complete once the pipe closes.
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(left.max(std::time::Duration::from_millis(1))) {
                Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break true,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        if std::time::Instant::now() >= deadline {
            break false;
        }
        if exited.is_none() {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    };
    let succeeded = exited.is_some_and(|s| s.success());
    if closed {
        return if succeeded { parse_env0(&printed()) } else { Vec::new() };
    }
    // The deadline, with the pipe still open. SAFETY: signals the probe's own
    // process group (`process_group(0)`). Its id can't have been reused even
    // when the shell was already reaped: a group id stays taken while a member
    // lives, and one still holds the pipe open.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.kill();
    let _ = child.wait();
    if succeeded {
        // The shell printed its env and exited; only a job it started kept
        // the pipe open. Killed with the group, the pipe closes: keep what was
        // printed.
        let _ = rx.recv_timeout(std::time::Duration::from_millis(500));
        tracing::warn!(
            shell,
            "the login shell exited but a job it started kept its output open; stopped the job and kept the env the shell printed"
        );
        return parse_env0(&printed());
    }
    tracing::warn!(
        shell,
        timeout_secs = timeout.as_secs(),
        "the login shell didn't print its env in time; using the app's PATH and the common bin dirs"
    );
    Vec::new()
}

#[cfg(test)]
thread_local! {
    static LOGIN_SHELL_ENV_STUB: std::cell::Cell<Option<&'static [(String, String)]>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn login_shell_env_stub() -> Option<&'static [(String, String)]> {
    LOGIN_SHELL_ENV_STUB.with(|s| s.get())
}

#[cfg(not(test))]
fn login_shell_env_stub() -> Option<&'static [(String, String)]> {
    None
}

/// Test seam: run `f` with [`login_shell_env`] returning `env` instead of the
/// real probe, on this thread only, so parallel tests never see it. Work `f`
/// hands to another thread (`spawn_blocking`) sees the real env.
#[cfg(test)]
pub(crate) fn with_login_shell_env<R>(env: &[(&str, &str)], f: impl FnOnce() -> R) -> R {
    struct Reset(Option<&'static [(String, String)]>);
    impl Drop for Reset {
        fn drop(&mut self) {
            LOGIN_SHELL_ENV_STUB.with(|s| s.set(self.0));
        }
    }
    let owned: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let stub: &'static [(String, String)] = Box::leak(owned.into_boxed_slice());
    let _reset = Reset(LOGIN_SHELL_ENV_STUB.with(|s| s.replace(Some(stub))));
    f()
}

/// The login shell's own PATH, `None` when the probe gave none (it failed or
/// timed out, [`probe_login_shell_env`]).
pub(crate) fn login_env_path() -> Option<&'static str> {
    login_shell_env().iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()).filter(|v| !v.is_empty())
}

/// The effective PATH for spawning user CLIs: login-shell PATH ∪ inherited ∪ common dirs.
/// Talk's shells (`run_command`, `$` commands, sub-agents) get exactly this PATH
/// and no other login-shell variable.
pub(crate) fn resolved_cli_path() -> String {
    let login_path = login_env_path().unwrap_or("");
    let inherited = std::env::var("PATH").unwrap_or_default();
    let defaults = default_bin_dirs().join(":");
    merge_path_dirs(&[login_path, &inherited, &defaults])
}

/// Markers that make a trailing question read as ADDRESSED TO A PERSON (the
/// conservative half of the question-as-result detector below).
const QUESTION_MARKERS: &[&str] = &[
    "should i",
    "shall i",
    "do you want",
    "would you like",
    "do you prefer",
    "which of",
    "which one",
    "let me know",
    "please confirm",
    "can you confirm",
    "could you clarify",
];

/// Detect a CLI stage that finished by ASKING A QUESTION instead of doing the
/// work. The CLI has no `ask_director` tool and its preamble forbids asking —
/// but a genuinely blocked model asks anyway, in prose, and that question then
/// flowed downstream as if it were a result ("¿Postgres or SQLite?" handed to
/// the reviewer as a plan). Deliberately conservative — BOTH must hold:
/// the final non-empty line ends with '?', AND that line (or the one before
/// it) carries a person-addressed marker. Returns the synthesized ask;
/// `None` for ordinary results (including rhetorical trailing questions).
pub fn detect_trailing_question(text: &str) -> Option<crate::orchestrator::types::BlockedAsk> {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let last = *lines.last()?;
    if !last.ends_with('?') {
        return None;
    }
    let window = lines[lines.len().saturating_sub(2)..].join(" ").to_lowercase();
    if !QUESTION_MARKERS.iter().any(|m| window.contains(m)) {
        return None;
    }
    Some(crate::orchestrator::types::BlockedAsk {
        summary: "The stage stopped to ask a question instead of finishing.".to_string(),
        questions: vec![crate::orchestrator::types::BlockedQuestion {
            question: last.to_string(),
            why_blocked: "The agent ended its work with this question — it needs an answer to proceed."
                .to_string(),
            recommended_default: String::new(),
        }],
    })
}

/// The `result` subtype Claude Code reports when `--max-budget-usd` stopped
/// the run. It still carries `total_cost_usd` and `session_id`.
pub const BUDGET_STOP_SUBTYPE: &str = "error_max_budget_usd";

/// True when a stage error is a Claude Code budget stop (see
/// [`parse_cli_result`]): the drive must not escalate it — a strong-tier
/// retry would spend past the budget that just stopped it.
pub fn is_budget_stop(error: &str) -> bool {
    error.contains(BUDGET_STOP_SUBTYPE)
}

/// The marker in the error of a stage whose `result` said `success` but whose
/// `claude -p` exited non-zero. Since Claude Code 2.1.317 that is how `-p`
/// reports a full disk or quota that lost the session transcript (or a
/// `~/.claude.json` write): the work is finished, the session is not saved.
pub const SESSION_NOT_SAVED: &str = "could not save its session";

/// True when a stage error is a finished-but-unsaved Claude Code stage (see
/// [`parse_cli_result`]): the drive must not escalate it — a stronger model
/// will not free a full disk — and its session must not be `--resume`d.
pub fn is_session_not_saved(error: &str) -> bool {
    error.contains(SESSION_NOT_SAVED)
}

// ─── A transcript Claude Code warned it couldn't save (#1504) ─────────────
//
// Since 2.1.340 `claude -p` warns when it can't save its transcript, and may
// still exit 0 with a successful result. The work is done; the session is
// not: a later `--resume` of it would fail. Unlike [`SESSION_NOT_SAVED`]
// (a non-zero exit), the stage stays done and only loses its session, so a
// loop-back starts fresh with a hand-off.

/// The journal line of a done stage whose session was dropped because Claude
/// Code warned it couldn't save the transcript.
pub const TRANSCRIPT_NOT_SAVED_LINE: &str =
    "Claude Code couldn't save this stage's transcript, so a loop-back starts a fresh session";

/// Whether `text` holds Claude Code's warning that it couldn't save the
/// session's transcript. The exact 2.1.340 wording isn't recorded yet, so
/// this keys on "transcript" next to a failed save or write, in either
/// order ("couldn't save transcript", "transcript could not be written").
/// Pure.
pub(crate) fn transcript_not_saved_text(text: &str) -> bool {
    static NOT_SAVED: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)\b(?:couldn't|could not|can't|cannot|unable to|failed to)\s+(?:save|write|persist)\b[^\n]{0,60}?\btranscript\b|\btranscript\b[^\n]{0,60}?\b(?:couldn't|could not|can't|cannot|wasn't|was not|not)\s+(?:be\s+)?(?:saved|written|persisted)\b",
        )
        .expect("transcript pattern")
    });
    NOT_SAVED.is_match(text)
}

/// Whether one stream message is Claude Code's own unsaved-transcript
/// warning: a top-level `system` message whose `text` or `message` says so
/// ([`transcript_not_saved_text`]). A sub-agent's message, or the agent's
/// own words in an assistant message, never is. Pure.
pub(crate) fn transcript_not_saved_event(v: &Value) -> bool {
    if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
        return false;
    }
    if v.get("type").and_then(Value::as_str) != Some("system") {
        return false;
    }
    ["text", "message"]
        .iter()
        .filter_map(|k| v.get(*k).and_then(Value::as_str))
        .any(transcript_not_saved_text)
}

/// Drop the session of a done (or question-parked) stage when Claude Code
/// `warned` it couldn't save the transcript, so nothing `--resume`s it, and
/// set `cli.transcript_not_saved` so the drive journals
/// [`TRANSCRIPT_NOT_SAVED_LINE`]. A failed stage keeps its own handling.
pub(crate) fn drop_unsaved_transcript(mut outcome: StageOutcome, warned: bool) -> StageOutcome {
    if warned
        && matches!(outcome.status, StageStatus::Done | StageStatus::AwaitingCheckpoint)
        && outcome.session_id.take().is_some()
    {
        outcome.cli.transcript_not_saved = true;
    }
    outcome
}

// ─── A `result` holding only the end of the answer (#1766) ────────────────
//
// Before 2.1.352 `claude -p` could put only the last part of Claude's answer
// in the `result` event, or nothing when the reply ended in thinking. That
// field is the stage's artifact, so the next stage would read a fragment, or
// the stage would read as one that lost its output (#1360). The stream still
// carries every text block: when `result` is empty or a strict suffix of the
// answer streamed after the stage's last tool call or user turn, the
// streamed answer wins. A correct `result` can also be a suffix of what was
// streamed (a reply that broke and was retried, a turn before it), so the
// watch forgets text that isn't part of the reply the `result` closes, and
// nothing is rebuilt on a CLI known to have the fix.

/// The Claude Code release that keeps the whole answer in `result`.
pub const CLAUDE_FULL_RESULT_FIX: &str = "2.1.352";

/// The journal line of a stage whose artifact was rebuilt from the stream.
pub const FULL_ANSWER_KEPT: &str = "Claude Code returned only the end of this stage's answer; Octopush kept the full answer from the stream (fixed in Claude Code 2.1.352).";

/// The text a Claude stage streamed after its last tool call or user turn
/// (a tool result or an injected prompt): its final answer. Only the stage's
/// own top-level messages count (a sub-agent's carry `parent_tool_use_id`),
/// and never Claude Code's own `<synthetic>` error messages.
#[derive(Debug, Default)]
pub(crate) struct FinalAnswerWatch {
    /// (message id, text) per text block, in stream order.
    blocks: Vec<(Option<String>, String)>,
    /// The answer the last `result` event closed.
    closed: Option<String>,
    /// The version that runs the stage, from its `system/init`.
    version: Option<String>,
}

impl FinalAnswerWatch {
    pub(crate) fn observe(&mut self, v: &Value) {
        if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return;
        }
        // `result` answers the last user turn: a tool result, or a prompt the
        // CLI injects (a blocking Stop hook, a background task's notice).
        match v.get("type").and_then(Value::as_str) {
            Some("user") => {
                self.blocks.clear();
                return;
            }
            // A turn may follow with no `user` event between: its `result`
            // answers that turn alone.
            Some("result") => {
                self.closed = Some(self.streamed());
                self.blocks.clear();
                return;
            }
            // The reply broke and is asked for again, whole: the blocks it had
            // already sent aren't in the answer.
            Some("system") if crate::orchestrator::live::api_retry_cause(v).is_some() => {
                self.blocks.clear();
                return;
            }
            Some("system") if is_init_event(v) => {
                self.version = v
                    .get("claude_code_version")
                    .and_then(Value::as_str)
                    .and_then(crate::agent_adapter::parse_claude_version);
                return;
            }
            Some("assistant") => {}
            _ => return,
        }
        let Some(message) = v.get("message") else { return };
        let Some(content) = message.get("content").and_then(Value::as_array) else { return };
        if v.get("error").is_some_and(|e| !e.is_null()) || message.get("model").and_then(Value::as_str) == Some("<synthetic>") {
            return;
        }
        let is_tool = |b: &Value, suffix: &str| b.get("type").and_then(Value::as_str).is_some_and(|t| t.ends_with(suffix));
        let id = message.get("id").and_then(Value::as_str).map(str::to_string);
        for b in content {
            if is_tool(b, "tool_use") || is_tool(b, "tool_result") {
                self.blocks.clear();
            } else if b.get("type").and_then(Value::as_str) == Some("text") {
                let text = b.get("text").and_then(Value::as_str).unwrap_or_default().trim();
                // The CLI may send a message's blocks again with it.
                if !text.is_empty() && !self.blocks.iter().any(|(i, t)| *i == id && t == text) {
                    self.blocks.push((id.clone(), text.to_string()));
                }
            }
        }
    }

    fn streamed(&self) -> String {
        self.blocks.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>().join("\n\n")
    }

    /// The final answer, its blocks a blank line apart: the one the last
    /// `result` closed, or what was streamed so far before any. Empty when none.
    pub(crate) fn answer(&self) -> String {
        self.closed.clone().unwrap_or_else(|| self.streamed())
    }

    /// The last `result` `line` with the whole answer in it, when it held only
    /// the end of it ([`full_answer_result`]). `None` on a Claude Code known to
    /// have [`CLAUDE_FULL_RESULT_FIX`]: the version the stream names, else the
    /// `probed` one; an unknown version may still need it.
    pub(crate) fn rebuilt(&self, line: &str, probed: Option<&str>) -> Option<String> {
        let version = self.version.as_deref().or(probed);
        if version.is_some_and(|v| crate::agent_adapter::version_at_least(v, CLAUDE_FULL_RESULT_FIX)) {
            return None;
        }
        full_answer_result(line, &self.answer())
    }
}

/// The `result` line with its `result` replaced by `answer` (the streamed
/// final answer, [`FinalAnswerWatch::answer`]), when the line is a success
/// whose `result` is empty or a strict suffix of it; `None` otherwise — a
/// longer `result`, or one that differs in any other way, is kept. Pure.
pub(crate) fn full_answer_result(line: &str, answer: &str) -> Option<String> {
    let mut v: Value = serde_json::from_str(line.trim()).ok()?;
    if v.get("subtype").and_then(Value::as_str) != Some("success") || v.get("is_error").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let full = answer.trim();
    let result = v.get("result").and_then(Value::as_str).unwrap_or_default().trim();
    if full.len() <= result.len() || !full.ends_with(result) {
        return None;
    }
    v["result"] = Value::String(full.to_string());
    serde_json::to_string(&v).ok()
}

/// The start of the error of a Claude stage that Claude Code refused to start
/// because the stage's settings failed validation. Since 2.1.323 `claude -p`
/// "stops at start-up and names the invalid setting" when `--settings` that
/// turn the sandbox on fail validation, instead of running Bash unsandboxed.
pub const SETTINGS_REFUSED: &str = "Claude Code refused the stage's settings";

/// True when a stage error is a refused-settings start-up stop (see
/// [`parse_cli_result`]): the drive must not escalate it — a stronger model
/// starts with the same settings.
pub fn is_settings_refused(error: &str) -> bool {
    error.starts_with(SETTINGS_REFUSED)
}

/// The `startup_failure_reason` of a result whose `--settings` turn the
/// sandbox on but failed validation (Claude Code ≥ 2.1.323).
pub const SANDBOX_REQUIRED_UNAVAILABLE: &str = "sandbox_required_unavailable";

/// The prefix of the line Claude Code prints for that start-up stop.
const SANDBOX_REQUIRED_PREFIX: &str = "sandbox required but unavailable";

/// A line, without a leading `Error: `, that is Claude Code's own
/// refused-settings message: the "Sandbox required but unavailable" prefix
/// together with "failed validation". Any other "failed validation" line
/// (a gateway probe, a hook) is not one.
fn refused_settings_line(line: &str) -> Option<&str> {
    let l = line.trim();
    let l = l.strip_prefix("Error:").map(str::trim_start).unwrap_or(l);
    let lower = l.to_ascii_lowercase();
    (lower.starts_with(SANDBOX_REQUIRED_PREFIX) && lower.contains("failed validation")).then_some(l)
}

/// The line naming the setting Claude Code refused, from the result's
/// `errors` (first) or stderr, at most 400 chars. Anchored on the real
/// signal: `startup_failure_reason` is [`SANDBOX_REQUIRED_UNAVAILABLE`], or
/// a line is the "Sandbox required but unavailable … failed validation"
/// message ([`refused_settings_line`]). With the reason but no such line, the
/// first `errors` string stands in. `None` for any other failure. Pure.
pub(crate) fn refused_setting(
    errors: Option<&serde_json::Value>,
    stderr: &str,
    startup_failure_reason: Option<&str>,
) -> Option<String> {
    let error_lines = || {
        errors
            .and_then(|e| e.as_array())
            .into_iter()
            .flatten()
            .filter_map(|e| e.as_str())
            .flat_map(str::lines)
    };
    let clip = |l: &str| -> String { l.chars().take(400).collect() };
    if let Some(l) = error_lines().chain(stderr.lines()).find_map(refused_settings_line) {
        return Some(clip(l));
    }
    if startup_failure_reason != Some(SANDBOX_REQUIRED_UNAVAILABLE) {
        return None;
    }
    let first = error_lines().map(str::trim).find(|l| !l.is_empty());
    let first = first.map(|l| l.strip_prefix("Error:").map(str::trim_start).unwrap_or(l));
    Some(clip(first.unwrap_or("Sandbox required but unavailable: the settings failed validation")))
}

/// The error for a refused-settings stop ([`SETTINGS_REFUSED`]), with the
/// stderr tail when there is one.
fn settings_refused_error(line: &str, stderr: &str) -> String {
    let error = format!("{SETTINGS_REFUSED}: {line}");
    let tail = stderr_tail(stderr, 10);
    if tail.is_empty() { error } else { format!("{error}\n— stderr —\n{tail}") }
}

// ─── A skill or custom command that can't build its prompt (#1669) ────────
//
// Since 2.1.346 `claude -p` exits 1, not 0, when a skill or custom command
// named in the prompt can't build its prompt, such as when its `!` shell
// command fails. No turn runs: the repo's skill is broken, not the model or
// the crew, so a retry or a stronger model spends money on a prompt that can
// never build. The stage halts naming the skill, with nothing to resume.

/// The marker line in the error of such a stage ([`is_skill_prompt_failed`]).
pub const SKILL_PROMPT_FAILED: &str = "(halt: skill_prompt_failed)";

/// True when a stage error is a skill or command that couldn't build its
/// prompt: never escalated, never transient. The director fixes the skill,
/// then re-runs.
pub fn is_skill_prompt_failed(error: &str) -> bool {
    error.lines().any(|l| l == SKILL_PROMPT_FAILED)
}

/// What Claude Code said about a skill or custom command whose prompt failed
/// to build ([`skill_prompt_failure`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SkillPromptFailure {
    /// `"skill"` or `"command"` when the line says which; `None` when it
    /// only names `/name`.
    pub kind: Option<&'static str>,
    /// The name without its leading `/`, when the line gives one.
    pub name: Option<String>,
    /// The line says a shell command failed.
    pub shell: bool,
    /// Claude Code's own line, without a leading `Error: `, at most 400 chars.
    pub line: String,
}

/// Claude Code's line for a skill or command whose prompt couldn't be
/// built, from the result's `errors` (first), its `result` text, then
/// stderr. The exact 2.1.346 wording isn't recorded yet, so a line counts
/// when it says a prompt couldn't be built (or a shell command failed) and
/// names a skill or command: `skill /name`, `command "name"`, a line that
/// starts with `/name`, or the words "skill", "custom command" or "slash
/// command". A lone "shell command failed" names neither. Pure.
pub(crate) fn skill_prompt_failure(
    errors: Option<&serde_json::Value>,
    result: &str,
    stderr: &str,
) -> Option<SkillPromptFailure> {
    static FAILED: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?i)\b(?:couldn't|could not|can't|cannot|unable to|failed to)\s+(?:build|expand|render|prepare|load)\b[^\n]{0,40}?\bprompt\b",
            r"|\bprompt\b[^\n]{0,40}?\bfailed\b",
            r"|\bshell command\b[^\n]{0,60}?\b(?:failed|exited|non-?zero)\b",
        ))
        .expect("skill prompt pattern")
    });
    static NAMED: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)\b(shell\s+)?(skill|command)\b[\s:]+(?:/([\w][\w:.-]*)|[`'"]/?([\w][\w:.-]*)[`'"])"#)
            .expect("skill name pattern")
    });
    static LEADING: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^/([A-Za-z0-9][\w:.-]*)").expect("slash name pattern")
    });
    static WORD: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\b(skill)\b|\b(?:custom|slash)\s+(command)\b").expect("skill word pattern")
    });
    static SHELL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)\bshell\b|\bexit(?:ed)?\s+(?:code|status|with)\b|\bnon-?zero\b").expect("shell pattern")
    });
    let kind_of = |w: &str| if w.eq_ignore_ascii_case("skill") { "skill" } else { "command" };
    let read = |raw: &str| -> Option<SkillPromptFailure> {
        let l = raw.trim();
        let l = l.strip_prefix("Error:").map(str::trim_start).unwrap_or(l);
        if !FAILED.is_match(l) {
            return None;
        }
        let named = NAMED.captures_iter(l).find(|c| c.get(1).is_none()).map(|c| {
            let name = c.get(3).or_else(|| c.get(4)).map(|m| m.as_str());
            (Some(kind_of(&c[2])), name)
        });
        let (kind, name) = named
            .or_else(|| LEADING.captures(l).map(|c| (None, c.get(1).map(|m| m.as_str()))))
            .or_else(|| {
                WORD.captures(l).map(|c| (Some(if c.get(1).is_some() { "skill" } else { "command" }), None))
            })?;
        let name = name.map(|n| n.trim_end_matches(['.', ':']).to_string()).filter(|n| !n.is_empty());
        // A `/name` alone says skill or command; the words say which.
        let kind = kind.or_else(|| WORD.captures(l).map(|c| if c.get(1).is_some() { "skill" } else { "command" }));
        Some(SkillPromptFailure { kind, name, shell: SHELL.is_match(l), line: l.chars().take(400).collect() })
    };
    let error_lines = errors
        .and_then(|e| e.as_array())
        .into_iter()
        .flatten()
        .filter_map(|e| e.as_str())
        .flat_map(str::lines);
    let found: Vec<SkillPromptFailure> =
        error_lines.chain(result.lines()).chain(stderr.lines()).filter_map(read).collect();
    // A line that names the skill beats one that only says a skill failed.
    found.iter().find(|f| f.name.is_some()).or_else(|| found.first()).cloned()
}

/// The first line of such a halt: what the journal, the run bar, Mission
/// Control and a Routine's run show. Its cause ends at the first ". ", which
/// `haltCause` (stageHalt.ts) splits on; a name holds no space.
pub(crate) fn skill_prompt_failed_line(f: &SkillPromptFailure) -> String {
    let named = |what: &str| match &f.name {
        Some(n) => format!("The {what} /{n}"),
        None => format!("A {what}"),
    };
    let (subject, fix) = match f.kind {
        Some("skill") => (named("skill"), "Fix the skill in .claude/skills"),
        Some(_) => (named("command"), "Fix the command in .claude/commands"),
        None => (named("skill or command"), "Fix it in .claude/skills or .claude/commands"),
    };
    let shell = if f.shell { ": its shell command failed" } else { "" };
    format!("{subject} couldn't build its prompt{shell}. {fix} (or ask the repo's owner), then re-run.")
}

/// The error of such a stage: [`skill_prompt_failed_line`],
/// [`SKILL_PROMPT_FAILED`], Claude Code's own line when the stderr tail
/// doesn't already carry it, then that tail.
pub(crate) fn skill_prompt_failed_error(f: &SkillPromptFailure, stderr: &str) -> String {
    let mut error = format!("{}\n{SKILL_PROMPT_FAILED}", skill_prompt_failed_line(f));
    let tail = stderr_tail(stderr, 10);
    if !tail.contains(&f.line) {
        error.push('\n');
        error.push_str(&f.line);
    }
    if tail.is_empty() { error } else { format!("{error}\n— stderr —\n{tail}") }
}

/// The marker line in the error of a Codex stage that ended (director stop,
/// stall, 60-minute cap, `turn.failed`, a crash) with its last turn missing
/// its `turn.completed` / `token_count` event: Codex reports usage only there,
/// so (that part of) the stage's spend is unknown, not $0.
/// Also the journal line the drive writes for it.
pub const USAGE_UNREPORTED: &str = "codex stopped before reporting usage, so this stage's cost is unknown";

/// The marker line in the error of a stopped Claude Code stage whose streamed
/// usage includes a message Octopush can't price: a subagent on a model with
/// no price, or a fast-mode message on a model with no fast rate. That part of
/// the spend is unknown, not $0 — it reads "usage not reported" like
/// [`USAGE_UNREPORTED`]. The unpriced models follow it on the same line.
pub const USAGE_UNPRICED: &str = "part of this stage's streamed usage has no price, so that part of its cost is unknown";

/// The line of a stage error that carries [`USAGE_UNREPORTED`] or
/// [`USAGE_UNPRICED`] — the sentence the drive journals for it.
pub fn usage_unreported_line(error: &str) -> Option<&str> {
    error.lines().find(|l| l.contains(USAGE_UNREPORTED) || l.contains(USAGE_UNPRICED))
}

/// True when a stage error carries [`USAGE_UNREPORTED`] or [`USAGE_UNPRICED`]:
/// the drive flags the stage `usage_unreported` so the ledger reads "usage
/// not reported".
pub fn is_usage_unreported(error: &str) -> bool {
    usage_unreported_line(error).is_some()
}

/// The `terminal_reason` of a run that ended because a PreToolUse hook
/// deferred a tool call (`permissionDecision: "defer"`, Claude Code ≥ 2.1.319).
/// The CLI reports it as a clean `success` with no text and exits 0 — the tool
/// never ran, so the stage is not done.
pub const TOOL_DEFERRED: &str = "tool_deferred";

/// The `terminal_reason` of a `--resume` whose session ended on a deferred
/// tool call that is no longer available (an MCP server removed, a built-in
/// tool now disallowed). Claude Code ≥ 2.1.319 exits 1 with it.
pub const DEFERRED_TOOL_UNAVAILABLE: &str = "tool_deferred_unavailable";

/// The marker line [`parse_cli_result`] puts in a stage error for a
/// `terminal_reason` (the closing paren keeps [`TOOL_DEFERRED`] from matching
/// [`DEFERRED_TOOL_UNAVAILABLE`]).
fn terminal_reason_marker(reason: &str) -> String {
    format!("(terminal_reason: {reason})")
}

/// True when a stage error is a hook-deferred tool call (see
/// [`parse_cli_result`]): the drive must not escalate it — a stronger model
/// meets the same hook. Its session is kept, so Resume runs the call.
pub fn is_tool_deferred(error: &str) -> bool {
    error.contains(&terminal_reason_marker(TOOL_DEFERRED))
}

/// True when a stage error is a resumed session whose deferred tool is gone
/// (see [`parse_cli_result`]): the drive must not escalate it — a stronger
/// model won't bring the tool back. Its session is kept for a Resume once the
/// tool is reconnected.
pub fn is_deferred_tool_unavailable(error: &str) -> bool {
    error.contains(&terminal_reason_marker(DEFERRED_TOOL_UNAVAILABLE))
}

/// The marker line [`parse_cli_result`] puts in the error of a stage Claude
/// Code gave up on because its auto-compaction kept thrashing (#1455): the
/// fixed context every request carries (instruction files, MCP tool schemas,
/// skills) left too little room, so it compacted over and over. The files it
/// named follow, one `file: <path>` line each.
pub const COMPACTION_THRASH: &str = "(halt: compaction_thrash)";

/// The first Claude Code whose "Autocompact is thrashing" error names the
/// instruction files (changelog 2.1.335).
pub const CLAUDE_THRASH_NAMES_FILES: &str = "2.1.335";

/// The most named files a thrash halt keeps, and how many its first line shows.
const THRASH_FILES_MAX: usize = 12;
const THRASH_FILES_IN_LINE: usize = 3;

/// True when a stage error is a compaction thrash ([`COMPACTION_THRASH`]):
/// the drive must not escalate it — a bigger model carries the same context
/// and thrashes again. Its session is kept for a Resume once the files are
/// trimmed.
pub fn is_compaction_thrash(error: &str) -> bool {
    error.contains(COMPACTION_THRASH)
}

/// Where Claude Code's thrashing error starts in `text` (any casing, with or
/// without the hyphen in "auto-compact"), to its end. `None` without one.
fn thrash_message(text: &str) -> Option<&str> {
    static THRASH: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)auto-?compact(?:ion)? is thrashing").expect("thrash pattern")
    });
    THRASH.find(text).map(|m| &text[m.start()..])
}

/// The thrashing error in a result: its `result` text, else an `errors`
/// entry, else stderr. `None` when none of them holds one.
fn thrash_source<'a>(result: &'a str, errors: Option<&'a Value>, stderr: &'a str) -> Option<&'a str> {
    let errors = errors.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    std::iter::once(result).chain(errors).chain(std::iter::once(stderr)).find_map(thrash_message)
}

/// The instruction files a thrashing error names: every `.md` path in its
/// first 2,000 characters, in order, each once, at most [`THRASH_FILES_MAX`].
/// Only the paths are kept, never anything else the message says. A path
/// with a space is cut at it; a URL is not a file. Pure.
pub(crate) fn thrash_files(message: &str) -> Vec<String> {
    static PATH: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)[\w@.~+/\\-]*\w\.md\b").expect("instruction file pattern")
    });
    let head: String = message.chars().take(2000).collect();
    let mut files: Vec<String> = Vec::new();
    for m in PATH.find_iter(&head) {
        let path = m.as_str();
        // `https://host/a.md` matches from its `//`.
        if path.starts_with("//") || files.iter().any(|f| f == path) {
            continue;
        }
        files.push(path.chars().take(200).collect());
        if files.len() == THRASH_FILES_MAX {
            break;
        }
    }
    files
}

/// The first line of a thrash halt — the sentence the verdict and the run
/// journal show — naming up to [`THRASH_FILES_IN_LINE`] files, `…` for more.
pub(crate) fn compaction_thrash_line(files: &[String]) -> String {
    if files.is_empty() {
        return "Claude Code kept compacting: its fixed context leaves too little room.".to_string();
    }
    let mut named = files.iter().take(THRASH_FILES_IN_LINE).cloned().collect::<Vec<_>>();
    if files.len() > THRASH_FILES_IN_LINE {
        named.push("…".to_string());
    }
    format!("Claude Code kept compacting: its fixed context ({}) leaves too little room.", named.join(", "))
}

/// The files a thrash halt's error names (its `file: ` lines), in order.
pub fn compaction_thrash_files(error: &str) -> Vec<String> {
    error
        .lines()
        .skip_while(|l| *l != COMPACTION_THRASH)
        .skip(1)
        .map_while(|l| l.strip_prefix("file: "))
        .map(str::to_string)
        .collect()
}

/// What a thrash halt says when Claude Code named no files and is older than
/// [`CLAUDE_THRASH_NAMES_FILES`] (appended to its first line).
pub const THRASH_OLD_CLI_NOTE: &str = "Claude Code before 2.1.335 doesn't name the files; update it to see which ones.";

/// A thrash halt with no named files, on a `cli_version` older than
/// [`CLAUDE_THRASH_NAMES_FILES`]: its first line says so and recommends the
/// update. Any other outcome (and an unknown version) is unchanged.
pub(crate) fn with_thrash_version_note(mut outcome: StageOutcome, cli_version: Option<&str>) -> StageOutcome {
    let old = cli_version.is_some_and(|v| crate::agent_adapter::version_below(v, CLAUDE_THRASH_NAMES_FILES));
    let Some(error) = outcome.error.as_deref().filter(|e| old && is_compaction_thrash(e)) else {
        return outcome;
    };
    if !compaction_thrash_files(error).is_empty() || error.contains(THRASH_OLD_CLI_NOTE) {
        return outcome;
    }
    let (first, rest) = error.split_once('\n').unwrap_or((error, ""));
    outcome.error = Some(format!("{first} {THRASH_OLD_CLI_NOTE}\n{rest}"));
    outcome
}

/// How a deferred tool is named in a halt: `mcp__‹server›__‹tool›` reads
/// `‹tool› (MCP server ‹server›)`. Any other name — a built-in tool, or one
/// whose server or tool part itself holds `__`, which can't be split safely —
/// is shown whole. No name at all reads `a tool`.
pub(crate) fn deferred_tool_label(name: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        return "a tool".to_string();
    }
    let mcp = name
        .strip_prefix("mcp__")
        .map(|rest| rest.split("__").collect::<Vec<_>>())
        .filter(|parts| parts.len() == 2 && parts.iter().all(|p| !p.is_empty()));
    match mcp.as_deref() {
        Some([server, tool]) => format!("{tool} (MCP server {server})"),
        _ => name.to_string(),
    }
}

/// The paused call as a halt names it: the tool ([`deferred_tool_label`]),
/// then ` · ` and the one-line hint the tool-call cards show
/// (`live::tool_hint_line`), redacted by the secret guard and only then cut
/// to [`REFUSED_HINT_CHARS`], so no cut splits a secret past the redaction —
/// `Bash · npm publish --tag beta`. Just the tool when the input gives no hint.
pub(crate) fn deferred_call_preview(
    name: &str,
    input: Option<&Value>,
    known: &[crate::secret_scan::KnownSecret],
) -> String {
    let tool = deferred_tool_label(name);
    let hint = short_redacted_line(input.map(crate::orchestrator::live::tool_hint_line).unwrap_or_default(), known);
    if hint.is_empty() {
        tool
    } else {
        format!("{tool} · {hint}")
    }
}

/// `raw` on one line, redacted by the secret guard, then cut to
/// [`REFUSED_HINT_CHARS`] with an ellipsis.
fn short_redacted_line(raw: &str, known: &[crate::secret_scan::KnownSecret]) -> String {
    let one_line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let redacted = crate::secret_scan::redact_line(&one_line, known);
    if redacted.chars().count() > REFUSED_HINT_CHARS {
        let cut: String = redacted.chars().take(REFUSED_HINT_CHARS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        redacted
    }
}

/// What a resumed session is told when its paused call is dropped
/// ([`DROP_DEFERRED_TOOL_ENV`]): Claude gets an error as the call's result,
/// then this.
pub const DROP_DEFERRED_PROMPT: &str = "The tool call this session was waiting on isn't available anymore, so it was \
     dropped and never ran. Continue the task from where you left off without it. You have a fresh turn budget; \
     finish the remaining work, then stop.";

/// Set to `1` on a `--resume` with a prompt, Claude Code drops a deferred
/// call whose tool is gone: the call's result is an error and Claude answers
/// the prompt (hooks docs, "To drop the call").
pub const DROP_DEFERRED_TOOL_ENV: &str = "CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL";

/// The env a stage's process gets for a dropped deferred call: only on a
/// Claude `--resume` the director chose to drop the call on.
pub fn drop_deferred_env(dialect: CliDialect, resuming: bool, drop_call: bool) -> Vec<(&'static str, String)> {
    if dialect == CliDialect::Claude && resuming && drop_call {
        vec![(DROP_DEFERRED_TOOL_ENV, "1".to_string())]
    } else {
        Vec::new()
    }
}

/// One kind of tool call Claude Code refused in a stage (the result event's
/// `permission_denials`): the tool, a redacted one-line hint (its command or
/// path) and how many times that same call was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RefusedCall {
    pub tool: String,
    pub hint: String,
    pub count: u32,
}

/// Every journal notice about refused calls starts with this (the done
/// card's verdict line skips them: `lastNotice` in `src/lib/liveLine.ts`).
pub const REFUSED_NOTICE_PREFIX: &str = "refused · ";

/// The most of a refused call's hint the journal shows.
const REFUSED_HINT_CHARS: usize = 80;

/// The hint for one refused call: `tool_input.command`, else `file_path`,
/// else `path`, on one line, redacted by the secret guard, then cut to
/// [`REFUSED_HINT_CHARS`]. Empty when the input names none of them.
fn refused_hint(input: Option<&Value>, known: &[crate::secret_scan::KnownSecret]) -> String {
    let raw = ["command", "file_path", "path"]
        .iter()
        .find_map(|k| input.and_then(|i| i.get(*k)).and_then(Value::as_str).filter(|s| !s.trim().is_empty()))
        .unwrap_or_default();
    short_redacted_line(raw, known)
}

/// The calls in a result event's `permission_denials`, repeats of the same
/// tool and hint collapsed, in first-seen order. Anything but a list, and
/// any entry without a `tool_name`, reads as nothing. Pure.
pub fn refused_calls(denials: Option<&Value>, known: &[crate::secret_scan::KnownSecret]) -> Vec<RefusedCall> {
    let mut out: Vec<RefusedCall> = Vec::new();
    for d in denials.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let Some(tool) = d.get("tool_name").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()) else {
            continue;
        };
        let hint = refused_hint(d.get("tool_input"), known);
        match out.iter_mut().find(|c| c.tool == tool && c.hint == hint) {
            Some(c) => c.count += 1,
            None => out.push(RefusedCall { tool: tool.to_string(), hint, count: 1 }),
        }
    }
    out
}

/// How many calls were refused in all (repeats counted).
pub fn refused_total(calls: &[RefusedCall]) -> u32 {
    calls.iter().map(|c| c.count).sum()
}

/// The journal notice for one refused call: `refused · Bash · git push ×2`.
pub fn refused_notice(call: &RefusedCall) -> String {
    let mut s = format!("{REFUSED_NOTICE_PREFIX}{}", call.tool);
    if !call.hint.is_empty() {
        s.push_str(&format!(" · {}", call.hint));
    }
    if call.count > 1 {
        s.push_str(&format!(" ×{}", call.count));
    }
    s
}

/// What a finished writer stage hands the next stage about its refused
/// calls, appended to its artifact, so a review stage can check them.
/// Empty when nothing was refused.
pub fn refused_handoff(calls: &[RefusedCall]) -> String {
    if calls.is_empty() {
        return String::new();
    }
    let mut s = String::from(
        "\n\nClaude Code refused these tool calls during this stage, so they never ran — check whether the work still needs them:",
    );
    for c in calls {
        s.push_str(&format!("\n- {}", c.tool));
        if !c.hint.is_empty() {
            s.push_str(&format!(": {}", c.hint));
        }
        if c.count > 1 {
            s.push_str(&format!(" (×{})", c.count));
        }
    }
    s
}

/// The journal line a stage's refused calls add on a Claude Code older than
/// [`CLAUDE_WORKTREE_PATH_REFUSAL_FIX`]. Not a [`REFUSED_NOTICE_PREFIX`]
/// line, so a finished stage's card shows it as its verdict.
pub const WORKTREE_PATH_REFUSAL_NOTE: &str =
    "Claude Code 2.1.337 fixes worktree sessions refusing commands that name a path or branch like tests/eval. Update Claude Code.";

/// Whether one word of a shell command names a relative path or a branch
/// with a `/` (`tests/eval`, `feature/x`, `./run.sh`); for `--dir=a/b` or
/// `DIR=a/b`, what follows the `=`. Not an absolute or home path, a URL, a
/// redirection (`2>/dev/null`) or a variable.
fn names_slashed_path(word: &str) -> bool {
    static SLASHED: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"^[\w.@+-]+(?:/[\w.@+-]*)+$").expect("slashed path pattern")
    });
    let word = word.trim_matches(|c: char| matches!(c, '\'' | '"' | ';' | ',' | '(' | ')'));
    let word = word.split_once('=').map_or(word, |(_, v)| v.trim_matches(|c: char| c == '\'' || c == '"'));
    !word.starts_with('-') && SLASHED.is_match(word)
}

/// [`WORKTREE_PATH_REFUSAL_NOTE`] when Claude Code refused a Bash call whose
/// command names a relative path or branch with a `/` ([`names_slashed_path`])
/// and the known `cli_version` is older than [`CLAUDE_WORKTREE_PATH_REFUSAL_FIX`].
/// `None` otherwise, and always for an unknown version. Pure.
pub(crate) fn worktree_path_refusal_note(calls: &[RefusedCall], cli_version: Option<&str>) -> Option<&'static str> {
    let old = cli_version.is_some_and(|v| crate::agent_adapter::version_below(v, CLAUDE_WORKTREE_PATH_REFUSAL_FIX));
    let named = calls
        .iter()
        .any(|c| c.tool == "Bash" && c.hint.split_whitespace().any(names_slashed_path));
    (old && named).then_some(WORKTREE_PATH_REFUSAL_NOTE)
}

/// Free space for an unprivileged user on the volume holding `path`.
#[allow(clippy::unnecessary_cast)] // statvfs field widths differ between macOS and Linux
pub(crate) fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
}

/// `1.2 GB` / `340 MB` / `12 KB` — decimal units, as Finder shows them.
pub(crate) fn format_free_bytes(bytes: u64) -> String {
    const KB: f64 = 1e3;
    const MB: f64 = 1e6;
    const GB: f64 = 1e9;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else if b >= MB {
        format!("{:.0} MB", b / MB)
    } else {
        format!("{:.0} KB", b / KB)
    }
}

/// Append the worktree volume's free space to a [`SESSION_NOT_SAVED`]
/// outcome's error; any other outcome is returned unchanged (and `free` is
/// not called).
pub(crate) fn with_free_space(mut outcome: StageOutcome, free: impl FnOnce() -> Option<u64>) -> StageOutcome {
    if let Some(err) = outcome.error.as_mut().filter(|e| is_session_not_saved(e)) {
        if let Some(bytes) = free() {
            err.push_str(&format!("\n{} free on the worktree's volume", format_free_bytes(bytes)));
        }
    }
    outcome
}

/// The `--max-budget-usd` cap for a Claude stage: the stage's share of the
/// run's remaining budget (`spend_limit`, absent when unmetered — no budget,
/// or the director's conscious override), plus, for a `--resume`d stage, the
/// session's prior reported total — a resumed run reports the conversation's
/// whole total, so the cap must sit on top of what was already spent.
/// Only the headroom is rounded DOWN to cents (never above it, at least one
/// cent) before the prior total is added, so a resumed cap always sits at
/// least a cent above what the session already reported — flooring the sum
/// could land under it and stop the resumed run straight away.
pub fn cli_budget_cap(spend_limit: Option<f64>, resumed_prior_cost_usd: f64) -> Option<f64> {
    spend_limit
        .filter(|l| *l > 0.0)
        .map(|l| ((l * 100.0).floor() / 100.0).max(0.01) + resumed_prior_cost_usd.max(0.0))
}

/// `--max-budget-usd <cap>` with the cap (already floored by
/// [`cli_budget_cap`]) printed to the nearest cent. Empty without a cap.
pub fn max_budget_args(cap: Option<f64>) -> Vec<String> {
    match cap {
        Some(c) => vec!["--max-budget-usd".to_string(), format!("{c:.2}")],
        None => Vec::new(),
    }
}

/// Parse the headless `claude` `type:"result"` NDJSON event into a `StageOutcome`.
/// A non-zero exit OR `is_error: true` produces a Failed outcome. `stderr_text`
/// is appended to the failure message when the result itself gives no detail.
/// A [`BUDGET_STOP_SUBTYPE`] result is a budget stop, not a crash: it keeps
/// its spend and session (Resume continues it) and its error says so —
/// [`is_budget_stop`] tells the drive not to escalate it.
/// A `success` result with text but a non-zero exit is a finished stage whose
/// session could not be saved: Failed with a [`SESSION_NOT_SAVED`] error, the
/// artifact kept and no session id ([`is_session_not_saved`]).
/// A successful result whose stderr carries Claude Code's unsaved-transcript
/// warning (2.1.340+) stays done but loses its session id
/// ([`drop_unsaved_transcript`]); the live run also reads the warning from
/// the stream's `system` messages ([`transcript_not_saved_event`]).
/// A [`TOOL_DEFERRED`] or [`DEFERRED_TOOL_UNAVAILABLE`] `terminal_reason` is
/// read first, whatever the exit code and `is_error` say: Failed, the session
/// kept for Resume ([`is_tool_deferred`], [`is_deferred_tool_unavailable`]).
/// The turns the session ran (`num_turns`) go on `outcome.cli.turns`
/// whatever the outcome; a line without them leaves it `None`.
/// The calls Claude Code refused (`permission_denials`) go on
/// `outcome.cli.refused_calls` whatever the outcome; a `Done` writer stage
/// (diff or tests) also names them at the end of its artifact
/// ([`refused_handoff`]), so the next stage sees them.
/// Returns `Err` only when the line isn't parseable at all.
pub fn parse_cli_result(
    stdout: &str,
    exit_success: bool,
    artifact_kind: ArtifactKind,
    stderr_text: &str,
) -> AppResult<StageOutcome> {
    parse_cli_result_redacting(stdout, exit_success, artifact_kind, stderr_text, &[])
}

/// [`parse_cli_result`], with the refused calls' hints also redacted for
/// `known` (the credentials Octopush holds).
pub fn parse_cli_result_redacting(
    stdout: &str,
    exit_success: bool,
    artifact_kind: ArtifactKind,
    stderr_text: &str,
    known: &[crate::secret_scan::KnownSecret],
) -> AppResult<StageOutcome> {
    let parsed: CliResult = serde_json::from_str(stdout.trim()).map_err(|e| {
        let preview: String = stdout.chars().take(300).collect();
        AppError::Other(format!("could not parse claude output: {e}; got: {preview}"))
    })?;
    let refused = refused_calls(parsed.permission_denials.as_ref(), known);
    let outcome = outcome_of_result(&parsed, exit_success, artifact_kind, stderr_text, known);
    let mut outcome = drop_unsaved_transcript(outcome, transcript_not_saved_text(stderr_text));
    if matches!(outcome.status, StageStatus::Done) && outcome.artifact.refs_worktree {
        outcome.artifact.text.push_str(&refused_handoff(&refused));
    }
    outcome.cli.refused_calls = refused;
    outcome.cli.turns = parsed.num_turns.map(|n| u32::try_from(n).unwrap_or(u32::MAX));
    Ok(outcome)
}

/// The outcome of a parsed `result` event (see [`parse_cli_result`]).
fn outcome_of_result(
    parsed: &CliResult,
    exit_success: bool,
    artifact_kind: ArtifactKind,
    stderr_text: &str,
    known: &[crate::secret_scan::KnownSecret],
) -> StageOutcome {
    let bad_subtype = parsed.subtype.as_deref().filter(|st| *st != "success");
    let kind = artifact_kind;
    let refs_worktree = matches!(kind, ArtifactKind::Diff | ArtifactKind::Tests);

    // A hook-deferred tool call (Claude Code ≥ 2.1.319). Matched on the
    // machine-readable reason, before the success-shaped branches below: a
    // deferring run looks like a clean success with no text, and a resume
    // whose deferred tool is gone looks like a success that exited 1.
    let deferred = parsed
        .terminal_reason
        .as_deref()
        .filter(|r| *r == TOOL_DEFERRED || *r == DEFERRED_TOOL_UNAVAILABLE);
    if let Some(reason) = deferred {
        let call = parsed.deferred_tool_use.as_ref();
        let tool = deferred_call_preview(call.map_or("", |d| d.name.as_str()), call.and_then(|d| d.input.as_ref()), known);
        // The remedy (after the last ". ") holds no ". ": `haltCause` splits
        // the line there, and the call's hint may hold one.
        let copy = if reason == TOOL_DEFERRED {
            format!("A hook paused {tool} before it ran. Resume once it may run, or re-run the stage.")
        } else {
            format!(
                "The resumed session was waiting to run {tool}, which isn't available anymore. \
                 Reconnect it and resume, drop the call and continue, or re-run the stage fresh."
            )
        };
        let error = format!("{copy}\n{}", terminal_reason_marker(reason));
        let tail = stderr_tail(stderr_text, 10);
        let error = if tail.is_empty() { error } else { format!("{error}\n— stderr —\n{tail}") };
        return StageOutcome {
            cli: Default::default(),
            peer_spend: Vec::new(),
            artifact: StageArtifact {
                kind: ArtifactKind::Note,
                text: String::new(),
                payload: None,
                refs_worktree: false,
            },
            input_tokens: parsed.usage.input_tokens,
            output_tokens: parsed.usage.output_tokens,
            cache_read_tokens: parsed.usage.cache_read_input_tokens,
            cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
            cost_usd: parsed.total_cost_usd,
            status: StageStatus::Failed,
            tool_calls: vec![],
            error: Some(error),
            verdict: None,
            session_id: parsed.session_id.clone(),
            blocked: None,
            blocked_transcript: None,
        };
    }

    // Claude Code gave up because auto-compaction kept thrashing (#1455): the
    // fixed context left too little room. Its own halt, not a generic
    // failure: the session is kept for a Resume once the files are trimmed,
    // and the drive never escalates it ([`is_compaction_thrash`]). A budget
    // or max-turns stop keeps its own cause. The `result` text counts only
    // when the result itself is an error: a successful result is the agent's
    // own summary, which may quote the phrase, and one that exits non-zero is
    // the unsaved session below, whose artifact must survive.
    let result_failed = parsed.is_error || bad_subtype.is_some();
    let failed = result_failed || !exit_success;
    let own_stop = matches!(bad_subtype, Some(BUDGET_STOP_SUBTYPE) | Some("error_max_turns"));
    let result_text = if result_failed { parsed.result.as_str() } else { "" };
    if let Some(message) =
        thrash_source(result_text, parsed.errors.as_ref(), stderr_text).filter(|_| failed && !own_stop)
    {
        let files = thrash_files(message);
        let mut error = format!("{}\n{COMPACTION_THRASH}", compaction_thrash_line(&files));
        for f in &files {
            error.push_str(&format!("\nfile: {f}"));
        }
        let tail = stderr_tail(stderr_text, 10);
        let error = if tail.is_empty() { error } else { format!("{error}\n— stderr —\n{tail}") };
        return StageOutcome {
            cli: Default::default(),
            peer_spend: Vec::new(),
            artifact: StageArtifact {
                kind: ArtifactKind::Note,
                text: String::new(),
                payload: None,
                refs_worktree: false,
            },
            input_tokens: parsed.usage.input_tokens,
            output_tokens: parsed.usage.output_tokens,
            cache_read_tokens: parsed.usage.cache_read_input_tokens,
            cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
            cost_usd: parsed.total_cost_usd,
            status: StageStatus::Failed,
            tool_calls: vec![],
            error: Some(error),
            verdict: None,
            session_id: parsed.session_id.clone(),
            blocked: None,
            blocked_transcript: None,
        };
    }

    // The CLI finished the work and reported success, then exited non-zero:
    // since 2.1.317 that means it could not save its session (full disk or
    // quota). Fail with that cause, not the agent's own summary, and keep the
    // artifact so the director can review and accept the finished work. The
    // session is dropped: its transcript was never written, so `--resume`
    // would fail.
    if !exit_success
        && !parsed.is_error
        && parsed.subtype.as_deref() == Some("success")
        && !parsed.result.trim().is_empty()
    {
        let error = format!(
            "Claude Code finished the work but exited with an error — it {SESSION_NOT_SAVED} \
             (disk full or quota?). The changes are in the worktree; free space, then accept or re-run."
        );
        let tail = stderr_tail(stderr_text, 10);
        let error = if tail.is_empty() { error } else { format!("{error}\n— stderr —\n{tail}") };
        return StageOutcome {
            cli: Default::default(),
            peer_spend: Vec::new(),
            artifact: StageArtifact {
                kind,
                text: parsed.result.clone(),
                payload: None,
                refs_worktree,
            },
            input_tokens: parsed.usage.input_tokens,
            output_tokens: parsed.usage.output_tokens,
            cache_read_tokens: parsed.usage.cache_read_input_tokens,
            cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
            cost_usd: parsed.total_cost_usd,
            status: StageStatus::Failed,
            tool_calls: vec![],
            error: Some(error),
            verdict: None,
            session_id: None,
            blocked: None,
            blocked_transcript: None,
        };
    }

    // Claude Code refused to start because the stage's settings failed
    // validation (≥ 2.1.323): name the refused setting, not "stopped early
    // (error_during_execution)". The session never ran, so there is nothing
    // to resume. Never a budget stop or a max-turns stop, nor a session that
    // ran turns: those keep their own handling below.
    let ran_turns = parsed.num_turns.is_some_and(|n| n > 0);
    if (parsed.is_error || !exit_success) && !ran_turns && !own_stop {
        if let Some(line) =
            refused_setting(parsed.errors.as_ref(), stderr_text, parsed.startup_failure_reason.as_deref())
        {
            return StageOutcome {
                cli: Default::default(),
                peer_spend: Vec::new(),
                artifact: StageArtifact {
                    kind: ArtifactKind::Note,
                    text: String::new(),
                    payload: None,
                    refs_worktree: false,
                },
                input_tokens: parsed.usage.input_tokens,
                output_tokens: parsed.usage.output_tokens,
                cache_read_tokens: parsed.usage.cache_read_input_tokens,
                cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
                cost_usd: parsed.total_cost_usd,
                status: StageStatus::Failed,
                tool_calls: vec![],
                error: Some(settings_refused_error(&line, stderr_text)),
                verdict: None,
                session_id: None,
                blocked: None,
                blocked_transcript: None,
            };
        }
        // A skill or custom command in the prompt couldn't build its prompt
        // (exit 1 since 2.1.346, #1669): name it. No turn ran, so there is
        // no session to resume, and a stronger model meets the same skill.
        if let Some(f) = skill_prompt_failure(parsed.errors.as_ref(), &parsed.result, stderr_text) {
            return StageOutcome {
                cli: Default::default(),
                peer_spend: Vec::new(),
                artifact: StageArtifact {
                    kind: ArtifactKind::Note,
                    text: String::new(),
                    payload: None,
                    refs_worktree: false,
                },
                input_tokens: parsed.usage.input_tokens,
                output_tokens: parsed.usage.output_tokens,
                cache_read_tokens: parsed.usage.cache_read_input_tokens,
                cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
                cost_usd: parsed.total_cost_usd,
                status: StageStatus::Failed,
                tool_calls: vec![],
                error: Some(skill_prompt_failed_error(&f, stderr_text)),
                verdict: None,
                session_id: None,
                blocked: None,
                blocked_transcript: None,
            };
        }
    }

    if parsed.is_error || !exit_success || bad_subtype.is_some() {
        let error = match (bad_subtype, parsed.result.is_empty()) {
            (Some(BUDGET_STOP_SUBTYPE), _) => format!(
                "budget reached mid-stage — Claude Code stopped at the run's remaining budget \
                 ({BUDGET_STOP_SUBTYPE}, {} reported) — resume to continue within what is left of the budget, \
                 accept the partial work, or re-run",
                crate::token_engine::format_usd(parsed.total_cost_usd)
            ),
            (Some(st), true) => format!(
                "claude stopped early ({st}) — review the work journal, then resume or re-run"
            ),
            (Some(st), false) => format!("claude stopped early ({st}): {}", parsed.result),
            (None, true) => "claude exited with an error".to_string(),
            (None, false) => parsed.result.clone(),
        };
        let tail = stderr_tail(stderr_text, 10);
        let error = if tail.is_empty() { error } else { format!("{error}\n— stderr —\n{tail}") };
        return StageOutcome {
            cli: Default::default(),
            peer_spend: Vec::new(),
            artifact: StageArtifact {
                kind: ArtifactKind::Note,
                text: String::new(),
                payload: None,
                refs_worktree: false,
            },
            input_tokens: parsed.usage.input_tokens,
            output_tokens: parsed.usage.output_tokens,
            cache_read_tokens: parsed.usage.cache_read_input_tokens,
            cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
            cost_usd: parsed.total_cost_usd,
            status: StageStatus::Failed,
            tool_calls: vec![],
            error: Some(error),
            verdict: None,
            session_id: parsed.session_id.clone(),
            // `ask_director` is an API-substrate tool only; a CLI stage never blocks.
            blocked: None,
                blocked_transcript: None,
        };
    }

    StageOutcome {
        cli: Default::default(),
        peer_spend: Vec::new(),
        artifact: StageArtifact {
            kind,
            text: parsed.result.clone(),
            payload: None,
            refs_worktree,
        },
        input_tokens: parsed.usage.input_tokens,
        output_tokens: parsed.usage.output_tokens,
        cache_read_tokens: parsed.usage.cache_read_input_tokens,
        cache_creation_tokens: parsed.usage.cache_creation_input_tokens,
        cost_usd: parsed.total_cost_usd,
        status: StageStatus::Done,
        tool_calls: vec![],
        error: None,
        verdict: parse_verdict(&parsed.result),
        session_id: parsed.session_id.clone(),
        blocked: None,
                blocked_transcript: None,
    }
}

/// File-mutating Claude Code tools denied to a read-only (review) CLI stage.
/// The API substrate enforces read-only reviewers through its tool allowlist;
/// the CLI ran with `bypassPermissions` and nothing but a "Do not modify
/// files" prompt — a reviewer that "fixes" what it reviews corrupts the very
/// diff the gate then approves. `Bash` stays allowed (reviewers must run
/// builds/tests), so this is a guardrail, not a sandbox; the git writes are
/// denied separately ([`review_disallowed_tools`]).
pub const REVIEW_DISALLOWED_TOOLS: &str = "Write,Edit,MultiEdit,NotebookEdit";

/// Every MCP tool, of every server, denied to a read-only Claude stage
/// (#2044). The API substrate offers a reader only the tools a server marks
/// `readOnlyHint` (`runner::stage_mcp_offer`); Claude Code can't tell which
/// tools of the repo's `.mcp.json` or the user's servers only read, so none
/// is offered. Claude Code's permission docs: "`"mcp__*"` matches every MCP
/// tool across all servers", and such a deny holds "in every permission
/// mode, including `bypassPermissions`"
/// (<https://code.claude.com/docs/en/agent-sdk/permissions>).
/// `ReadMcpResourceTool` isn't an `mcp__` tool and stays, so resource reads
/// still work. A Claude stage chooses no MCP servers of its own yet (the
/// builder's field is off on CLI stages), so there are none to keep.
pub const MCP_TOOLS_DENY_RULE: &str = "mcp__*";

/// The journal's line at the start of a read-only Claude stage (#2044).
pub const READ_ONLY_MCP_OFF: &str =
    "MCP tools are off for this read-only Claude stage; Claude Code can't tell which ones only read.";

/// [`READ_ONLY_MCP_OFF`], naming the servers withheld when any is known
/// ([`withheld_mcp_servers`]). Pure.
pub fn read_only_mcp_notice(withheld: &[String]) -> String {
    if withheld.is_empty() {
        return READ_ONLY_MCP_OFF.to_string();
    }
    format!("{READ_ONLY_MCP_OFF} Withheld: {}.", withheld.join(", "))
}

/// The MCP servers a read-only Claude stage in `worktree` goes without: those
/// of the repo's `.mcp.json` (`repo_mcp`) and, from Claude Code's state file
/// (`claude_state`, `~/.claude.json`), the user's own and the ones it keeps
/// for this folder. Sorted, each once; a text that isn't JSON names none.
/// Servers a plugin brings aren't named, though they are withheld too. Pure.
pub fn withheld_mcp_servers(repo_mcp: &str, claude_state: &str, worktree: &str) -> Vec<String> {
    fn names(servers: Option<&Value>, out: &mut Vec<String>) {
        if let Some(Value::Object(m)) = servers {
            out.extend(m.keys().cloned());
        }
    }
    let parse = |text: &str| serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')).ok();
    let mut out = Vec::new();
    if let Some(repo) = parse(repo_mcp) {
        names(repo.get("mcpServers"), &mut out);
    }
    if let Some(state) = parse(claude_state) {
        names(state.get("mcpServers"), &mut out);
        let here = worktree.trim_end_matches('/');
        names(state.get("projects").and_then(|p| p.get(here)).and_then(|p| p.get("mcpServers")), &mut out);
    }
    out.sort();
    out.dedup();
    out
}

/// Claude Code's state file, which holds the user's MCP servers:
/// `.claude.json` in `config_dir` (the raw `CLAUDE_CONFIG_DIR`) when that is
/// an absolute path, else in `home`. Pure.
pub fn claude_state_path(config_dir: Option<&str>, home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    match config_dir.filter(|d| d.starts_with('/')) {
        Some(dir) => Some(std::path::Path::new(dir).join(".claude.json")),
        None => home.map(|h| h.join(".claude.json")),
    }
}

/// [`withheld_mcp_servers`] for `worktree` on this Mac, read-only; a file
/// that is missing or can't be read names none. Blocking.
pub fn withheld_mcp_servers_in(worktree: &std::path::Path) -> Vec<String> {
    let repo = std::fs::read_to_string(worktree.join(".mcp.json")).unwrap_or_default();
    let state = claude_state_path(stage_env_value("CLAUDE_CONFIG_DIR").as_deref(), dirs::home_dir().as_deref())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    withheld_mcp_servers(&repo, &state, &worktree.to_string_lossy())
}

/// Everything a read-only (review-kind worktree) Claude stage is denied:
/// [`REVIEW_DISALLOWED_TOOLS`] plus one `Bash(git <sub>:*)` rule per
/// [`GIT_WRITE_SUBCOMMANDS`](crate::orchestrator::read_only::GIT_WRITE_SUBCOMMANDS)
/// (#847: a Reproduce and a Verify stage each applied the change and
/// committed it), except `stash`, which gets
/// [`CLI_STASH_DENY_RULES`](crate::orchestrator::read_only::CLI_STASH_DENY_RULES)
/// so `git stash list`/`show` stay allowed. Deny rules hold under `bypassPermissions`. A command that
/// hides git behind `sh -c` or a script still gets through — the commit
/// notice is the backstop. Pure.
pub fn review_disallowed_tools() -> String {
    let mut s = String::from(REVIEW_DISALLOWED_TOOLS);
    for sub in crate::orchestrator::read_only::GIT_WRITE_SUBCOMMANDS {
        // Prefix rules: `Bash(git stash:*)` would deny `stash list`/`show`
        // too, so stash's write forms are listed one by one.
        if *sub == "stash" {
            for rule in crate::orchestrator::read_only::CLI_STASH_DENY_RULES {
                s.push(',');
                s.push_str(rule);
            }
            continue;
        }
        s.push_str(&format!(",Bash(git {sub}:*)"));
    }
    s
}

/// Claude Code's interactive question tool, denied to EVERY Claude CLI stage.
/// A headless `claude -p` stage has nobody to answer it (since 2.1.321 the CLI
/// refuses it there and the model guesses). With the tool gone, a question can
/// only come out in the final message, where [`detect_trailing_question`]
/// parks it for the director.
pub const ASK_USER_QUESTION_TOOL: &str = "AskUserQuestion";

/// Claude Code's worktree tools, denied to EVERY Claude CLI stage (#1002).
/// A stage's workspace is the Octopush-made worktree it was spawned in, and
/// Review, Collision radar and the diff snapshots all watch that path. With
/// `EnterWorktree` a stage could move its work to a worktree Octopush doesn't
/// track; before Claude Code 2.1.330, `ExitWorktree` could remove a worktree
/// another running session was working in, and Octopush runs several at once.
/// This denies the two tools only: Bash (`git worktree …`, `cd` elsewhere) is
/// not covered and stays unconfined outside a sandboxed mission.
pub const WORKTREE_TOOLS: &[&str] = &["EnterWorktree", "ExitWorktree"];

/// The one `--disallowedTools` value for a Claude CLI stage: the question
/// tool and the worktree tools, plus the review denial and every MCP tool
/// ([`MCP_TOOLS_DENY_RULE`]) on a read-only stage.
pub fn cli_disallowed_tools(read_only: bool) -> String {
    let mut tools: String = std::iter::once(ASK_USER_QUESTION_TOOL)
        .chain(WORKTREE_TOOLS.iter().copied())
        .collect::<Vec<_>>()
        .join(",");
    if read_only {
        tools.push(',');
        tools.push_str(&review_disallowed_tools());
        tools.push(',');
        tools.push_str(MCP_TOOLS_DENY_RULE);
    }
    tools
}

/// Inline `--settings` passed to EVERY Claude CLI stage (read-only ones too,
/// as defence in depth). Since Claude Code 2.1.314, Write/Edit/NotebookEdit
/// refuse paths outside the working directories in every permission mode,
/// `bypassPermissions` included — so a stage's file edits can't reach the main checkout,
/// a sibling workspace or `~/`. Needs Claude Code >= 2.1.314: older CLIs
/// ignore the unknown key, so the guard is off there. `Bash` is not covered
/// and stays unconfined unless the mission's `exec_isolation` is `sandbox`
/// (Seatbelt, see `sandbox.rs`). `worktree.baseRef: "head"` (#1668) makes a
/// subagent's worktree (`isolation: worktree`, or a brief that asks for
/// worktrees) branch from the stage's current HEAD, the crew's last commit,
/// instead of the repository's default branch; what the crew hasn't committed
/// isn't in it. Claude Code reads it since
/// [`CLAUDE_WORKTREE_BASE_REF_FLOOR`]. The argv goes
/// straight to `Command::args` with no shell, so the JSON needs no quoting.
pub const CLAUDE_STAGE_SETTINGS: &str =
    r#"{"permissions":{"blockWritesOutsideWorkingDirectories":true},"worktree":{"baseRef":"head"}}"#;

/// The oldest Claude Code that reads `worktree.baseRef`; below the tested
/// floor, so every CLI a stage runs on honours it.
pub const CLAUDE_WORKTREE_BASE_REF_FLOOR: &str = "2.1.133";

/// [`CLAUDE_STAGE_SETTINGS`] plus the read guard, for a Claude stage in a
/// mission whose own `exec_isolation` is `sandbox`: Read/Grep/Glob refuse
/// paths outside the working directories too, so an agent can't pull
/// `~/.ssh`, `~/.aws` or a sibling repo into its context. Claude Code also
/// asks before a Bash command it sees reading outside them, which a headless
/// stage refuses; reads it can't see still go through (the Seatbelt profile
/// only denies writes). The stage's build-cache root and its own temp dir
/// (`TMPDIR`, see `sandbox::prepare_with`) are added as working dirs
/// (`--add-dir`, [`sandbox_read_dir_args`]), so it can still read what it
/// writes there. The user-wide `$TMPDIR` is not: every app and stage writes
/// there, and Claude Code loads `.claude/skills`, agents and commands from an
/// `--add-dir` dir, so it would let anything plant skills into the stage.
/// Every other mission keeps the write guard only — a `readonly`
/// (review/probe) mission with `exec_isolation = "none"` too, though its
/// sandbox is forced on: its agents read dependency sources outside the
/// worktree.
pub const CLAUDE_SANDBOXED_STAGE_SETTINGS: &str =
    r#"{"permissions":{"blockWritesOutsideWorkingDirectories":true,"blockReadsOutsideWorkingDirectories":true},"worktree":{"baseRef":"head"}}"#;

/// The oldest Claude Code that honours `blockReadsOutsideWorkingDirectories`;
/// older CLIs ignore the key.
pub const CLAUDE_READ_GUARD_FLOOR: &str = "2.1.257";

/// When the mission's own `exec_choice` is `sandbox` (not the effective tier a
/// `readonly` mission forces on), swap a Claude stage's `--settings` value
/// (fresh or resumed argv) for [`CLAUDE_SANDBOXED_STAGE_SETTINGS`]. Returns
/// whether it did; Codex stages and other missions are left as they are. Pure.
pub fn confine_reads_in_sandbox(dialect: CliDialect, exec_choice: &str, args: &mut [String]) -> bool {
    if dialect != CliDialect::Claude || exec_choice != "sandbox" {
        return false;
    }
    match args.iter().position(|a| a == "--settings") {
        Some(i) if i + 1 < args.len() => {
            args[i + 1] = CLAUDE_SANDBOXED_STAGE_SETTINGS.to_string();
            true
        }
        _ => false,
    }
}

/// The launch line's note on a Claude stage the Seatbelt profile wraps
/// ([`turn_off_inner_sandbox`]).
pub const INNER_SANDBOX_OFF_LABEL: &str =
    "Claude Code's own Bash sandbox is off here: Octopush's sandbox confines this stage";

/// When the stage's effective `exec_isolation` is `sandbox` (the mission's
/// own choice, or a `readonly` mission's forced sandbox), merge
/// `"sandbox":{"enabled":false}` into a Claude stage's `--settings` value
/// (fresh or resumed argv), beside the permission guards. A user who turned
/// on Claude Code's Bash sandbox in `~/.claude/settings.json` would otherwise
/// bring it into the stage, where a nested sandbox can't start
/// (`sandbox::tests::seatbelt_refuses_a_nested_sandbox`) and, since 2.1.328,
/// the next sandboxed Bash command is refused "the sandbox is off for the
/// session".
/// `--settings` outranks the user's file, so Octopush's profile is the one
/// boundary. Returns whether it did; Codex stages and unsandboxed stages are
/// left as they are. Pure.
pub fn turn_off_inner_sandbox(dialect: CliDialect, exec_isolation: &str, args: &mut [String]) -> bool {
    if dialect != CliDialect::Claude || exec_isolation != "sandbox" {
        return false;
    }
    let Some(i) = args.iter().position(|a| a == "--settings").filter(|i| i + 1 < args.len()) else {
        return false;
    };
    let Ok(mut v) = serde_json::from_str::<Value>(&args[i + 1]) else {
        return false;
    };
    let Some(map) = v.as_object_mut() else {
        return false;
    };
    map.insert("sandbox".to_string(), serde_json::json!({ "enabled": false }));
    args[i + 1] = v.to_string();
    true
}

/// The first Claude Code release with `sandbox.network.allowLocalPorts`
/// (#1768): the localhost ports its own Bash sandbox lets a command connect
/// to on macOS. The settings reference doesn't list the key yet; its value
/// shape was recorded on 2.1.358 (`tests/fixtures/claude-code/2.1.358/`).
/// Before this release the key isn't one Claude Code knows.
pub const ALLOW_LOCAL_PORTS_FLOOR: &str = "2.1.352";

/// What [`open_workspace_ports`] did to a stage's `--settings`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalPorts {
    /// Nothing to do: a Codex stage, a stage the Seatbelt profile wraps
    /// (Claude Code's sandbox is off there), Claude Code's sandbox not on in
    /// the user's settings, or a workspace with no port block.
    NotNeeded,
    /// `sandbox.network.allowLocalPorts` now lists the block's ports.
    Opened(crate::workspace_ports::PortBlock),
    /// Claude Code is older than [`ALLOW_LOCAL_PORTS_FLOOR`], or its version
    /// is unknown: nothing changed, and the journal says so once.
    TooOld(crate::workspace_ports::PortBlock),
}

/// Whether Claude Code's own Bash sandbox is on for a stage, from the
/// settings documents that set it, highest precedence first: the first one
/// whose `sandbox.enabled` is a boolean decides; off when none is. Pure.
pub(crate) fn inner_sandbox_on(settings: &[Value]) -> bool {
    settings
        .iter()
        .find_map(|doc| doc.pointer("/sandbox/enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// The ports a workspace's block holds, as the whole numbers
/// `sandbox.network.allowLocalPorts` takes (an array of integers from 1 to
/// 65535; a range string or a single number makes Claude Code refuse the
/// whole settings value). Ports outside that range are left out. Pure.
pub fn allow_local_ports_value(block: crate::workspace_ports::PortBlock) -> Value {
    Value::Array(
        (0..block.count)
            .filter_map(|i| block.base.checked_add(i))
            .filter(|p| *p >= 1)
            .map(|p| Value::from(p as u64))
            .collect(),
    )
}

/// For a Claude stage outside Octopush's sandbox (effective `exec_isolation`
/// not `sandbox`) whose user turned Claude Code's own Bash sandbox on
/// (`sandbox_on`, [`inner_sandbox_on`]), merge
/// `"sandbox":{"network":{"allowLocalPorts":[…]}}` with the workspace's port
/// block into the `--settings` value (fresh or resumed argv), keeping any
/// `sandbox` keys already there. The stage's tests can then reach the dev
/// server its own workspace serves, and no other workspace's. Never sets
/// `allowLocalBinding`, which would open every port. Only from Claude Code
/// [`ALLOW_LOCAL_PORTS_FLOOR`] on (`cli_version`; an unknown version is not
/// trusted): older ones get nothing. Pure.
pub fn open_workspace_ports(
    dialect: CliDialect,
    exec_isolation: &str,
    sandbox_on: bool,
    cli_version: Option<&str>,
    ports: Option<crate::workspace_ports::PortBlock>,
    args: &mut [String],
) -> LocalPorts {
    let Some(block) = ports else { return LocalPorts::NotNeeded };
    if dialect != CliDialect::Claude || exec_isolation == "sandbox" || !sandbox_on {
        return LocalPorts::NotNeeded;
    }
    if !cli_version.is_some_and(|v| crate::agent_adapter::version_at_least(v, ALLOW_LOCAL_PORTS_FLOOR)) {
        return LocalPorts::TooOld(block);
    }
    let Some(i) = args.iter().position(|a| a == "--settings").filter(|i| i + 1 < args.len()) else {
        return LocalPorts::NotNeeded;
    };
    let Ok(mut v) = serde_json::from_str::<Value>(&args[i + 1]) else {
        return LocalPorts::NotNeeded;
    };
    let Some(map) = v.as_object_mut() else {
        return LocalPorts::NotNeeded;
    };
    let sandbox = map.entry("sandbox").or_insert_with(|| serde_json::json!({}));
    let Some(sandbox) = sandbox.as_object_mut() else {
        return LocalPorts::NotNeeded;
    };
    let network = sandbox.entry("network").or_insert_with(|| serde_json::json!({}));
    let Some(network) = network.as_object_mut() else {
        return LocalPorts::NotNeeded;
    };
    network.insert("allowLocalPorts".to_string(), allow_local_ports_value(block));
    args[i + 1] = v.to_string();
    LocalPorts::Opened(block)
}

/// The launch line's note on a stage whose Claude Code sandbox may reach its
/// workspace's ports ([`LocalPorts::Opened`]).
pub fn local_ports_label(block: crate::workspace_ports::PortBlock) -> String {
    format!(
        "Claude Code's own Bash sandbox may reach this workspace's ports {}–{}, and no other workspace's",
        block.base,
        block.base + block.count - 1
    )
}

/// The journal notice, once per stage, on a stage whose Claude Code is too
/// old to open its workspace's ports ([`LocalPorts::TooOld`]).
pub fn local_ports_too_old_notice(block: crate::workspace_ports::PortBlock) -> String {
    format!(
        "Claude Code's own Bash sandbox is on, and before Claude Code {ALLOW_LOCAL_PORTS_FLOOR} it can't let this \
         stage's commands reach this workspace's ports ({}–{}): its tests can't reach a server there. Update Claude Code.",
        block.base,
        block.base + block.count - 1
    )
}

/// The launch line's note on a Claude stage of a mission that ships nothing,
/// which runs behind the ship-nothing guard (`ship_guard`, #1275).
pub const SHIP_GUARD_LABEL: &str =
    "ship-nothing guard on: each tool call is checked by Octopush's hook, and skill shell commands are off";

/// The start of a Claude stage's error when its ship-nothing guard can't run.
pub const SHIP_GUARD_UNAVAILABLE: &str =
    "This run ships nothing, and the stage's ship-nothing guard can't run, so the stage didn't start";

/// The launch line's note on a Claude stage whose project turned skill shell
/// commands off ([`disable_skill_shell`]).
pub const SKILL_SHELL_OFF_LABEL: &str =
    "skill shell commands off for this project: skills and commands load without running them";

/// When the project turned on "Don't run skill shell commands in crews"
/// (#1188), merge `"disableSkillShellExecution":true` into a Claude stage's
/// `--settings` value (fresh or resumed argv), beside the guards. Claude Code
/// then puts a fixed placeholder where each `` !`…` `` or ```` ```! ```` block
/// of a skill or command would have run, for the repo's, the user's and
/// plugin skills alike. A settings key, not a `PreSkillShellCommand` hook:
/// before 2.1.332 a settings file naming that hook opens a dialog at start,
/// which no one answers under `-p`. Call it after [`confine_reads_in_sandbox`],
/// which replaces the value. Returns whether it did; Codex stages are left as
/// they are. Pure.
pub fn disable_skill_shell(dialect: CliDialect, off: bool, args: &mut [String]) -> bool {
    if dialect != CliDialect::Claude || !off {
        return false;
    }
    let Some(i) = args.iter().position(|a| a == "--settings").filter(|i| i + 1 < args.len()) else {
        return false;
    };
    let Ok(mut v) = serde_json::from_str::<Value>(&args[i + 1]) else {
        return false;
    };
    let Some(map) = v.as_object_mut() else {
        return false;
    };
    map.insert("disableSkillShellExecution".to_string(), Value::Bool(true));
    args[i + 1] = v.to_string();
    true
}

/// Keep `off` (what the user's own Claude Code settings had off when the run
/// began, #1822) off in a Claude stage's `--settings` value, fresh or resumed
/// argv: `"disableAllHooks":true`, `"disableSkillShellExecution":true`. The
/// stage's settings outrank the user's and the repo's files, so what the run
/// said won't run doesn't, whatever becomes of those files or of the
/// installed Claude Code meanwhile. Call it after
/// [`confine_reads_in_sandbox`], which replaces the value, and before
/// `ship_guard::guard_args`, which turns hooks on (the stage started only
/// because they are approved then, `launch::refuse_what_came_back`). `false`
/// when the argv can't take it, and then the stage mustn't start; Codex
/// stages load neither, and are left as they are. Pure.
pub fn pin_off(dialect: CliDialect, off: crate::repo_hooks::UserOff, args: &mut [String]) -> bool {
    if dialect != CliDialect::Claude || !off.any() {
        return true;
    }
    let Some(i) = args.iter().position(|a| a == "--settings").filter(|i| i + 1 < args.len()) else {
        return false;
    };
    let Ok(Value::Object(mut map)) = serde_json::from_str::<Value>(&args[i + 1]) else {
        return false;
    };
    let keys = [(off.hooks, crate::repo_hooks::HOOKS_OFF_KEY), (off.skill_shells, crate::repo_hooks::SKILL_SHELLS_OFF_KEY)];
    for (_, key) in keys.into_iter().filter(|(off, _)| *off) {
        map.insert(key.to_string(), Value::Bool(true));
    }
    args[i + 1] = Value::Object(map).to_string();
    true
}

/// The launch line's note on what [`pin_off`] keeps off in a stage.
pub fn pinned_off_label(off: crate::repo_hooks::UserOff) -> Option<&'static str> {
    match (off.hooks, off.skill_shells) {
        (true, true) => Some("hooks and skill shell commands off, as your own Claude Code settings had them when this run began"),
        (true, false) => Some("hooks off, as your own Claude Code settings had them when this run began"),
        (false, true) => Some("skill shell commands off, as your own Claude Code settings had them when this run began"),
        (false, false) => None,
    }
}

/// The error of a stage whose settings couldn't take [`pin_off`].
const PIN_OFF_UNAVAILABLE: &str = "This run keeps the repo's hooks or skill shell commands off, and this stage's Claude \
     Code settings couldn't take that, so the stage didn't start.";

/// The phrase Claude Code (≥ 2.1.328) puts in a sandboxed Bash command's
/// refusal when its own sandbox couldn't start, matched case-insensitively.
const INNER_SANDBOX_OFF_PHRASE: &str = "sandbox is off for the session";

/// The start of the error, and the done card's last notice, of a Claude
/// stage in which Claude Code refused a Bash command because its own sandbox
/// couldn't start ([`InnerSandboxWatch`]).
pub const INNER_SANDBOX_OFF: &str =
    "Claude Code's own Bash sandbox couldn't start, so it refused a Bash command (the sandbox is off for the session)";

/// Claude Code's "sandbox is off for the session" refusals in one stage's
/// stream. It watches only a stage the Seatbelt profile wraps (effective
/// `exec_isolation` `sandbox`, the same key as [`turn_off_inner_sandbox`]),
/// and counts only an `is_error` `tool_result` whose `tool_use_id` belongs to
/// a `Bash` `tool_use`: a Read, Grep or `cat` result quoting the phrase (this
/// repo's own docs and tests do) is not a refusal.
#[derive(Debug, Default)]
pub struct InnerSandboxWatch {
    watching: bool,
    /// Ids of the Bash calls opened so far whose result hasn't arrived.
    bash_open: Vec<String>,
    refused: bool,
    last_bash_refused: bool,
}

impl InnerSandboxWatch {
    pub fn for_stage(dialect: CliDialect, exec_isolation: &str) -> Self {
        Self { watching: dialect == CliDialect::Claude && exec_isolation == "sandbox", ..Self::default() }
    }

    pub fn observe(&mut self, v: &Value) {
        if !self.watching {
            return;
        }
        let kind = v.get("type").and_then(Value::as_str);
        let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array) else {
            return;
        };
        for b in blocks {
            match (kind, b.get("type").and_then(Value::as_str)) {
                (Some("assistant"), Some("tool_use")) => {
                    if b.get("name").and_then(Value::as_str) != Some("Bash") {
                        continue;
                    }
                    if let Some(id) = b.get("id").and_then(Value::as_str) {
                        self.bash_open.push(id.to_string());
                    }
                }
                (Some("user"), Some("tool_result")) => {
                    let Some(id) = b.get("tool_use_id").and_then(Value::as_str) else { continue };
                    let Some(at) = self.bash_open.iter().position(|o| o == id) else { continue };
                    self.bash_open.remove(at);
                    let refused = b.get("is_error").and_then(Value::as_bool) == Some(true)
                        && tool_result_text(b).to_ascii_lowercase().contains(INNER_SANDBOX_OFF_PHRASE);
                    self.refused |= refused;
                    self.last_bash_refused = refused;
                }
                _ => {}
            }
        }
    }

    /// Claude Code refused at least one Bash command: the done card's notice.
    pub fn refused(&self) -> bool {
        self.refused
    }

    /// The refusal is the last Bash result of the stage (which is also the
    /// case when every Bash result after the first refusal was refused), so
    /// it plausibly caused a failure: the error is named and not escalated.
    /// A later Bash command that ran means the failure has another cause.
    pub fn decisive(&self) -> bool {
        self.refused && self.last_bash_refused
    }
}

/// A `tool_result` block's text: its string content, or its text parts joined.
fn tool_result_text(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => {
            parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(" ")
        }
        _ => String::new(),
    }
}

/// True when a stage error is an [`INNER_SANDBOX_OFF`] failure: the drive
/// must not escalate it — a stronger model meets the same refusal.
pub fn is_inner_sandbox_off(error: &str) -> bool {
    error.starts_with(INNER_SANDBOX_OFF)
}

/// Name the inner-sandbox refusal on a failed stage it decided
/// ([`InnerSandboxWatch::decisive`]): its error starts with
/// [`INNER_SANDBOX_OFF`] instead of reading as a generic failure. Any other
/// outcome, or a stage where it wasn't decisive, is returned unchanged.
/// Pure.
pub fn name_inner_sandbox_off(mut outcome: StageOutcome, decisive: bool) -> StageOutcome {
    if decisive && matches!(outcome.status, StageStatus::Failed) {
        let err = outcome.error.take().unwrap_or_default();
        outcome.error = Some(if err.trim().is_empty() {
            INNER_SANDBOX_OFF.to_string()
        } else if is_inner_sandbox_off(&err) {
            err
        } else {
            format!("{INNER_SANDBOX_OFF}\n{err}")
        });
    }
    outcome
}

/// The [`CacheTenant`](crate::orchestrator::sandbox::CacheTenant) a sandboxed
/// CLI stage's cache root and temp dir are keyed by: the mission's own exec
/// choice and whether the stage is read-confined (the `bool`
/// [`confine_reads_in_sandbox`] returned). Pure.
pub fn cli_cache_tenant(exec_choice: &str, reads_confined: bool) -> crate::orchestrator::sandbox::CacheTenant<'_> {
    crate::orchestrator::sandbox::CacheTenant::Cli { exec_choice, reads_confined }
}

/// `--add-dir` flags for a read-confined Claude stage (`reads_confined`, see
/// [`confine_reads_in_sandbox`]): its build-cache root and own temp dir
/// (`dirs`, from `sandbox::prepare_with`), which `sandbox_cache_env` /
/// `TMPDIR` point npm, cargo & co. at. Both are keyed by workspace, write
/// roots, exec choice and read guard ([`cli_cache_tenant`]), which no
/// sandboxed launch of another kind can write: of those, only read-confined
/// Claude stages of the same workspace, access mode and exec choice can —
/// no Codex stage, no exec-`none` readonly stage, no TALK or API-substrate
/// `run_command`, and no Codex writer in Codex's own sandbox. That matters
/// most for a readonly mission, whose stages can't write the worktree: these
/// dirs would otherwise be the one place another sandboxed launch could plant `.claude/skills`, agents or commands
/// that Claude Code loads from an `--add-dir` dir. Without them the read
/// guard would refuse the stage's own temp files and redirected caches. One
/// flag per dir, blanks and repeats (trailing `/` ignored) dropped; nothing
/// when reads aren't confined. Pure.
pub fn sandbox_read_dir_args(reads_confined: bool, dirs: &[String]) -> Vec<String> {
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    if !reads_confined {
        return out;
    }
    for d in dirs {
        let t = d.trim();
        let t = if t.len() > 1 { t.trim_end_matches('/') } else { t };
        if t.is_empty() || seen.contains(&t) {
            continue;
        }
        seen.push(t);
        out.push("--add-dir".to_string());
        out.push(t.to_string());
    }
    out
}

/// The launch line's note when the read guard was asked for but the known
/// CLI is too old to honour it; `None` otherwise (an unknown version never
/// warns). Pure.
pub fn read_guard_label(reads_confined: bool, cli_version: Option<&str>) -> Option<String> {
    let v = cli_version.filter(|_| reads_confined)?;
    crate::agent_adapter::version_below(v, CLAUDE_READ_GUARD_FLOOR)
        .then(|| format!("file reads not confined (Claude Code {CLAUDE_READ_GUARD_FLOOR}+ needed)"))
}

/// Build the argv (after the program name) for a headless `claude -p` run.
/// The user prompt is supplied via stdin, not as an arg. We stream NDJSON
/// (`stream-json` requires `--verbose`) so the stage emits live progress and a
/// chatty/debug stdout can't break result parsing — each line is parsed
/// independently and non-JSON log lines are simply skipped. Every stage
/// carries [`CLAUDE_STAGE_SETTINGS`] and denies [`ASK_USER_QUESTION_TOOL`]
/// and the [`WORKTREE_TOOLS`];
/// `read_only` adds the review-stage tool denial (see [`cli_disallowed_tools`]).
pub fn build_cli_args(model: &str, system_prompt: &str, max_turns: i64, read_only: bool) -> Vec<String> {
    vec![
        "-p".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--model".to_string(),
        model.to_string(),
        "--append-system-prompt".to_string(),
        system_prompt.to_string(),
        "--permission-mode".to_string(),
        "bypassPermissions".to_string(),
        "--max-turns".to_string(),
        max_turns.max(1).to_string(),
        "--settings".to_string(),
        CLAUDE_STAGE_SETTINGS.to_string(),
        "--disallowedTools".to_string(),
        cli_disallowed_tools(read_only),
    ]
}

/// Argv for resuming an existing headless session: continue the same
/// conversation (`--resume <id>`) with a fresh turn budget. The continuation
/// nudge is supplied via stdin by the caller.
pub fn build_cli_args_resume(model: &str, session_id: &str, max_turns: i64, read_only: bool) -> Vec<String> {
    vec![
        "-p".to_string(),
        "--output-format".to_string(), "stream-json".to_string(),
        "--verbose".to_string(),
        "--model".to_string(), model.to_string(),
        "--resume".to_string(), session_id.to_string(),
        "--permission-mode".to_string(), "bypassPermissions".to_string(),
        "--max-turns".to_string(), max_turns.max(1).to_string(),
        // The resume path needs the guard too (2.1.314 fixed it for --resume).
        "--settings".to_string(), CLAUDE_STAGE_SETTINGS.to_string(),
        "--disallowedTools".to_string(), cli_disallowed_tools(read_only),
    ]
}

/// True if `v` is the terminal `type:"result"` NDJSON event (carries the final
/// text, cost, usage, and `is_error`). Parsed via [`parse_cli_result`].
pub fn is_result_event(v: &Value) -> bool {
    v.get("type").and_then(Value::as_str) == Some("result")
}

// ─── CLI dialects (B6) ────────────────────────────────────────────────────
//
// The `cli` substrate used to be hardcoded to Claude Code. A stage's MODEL now
// selects the CLI dialect: `claude-*` runs Claude Code exactly as before, and
// OpenAI-family ids (`gpt-*`, `o1/o3/o4*`, anything containing `codex`) run
// Codex CLI (`codex exec --json`). Deriving the dialect from the model —
// instead of the design note's `cli_dialect` column — needs no migration and
// no new builder control: the model picker the author already uses is the
// selector, and the builder's existing "CLI needs a matching model" warning
// covers the mismatch case. The enum keeps the seams (argv / resume /
// event-parse / result) in one place so an explicit per-stage override or a
// third dialect (Gemini CLI) can be added without touching the runner loop.

/// Which CLI runs a `cli`-substrate stage.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CliDialect {
    Claude,
    Codex,
}

/// What confines a Codex stage's own commands (Claude stages ignore this).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CodexWriteScope {
    /// Codex's own `workspace-write` sandbox with the network on: the
    /// worktree, Codex's temp dirs and the stage's own build-cache root
    /// ([`codex_writable_root_args`]). Codex keeps `<worktree>/.git` and the
    /// gitdir it resolves to read-only, and a linked worktree's objects and
    /// refs live in the common dir outside the worktree, so `git add`,
    /// `commit`, `stash`, `fetch` and `checkout -b` fail in every such stage.
    /// The git dirs are left out on purpose: Codex's writable roots can't deny
    /// a path inside a root, so granting `<common>/worktrees/<name>` would hand
    /// over its `commondir` and `config.worktree`, which repoint git at
    /// planted config and hooks. The worktree's own `.git` entry is also
    /// checked after the stage ([`guards_git_entry`]).
    Workspace,
    /// The mission runs sandboxed: Octopush's Seatbelt profile confines a
    /// writer, which bypasses Codex's own sandbox and has its own
    /// `CODEX_HOME` (`sandbox::prepare_codex_home`). Codex's sandbox can't
    /// run inside the profile: a nested `sandbox-exec` fails with
    /// `sandbox_apply: Operation not permitted` (pinned by
    /// `sandbox::tests::seatbelt_refuses_a_nested_sandbox`), so every command
    /// of a `--sandbox read-only` stage would fail. A read-only stage is
    /// refused here for now ([`codex_read_only_refusal`]).
    MissionSandbox,
}

/// The scope a Codex stage gets for the mission's `exec_isolation`:
/// Octopush's Seatbelt profile under `sandbox`, else Codex's own sandbox. Pure.
pub fn codex_write_scope(exec_isolation: &str) -> CodexWriteScope {
    if exec_isolation == "sandbox" {
        CodexWriteScope::MissionSandbox
    } else {
        CodexWriteScope::Workspace
    }
}

/// The stage failure, and the launcher's warning, for a read-only Codex
/// stage in a sandboxed mission (a readonly mission included).
pub const CODEX_READ_ONLY_SANDBOX_REFUSAL: &str =
    "A read-only Codex stage can't run in a sandboxed mission yet. Give this stage a Claude model.";

/// Why this stage is refused before anything is set up: a read-only Codex
/// stage in a sandboxed mission, where Codex's own `read-only` sandbox can't
/// nest inside Octopush's profile ([`CodexWriteScope::MissionSandbox`]).
/// Mirrors `lib/claudeCli.ts::codexReadOnlySandboxNote`. Pure.
pub fn codex_read_only_refusal(dialect: CliDialect, read_only: bool, scope: CodexWriteScope) -> Option<&'static str> {
    (dialect == CliDialect::Codex && read_only && scope == CodexWriteScope::MissionSandbox)
        .then_some(CODEX_READ_ONLY_SANDBOX_REFUSAL)
}

/// The `-c` override that adds `root` (the stage's build-cache root,
/// `sandbox::codex_build_cache`) to Codex's `workspace-write` writable roots.
/// The value is a TOML array; a JSON string array is one. Pure.
pub fn codex_writable_root_args(root: &str) -> Vec<String> {
    let list = serde_json::to_string(&[root]).unwrap_or_else(|_| "[]".to_string());
    vec!["-c".to_string(), format!("sandbox_workspace_write.writable_roots={list}")]
}

/// Whether the runner checks the worktree's `.git` entry around this stage
/// (`sandbox::GitEntry`): only for a Codex writer in Codex's own sandbox.
/// Codex already keeps `<worktree>/.git` and the gitdir it points to
/// read-only; the check is a second guard, so a changed pointer never
/// reaches the git commands Octopush runs after the stage. Pure.
pub fn guards_git_entry(dialect: CliDialect, read_only: bool, exec_isolation: &str) -> bool {
    dialect == CliDialect::Codex && !read_only && codex_write_scope(exec_isolation) == CodexWriteScope::Workspace
}

/// The journal notice for an Action role (one that may commit and push) on a
/// Codex writer in Codex's own sandbox, where git can't write `.git`. Pure.
pub fn codex_git_notice(
    dialect: CliDialect,
    read_only: bool,
    scope: CodexWriteScope,
    environment: crate::orchestrator::types::RoleEnvironment,
) -> Option<&'static str> {
    let action = environment == crate::orchestrator::types::RoleEnvironment::Action;
    (dialect == CliDialect::Codex && !read_only && scope == CodexWriteScope::Workspace && action).then_some(
        "Codex's sandbox keeps .git read-only, so this stage can't commit, stash or push. \
         Give this stage a Claude model.",
    )
}

/// Derive the dialect from the stage's model id. Unknown ids fall back to
/// Claude (the historical behavior — and `claude` is the CLI most likely to
/// be configured for a proxy model).
pub fn dialect_for_model(model: &str) -> CliDialect {
    let m = model.to_ascii_lowercase();
    if m.starts_with("gpt-")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.contains("codex")
    {
        CliDialect::Codex
    } else {
        CliDialect::Claude
    }
}

/// True when a stage's reasoning effort actually reaches the agent: always on
/// the API substrate; on the CLI for a dialect that takes an effort (Claude
/// Code's `--effort`, Codex's `-c model_reasoning_effort`, selected by
/// `model`). Escalation and the pre-run estimate key on this.
pub fn effort_applies(substrate: &str, model: &str) -> bool {
    match substrate {
        "api" => true,
        "cli" => match dialect_for_model(model) {
            // Codex gets an effort only on a model whose levels we know.
            CliDialect::Codex => codex_effort_levels(model).is_some_and(|l| !l.is_empty()),
            d => d.takes_effort(),
        },
        _ => false,
    }
}

/// The first Codex whose `codex exec` and `codex exec resume` list
/// `--effort <LEVEL>` (`tests/fixtures/codex/0.180.0/`). It warns that
/// `-c model_reasoning_effort` is deprecated in favour of the flag, and
/// 0.175.0–0.179.0 refuse the flag (`unexpected argument '--effort' found`).
pub const CODEX_EFFORT_FLAG_SINCE: &str = "0.180.0";

/// Whether a Codex stage passes its effort as `--effort`: only on a known
/// version from [`CODEX_EFFORT_FLAG_SINCE`]. An unknown version keeps the
/// `-c` override, which every recorded version accepts. Pure.
pub fn codex_takes_effort_flag(codex_version: Option<&str>) -> bool {
    codex_version.is_some_and(|v| crate::agent_adapter::version_at_least(v, CODEX_EFFORT_FLAG_SINCE))
}

/// The reasoning levels Codex advertises per model, from its bundled catalog
/// (`supported_reasoning_levels` in openai/codex
/// `codex-rs/models-manager/models.json`; the commit is in the file's
/// `source`). One table for both sides: `src/lib/codexEffortLevels.json`,
/// which `lib/claudeCli.ts` imports too. Codex sends the effort to the API
/// unchanged (`codex-rs/core/src/client.rs` `build_reasoning`), so a level the
/// model doesn't list can fail the stage.
const CODEX_EFFORT_LEVELS_JSON: &str = include_str!("../../../src/lib/codexEffortLevels.json");

fn codex_effort_table() -> &'static std::collections::HashMap<String, Vec<String>> {
    static TABLE: std::sync::OnceLock<std::collections::HashMap<String, Vec<String>>> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        #[derive(serde::Deserialize)]
        struct Catalog {
            models: std::collections::HashMap<String, Vec<String>>,
        }
        // Pinned by `codex_effort_table_parses_and_lists_only_codex_tokens`.
        serde_json::from_str::<Catalog>(CODEX_EFFORT_LEVELS_JSON)
            .map(|c| c.models)
            .unwrap_or_default()
    })
}

/// The levels Codex lists for `model`, or `None` for a model missing from its
/// catalog. An empty list = a non-reasoning model. Matched the way Codex finds
/// a model's info: case-insensitively, the longest catalog slug that prefixes
/// the id (so `gpt-5.5-2026-03-01` gets `gpt-5.5`'s levels), then once more
/// with one leading `namespace/` stripped (`openai/gpt-5.5`).
pub fn codex_effort_levels(model: &str) -> Option<&'static [String]> {
    let id = model.trim().to_ascii_lowercase();
    let longest_prefix = |id: &str| {
        codex_effort_table()
            .iter()
            .filter(|(slug, _)| id.starts_with(slug.as_str()))
            .max_by_key(|(slug, _)| slug.len())
            .map(|(_, levels)| levels.as_slice())
    };
    longest_prefix(&id).or_else(|| longest_prefix(id.split_once('/')?.1))
}

/// The level Codex gets for `effort` on `model`: the effort itself when the
/// model lists it, else the highest listed level below it (the lowest listed
/// one if none is below). `None` — pass no override, Codex keeps its default —
/// for an unknown or non-reasoning model.
pub fn codex_effort_level(model: &str, effort: crate::providers::Effort) -> Option<&'static str> {
    clamp_to_listed_levels(codex_effort_levels(model)?, effort)
}

/// [`codex_effort_level`]'s clamp on an explicit level list: `None` when the
/// list holds none of Octopush's levels (a non-reasoning model).
pub fn clamp_to_listed_levels(listed: &[String], effort: crate::providers::Effort) -> Option<&'static str> {
    use crate::providers::Effort;
    const ORDER: [Effort; 5] = [Effort::Low, Effort::Medium, Effort::High, Effort::Xhigh, Effort::Max];
    let supported: Vec<Effort> = ORDER.into_iter().filter(|e| listed.iter().any(|l| l == e.as_str())).collect();
    let rank = |e: Effort| ORDER.iter().position(|o| *o == e).unwrap_or(0);
    supported
        .iter()
        .rev()
        .find(|e| rank(**e) <= rank(effort))
        .or_else(|| supported.first())
        .map(|e| e.as_str())
}

impl CliDialect {
    pub fn binary(&self) -> &'static str {
        match self {
            CliDialect::Claude => "claude",
            CliDialect::Codex => "codex",
        }
    }

    /// Fresh-run argv. Codex has no `--append-system-prompt` or `--max-turns`
    /// equivalent: the system prompt rides stdin (see [`CliDialect::stdin_payload`])
    /// and the turn budget is bounded by the runner's idle/absolute timeouts.
    /// `read_only` maps to each CLI's native mechanism: Claude denies the edit
    /// tools; Codex runs in its own `read-only` sandbox (a read-only Codex
    /// stage in a sandboxed mission is refused before it gets here,
    /// [`codex_read_only_refusal`]). A Codex writer runs in its
    /// `workspace-write` sandbox, or bypasses it inside a sandboxed mission
    /// (see [`CodexWriteScope`]); either way it never stops for approval,
    /// which would hang a headless stage. The writer's settings are `-c`
    /// config overrides, the mechanism the effort already uses, not flags
    /// `codex exec` may not take: approval `never` and network on (Octopush's
    /// Seatbelt profile confines writes only, too). The runner adds the
    /// build-cache root to the writable roots ([`codex_writable_root_args`]).
    /// Codex runs in `workspace` (`-C`, the stage's worktree), named even
    /// though the process already starts there, so a resumed thread can't
    /// pick a saved directory instead (see [`CliDialect::resume_argv`]).
    /// Claude Code takes its directory from the process only.
    pub fn argv(
        &self,
        model: &str,
        system_prompt: &str,
        max_turns: i64,
        read_only: bool,
        scope: CodexWriteScope,
        workspace: &str,
    ) -> Vec<String> {
        match self {
            CliDialect::Claude => build_cli_args(model, system_prompt, max_turns, read_only),
            CliDialect::Codex => {
                let mut a = vec![
                    "exec".to_string(),
                    "--json".to_string(),
                    "--skip-git-repo-check".to_string(),
                    "-m".to_string(),
                    model.to_string(),
                    "-C".to_string(),
                    workspace.to_string(),
                ];
                match (read_only, scope) {
                    // Since 0.174.0 `codex exec` honors the configured
                    // approval policy, so a review pins it too rather than
                    // following the user's config.toml.
                    (true, _) => a.extend([
                        "--sandbox".to_string(),
                        "read-only".to_string(),
                        "-c".to_string(),
                        "approval_policy=\"never\"".to_string(),
                    ]),
                    (false, CodexWriteScope::Workspace) => a.extend([
                        "--sandbox".to_string(),
                        "workspace-write".to_string(),
                        "-c".to_string(),
                        "approval_policy=\"never\"".to_string(),
                        "-c".to_string(),
                        "sandbox_workspace_write.network_access=true".to_string(),
                    ]),
                    (false, CodexWriteScope::MissionSandbox) => {
                        a.push("--dangerously-bypass-approvals-and-sandbox".to_string())
                    }
                }
                // `-` = read the prompt from stdin.
                a.push("-".to_string());
                a
            }
        }
    }

    /// The launch line's sandbox label: Codex's own sandbox when it confines
    /// a writer stage; `None` otherwise.
    pub fn sandbox_label(&self, read_only: bool, scope: CodexWriteScope) -> Option<&'static str> {
        match (self, read_only, scope) {
            (CliDialect::Codex, false, CodexWriteScope::Workspace) => Some("workspace-write sandbox"),
            _ => None,
        }
    }

    /// The launch line's version label: `codex 0.169.0` on Codex when its
    /// version is known; `None` otherwise (Claude Code's version shows in
    /// its own notices).
    pub fn version_label(&self, codex_version: Option<&str>) -> Option<String> {
        match self {
            CliDialect::Codex => codex_version.map(|v| format!("codex {v}")),
            CliDialect::Claude => None,
        }
    }

    /// Resume argv, for dialects with a confirmed session-continuation
    /// contract. `None` ⇒ the runner falls back to a fresh run (worktree
    /// preserved, feedback in the prompt) — the already-graceful path.
    ///
    /// Codex: `codex exec <the fresh run's flags> resume <session_id> -`,
    /// pinned by the recorded `codex exec resume --help`
    /// (`tests/fixtures/codex/<version>/`). `resume` takes `SESSION_ID`,
    /// `PROMPT` (`-` = stdin), `-c`, `-m`, `--json` and
    /// `--skip-git-repo-check`, but not `-s/--sandbox` or `-C/--cd`, so every
    /// flag of the fresh argv stays in front of the subcommand, where
    /// `codex exec` reads them. Since 0.172.0 (openai/codex #62194) a resume
    /// restores the thread's saved sandbox permissions, working directory and
    /// workspace roots by default, and explicit overrides win. So nothing is
    /// left to the saved thread: `-C <workspace>` pins it to the stage's
    /// worktree, `--sandbox` (or the mission's bypass flag) and the
    /// `approval_policy` / network `-c` overrides pin its permissions (since
    /// 0.174.0 a resume also keeps the thread's saved approval policy, so
    /// read-only stages pin `approval_policy` as well), and
    /// the runner's writable-root `-c` override pins its extra root. A
    /// read-only review stays read-only and a writer keeps its
    /// `workspace-write` settings, on 0.169.0 (which already took this
    /// invocation's settings) and 0.172.0 alike. The effort and writable-root
    /// `-c` overrides go in before the trailing `-`
    /// ([`CliDialect::push_flags`]), which `resume` accepts too.
    pub fn resume_argv(
        &self,
        model: &str,
        session_id: &str,
        max_turns: i64,
        read_only: bool,
        scope: CodexWriteScope,
        workspace: &str,
    ) -> Option<Vec<String>> {
        match self {
            CliDialect::Claude => Some(build_cli_args_resume(model, session_id, max_turns, read_only)),
            CliDialect::Codex => {
                let mut a = self.argv(model, "", max_turns, read_only, scope, workspace);
                // The fresh argv ends with `-` (prompt on stdin); the resumed
                // one ends `resume <id> -`.
                if a.last().is_some_and(|x| x == "-") {
                    a.pop();
                }
                a.extend(["resume".to_string(), session_id.to_string(), "-".to_string()]);
                Some(a)
            }
        }
    }

    /// The prompt a resumed session gets. Claude: the director's answers (or
    /// a plain continue) with a fresh turn budget. Codex has no turn budget,
    /// and its resume also carries a reviewer's loop-back findings, so its
    /// nudge names the feedback as being about the session's own earlier work.
    pub fn resume_prompt(&self, feedback: Option<&str>) -> String {
        let fb = feedback.filter(|f| !f.trim().is_empty());
        match (self, fb) {
            (CliDialect::Claude, Some(fb)) => format!(
                "{fb}\n\nContinue the task from where you left off with these decisions. \
                 You have a fresh turn budget; finish the remaining work, then stop."
            ),
            (CliDialect::Claude, None) => "Continue the task from where you left off. You have a fresh turn budget; \
                     finish the remaining work, then stop."
                .to_string(),
            // Answered questions (an answered block's feedback, see
            // `format_blocker_feedback`) are decisions, not a critique of
            // the earlier work: they get their own wording.
            (CliDialect::Codex, Some(fb)) => match fb.strip_prefix(crate::orchestrator::BLOCKER_FEEDBACK_HEADER) {
                Some(answers) => format!(
                    "Your director answered your questions:\n{}\n\nProceed with these decisions and do not ask again \
                     unless a new blocking ambiguity arises. Pick up from where you left off, finish the remaining \
                     work, then end with your final message as before.",
                    answers.trim_end()
                ),
                None => format!(
                    "A reviewer sent your earlier work in this session back with these findings:\n\n{fb}\n\n\
                     Pick up from where you left off, act on the findings, then end with your final message as before."
                ),
            },
            (CliDialect::Codex, None) => "Continue the task from where you left off: finish the remaining work, \
                     then end with your final message as before."
                .to_string(),
        }
    }

    /// What a resumed session reads on stdin: [`DROP_DEFERRED_PROMPT`] when
    /// a Claude session's deferred call is dropped, else [`Self::resume_prompt`].
    pub fn resume_stdin(&self, feedback: Option<&str>, drop_deferred_call: bool) -> String {
        if drop_deferred_call && *self == CliDialect::Claude {
            DROP_DEFERRED_PROMPT.to_string()
        } else {
            self.resume_prompt(feedback)
        }
    }

    /// What is written to the child's stdin. Claude gets the user prompt (the
    /// system prompt rides `--append-system-prompt`); Codex gets both, joined —
    /// it has no separate system-prompt channel.
    pub fn stdin_payload(&self, system: &str, user: &str) -> String {
        match self {
            CliDialect::Claude => user.to_string(),
            CliDialect::Codex => format!("{system}\n\n---\n\n{user}"),
        }
    }

    /// Extra environment for the stage's CLI process. Claude: bound its own
    /// wait on background work to [`BG_WAIT_CEILING_MS`], below the runner's
    /// ([`BACKGROUND_WAIT_SECS`]), so the CLI's next turn or its own clean exit
    /// (EOF) comes before the runner stops it. Fast mode
    /// is off for stages (`CLAUDE_CODE_DISABLE_FAST_MODE`): a stage runs at the
    /// rate its model was routed for, not the doubled fast-mode rate. MCP tasks
    /// run inside their tool call (`CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND`):
    /// since 2.1.319, "when an MCP server runs a tool call as a task, Claude
    /// Code moves it to the background right away", and a stage settled on its
    /// `result` could otherwise hand on work that is still running. The
    /// changelog scopes that to the terminal, so this is a defensive pin; an
    /// older CLI ignores the unknown variable. Skills stay as the stage found
    /// them (`CLAUDE_CODE_PLUGIN_DIR_WATCH=0`): 2.1.321 "changed headless
    /// sessions to reload mods in `.claude/skills` when their files change",
    /// so a stage that writes (or is tricked into planting) a skill in the
    /// worktree it edits would change its own instructions mid-stage, and a
    /// reviewer would certify work done under other rules than it started
    /// with; an older CLI ignores this one too. Subagent progress summaries
    /// are off (`CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1`): 2.1.323
    /// "Added `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` (available since
    /// 2.1.318): set it to `1` to turn off subagent progress summaries and the
    /// requests that write them". Those requests are billed, and a stage reads
    /// none of them: the journal leaves `task_summary`-style system events
    /// out, and the pane shows tool calls and the result. An older CLI ignores
    /// the unknown variable. All are set on fresh and `--resume` runs alike,
    /// over any inherited value; Run-mode terminals never get them —
    /// backgrounding, skill reloads and progress summaries are theirs to keep,
    /// since a human is directing there.
    pub fn stage_env(&self) -> Vec<(&'static str, String)> {
        match self {
            CliDialect::Claude => vec![
                ("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", BG_WAIT_CEILING_MS.to_string()),
                ("CLAUDE_CODE_DISABLE_FAST_MODE", "1".to_string()),
                ("CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND", "1".to_string()),
                ("CLAUDE_CODE_PLUGIN_DIR_WATCH", "0".to_string()),
                ("CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES", "1".to_string()),
            ],
            CliDialect::Codex => Vec::new(),
        }
    }

    /// Settings › Privacy › "Quiet Claude Code in crews and Routines" (#703).
    /// With it on, a Claude Code stage gets
    /// `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. Claude Code's env-var
    /// reference: "Set to any non-empty value, such as `1`, to disable
    /// nonessential network traffic: auto-updates, telemetry, error
    /// reporting, … release notes, … and availability checks such as the fast
    /// mode check. … Also disables feature-flag fetching, which makes Remote
    /// Control and the other features that need feature-flag fetching
    /// unavailable." **Off ⇒ nothing is set or removed**: the docs say even
    /// `0` still disables the traffic, so an off toggle never writes a value,
    /// and a user's own export is left as they set it. Like [`Self::stage_env`]
    /// it takes no resume flag — fresh and `--resume` runs, in-process or in
    /// the detached worker, get the same. Codex has no equivalent; Run-mode
    /// terminals and Talk never get it.
    pub fn stage_quiet_env(&self, quiet: bool) -> Vec<(&'static str, String)> {
        match self {
            CliDialect::Claude if quiet => vec![(QUIET_TRAFFIC_ENV, "1".to_string())],
            _ => Vec::new(),
        }
    }

    /// True when the stage's reasoning effort reaches this CLI. Claude Code
    /// takes `--effort <level>` (low/medium/high/xhigh/max, the same tokens as
    /// [`crate::providers::Effort`]); Codex takes `--effort <level>` from
    /// 0.180.0, and the one-off config override
    /// `-c model_reasoning_effort="<level>"` before it; both beat its config file.
    pub fn takes_effort(&self) -> bool {
        matches!(self, CliDialect::Claude | CliDialect::Codex)
    }

    /// The level token this CLI gets for `effort` on `model`; `None` without
    /// an effort. Codex's levels vary by model, so it gets the level clamped
    /// to what the model lists in Codex's catalog ([`codex_effort_level`]),
    /// and nothing on a model missing from it or without reasoning. Claude
    /// Code clamps per model itself and gets the token unchanged.
    pub fn effort_level(&self, model: &str, effort: Option<crate::providers::Effort>) -> Option<&'static str> {
        let e = effort.filter(|_| self.takes_effort())?;
        match self {
            CliDialect::Codex => codex_effort_level(model, e),
            CliDialect::Claude => Some(e.as_str()),
        }
    }

    /// The journal line for a Codex stage whose effort is not passed because
    /// Codex's catalog doesn't list the model's levels (or lists none);
    /// `None` when the effort reaches the CLI, or there is none.
    pub fn unpassed_effort_notice(&self, model: &str, effort: Option<crate::providers::Effort>) -> Option<String> {
        let e = effort?;
        (*self == CliDialect::Codex && self.effort_level(model, Some(e)).is_none()).then(|| {
            format!(
                "This stage's {} effort is not passed to Codex: {model} {}, so it runs at Codex's default effort.",
                e.as_str(),
                if codex_effort_levels(model).is_some() {
                    "lists no reasoning levels in Codex's model catalog"
                } else {
                    "isn't in Octopush's copy of Codex's model catalog"
                }
            )
        })
    }

    /// [`CliDialect::effort_args_for`] when the Codex version isn't known.
    pub fn effort_args(&self, model: &str, effort: Option<crate::providers::Effort>) -> Vec<String> {
        self.effort_args_for(model, effort, None)
    }

    /// The effort flags for a stage with an effort — Claude Code's
    /// `--effort <level>`; Codex's `--effort <level>` from
    /// [`CODEX_EFFORT_FLAG_SINCE`], `-c model_reasoning_effort="<level>"` on
    /// an older or unknown `codex_version` (every version takes it) — empty
    /// otherwise (the CLI keeps its per-model default). See
    /// [`CliDialect::push_effort_args`] for where they go.
    pub fn effort_args_for(
        &self,
        model: &str,
        effort: Option<crate::providers::Effort>,
        codex_version: Option<&str>,
    ) -> Vec<String> {
        match (self, self.effort_level(model, effort)) {
            (CliDialect::Claude, Some(l)) => vec!["--effort".to_string(), l.to_string()],
            (CliDialect::Codex, Some(l)) if codex_takes_effort_flag(codex_version) => {
                vec!["--effort".to_string(), l.to_string()]
            }
            (CliDialect::Codex, Some(l)) => vec!["-c".to_string(), format!("model_reasoning_effort=\"{l}\"")],
            (_, None) => Vec::new(),
        }
    }

    /// Adds [`CliDialect::effort_args_for`] to a built argv: appended on
    /// Claude Code (fresh and resumed runs alike), and on Codex placed before
    /// the trailing `-` so the stdin-prompt marker stays the last argument
    /// (`codex exec resume` lists `--effort` and `-c` alike).
    pub fn push_effort_args(
        &self,
        args: &mut Vec<String>,
        model: &str,
        effort: Option<crate::providers::Effort>,
        codex_version: Option<&str>,
    ) {
        self.push_flags(args, self.effort_args_for(model, effort, codex_version));
    }

    /// Append `flags` to the argv, before Codex's trailing `-` (the prompt on
    /// stdin) so they stay flags.
    pub fn push_flags(&self, args: &mut Vec<String>, flags: Vec<String>) {
        let at = match self {
            CliDialect::Codex if args.last().is_some_and(|a| a == "-") => args.len() - 1,
            _ => args.len(),
        };
        let tail = args.split_off(at);
        args.extend(flags);
        args.extend(tail);
    }

    /// Inherited variables removed from the stage's CLI process. Claude Code
    /// lets `CLAUDE_CODE_EFFORT_LEVEL` beat `--effort`, so a value exported in
    /// the user's shell would silently override the stage's own setting — it
    /// is dropped when the stage passes an effort, and left alone otherwise.
    /// Codex has no such variable (its `-c` override already wins).
    pub fn stage_env_remove(&self, effort: Option<crate::providers::Effort>) -> Vec<&'static str> {
        if effort.is_some() && *self == CliDialect::Claude {
            vec!["CLAUDE_CODE_EFFORT_LEVEL"]
        } else {
            Vec::new()
        }
    }

    /// Effort environment for the stage's CLI process. Claude Code (2.1.317+)
    /// no longer carries `--effort` to subagents on another model, so the
    /// stage's level also rides `CLAUDE_CODE_SUBAGENT_EFFORT` (2.1.316+; an
    /// older CLI ignores the unknown variable). A subagent's own `effort`
    /// frontmatter still wins. Set over any inherited export, and only when
    /// the stage passes an effort — otherwise the CLI keeps its defaults.
    /// Codex has no environment equivalent.
    pub fn stage_effort_env(&self, effort: Option<crate::providers::Effort>) -> Vec<(&'static str, String)> {
        match effort {
            Some(e) if *self == CliDialect::Claude => vec![("CLAUDE_CODE_SUBAGENT_EFFORT", e.as_str().to_string())],
            _ => Vec::new(),
        }
    }

    fn not_found_message(&self) -> String {
        match self {
            CliDialect::Claude => "Claude Code CLI (`claude`) was not found. Octopush searched your PATH, \
                 login-shell PATH, and common install dirs (e.g. ~/.local/bin, /opt/homebrew/bin). \
                 Ensure `claude` is installed and on your shell's PATH."
                .to_string(),
            CliDialect::Codex => "Codex CLI (`codex`) was not found. Octopush searched your PATH, \
                 login-shell PATH, and common install dirs (e.g. ~/.local/bin, /opt/homebrew/bin). \
                 Install it (`npm i -g @openai/codex`) or switch this stage to a Claude model / the API substrate."
                .to_string(),
        }
    }
}

// ─── OpenAI spend limit (a Codex stage stopped by the account's limit) ─────
//
// Since Codex 0.172.0, a Responses error coded `api_key_spend_limit_exceeded`,
// `project_spend_limit_exceeded` or `organization_spend_limit_exceeded` is a
// spend-limit error that Codex never retries. `codex exec --json` carries
// only its message, once on `error` and again on `turn.failed`, so the
// message is the one field that names the limit. Only those exact messages
// match; any other error keeps the generic handling.

/// Which OpenAI API spend limit stopped a Codex stage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpendLimit {
    ApiKey,
    Project,
    Organization,
}

impl SpendLimit {
    const ALL: [SpendLimit; 3] = [SpendLimit::ApiKey, SpendLimit::Project, SpendLimit::Organization];

    /// The message Codex 0.172.0 streams for this limit.
    pub const fn codex_message(self) -> &'static str {
        match self {
            SpendLimit::ApiKey => "Your API key has reached its spend limit.",
            SpendLimit::Project => "Your API project has reached its spend limit.",
            SpendLimit::Organization => "Your API organization has reached its spend limit.",
        }
    }

    /// What the limit belongs to, in the halt's words.
    const fn owner(self) -> &'static str {
        match self {
            SpendLimit::ApiKey => "this API key",
            SpendLimit::Project => "this key's project",
            SpendLimit::Organization => "this key's organization",
        }
    }
}

/// The marker line in the error of a Codex stage an OpenAI spend limit
/// stopped. The drive never escalates such a stage ([`is_spend_limit`]).
pub const SPEND_LIMIT_MARKER: &str = "(spend_limit)";

/// True when a stage error is an OpenAI spend limit (see
/// [`build_codex_outcome`]): the drive must not escalate it, since a retry
/// on the same account meets the same limit.
pub fn is_spend_limit(error: &str) -> bool {
    error.lines().any(|l| l.trim() == SPEND_LIMIT_MARKER)
}

/// The spend limit a Codex error message names: exactly one of
/// [`SpendLimit::codex_message`], optionally followed by the ` (<details>)`
/// that `codex exec --json` appends when the error carries details. Anything
/// else, including a quota or rate-limit error, is `None`. Pure.
pub(crate) fn codex_spend_limit(message: &str) -> Option<SpendLimit> {
    let m = message.trim();
    SpendLimit::ALL.into_iter().find(|l| {
        m.strip_prefix(l.codex_message())
            .is_some_and(|rest| rest.is_empty() || (rest.starts_with(" (") && rest.ends_with(')')))
    })
}

/// The halt's first line for a spend limit, which the journal repeats.
pub fn spend_limit_message(limit: SpendLimit) -> String {
    format!("OpenAI spend limit reached for {}. Raise it in your OpenAI account, then retry.", limit.owner())
}

/// What a Codex stream has told us so far. Codex has no single terminal
/// `result` event — the outcome is assembled from the accumulated stream:
/// the LAST assistant message is the artifact, `turn.failed`/`error` mark
/// failure, and `thread.started` carries the session id.
#[derive(Clone, Debug, Default)]
pub(crate) struct CodexAccum {
    pub final_message: Option<String>,
    pub error: Option<String>,
    /// The OpenAI spend limit `error` names, when it names one
    /// ([`codex_spend_limit`]); set and cleared with it.
    pub spend_limit: Option<SpendLimit>,
    pub session_id: Option<String>,
    /// A `turn.started` with no `turn.completed` after it: Codex reports a
    /// turn's usage only on `turn.completed`, so this turn's tokens are unknown.
    pub turn_open: bool,
    /// The model did work: a `turn.started`, an `item.*` event, or a legacy
    /// agent `msg` (the legacy schema has no `turn.started`). A failure before
    /// any of these (a bad flag, no login at launch, an `error` before
    /// `turn.started`) provably spent nothing. A turn that started and then
    /// failed (a 401 or an unknown model) is flagged: the stream can't show
    /// whether it spent anything.
    pub activity: bool,
    /// What the stage's commands are read against for its evidence (#1483).
    pub scope: crate::orchestrator::evidence::Scope,
}

impl CodexAccum {
    /// True when the stage's spend can't be known from the stream: the last
    /// turn never completed, or the model did work and no usage event arrived.
    /// A stage that failed before any turn or model activity is not flagged.
    pub fn usage_unreported(&self, reported: &CliUsage) -> bool {
        self.turn_open || (self.activity && *reported == CliUsage::default())
    }
}

/// The journal's `tool` entry of a Codex command: a redacted hint, the
/// command's id (its `id` field: `item.id`, or `call_id` in the legacy
/// schema) and what its exit status can prove (#1483).
fn codex_command_entry(command: &Value, id: &str, scope: &crate::orchestrator::evidence::Scope) -> Value {
    use crate::orchestrator::evidence;
    let mut entry = serde_json::json!({ "kind": "tool", "tool": "run_command" });
    evidence::note_command(&mut entry, &evidence::command_text(command.get("command")), scope);
    if let Some(id) = command.get(id).and_then(Value::as_str) {
        entry["callId"] = serde_json::json!(id);
    }
    entry
}

/// Its `tool_result` entry, with how it ended (`evidence::note_exit`) only
/// when Codex gave the exit code: a command with none, or one it declined,
/// has no result to read.
fn codex_result_entry(command: &Value, id: &str, output: &str) -> Value {
    let status = command.get("status").and_then(Value::as_str).unwrap_or("");
    let stopped = matches!(status, "failed" | "declined");
    let exit = command.get("exit_code").and_then(Value::as_i64);
    let ok = exit.unwrap_or(0) == 0 && !stopped;
    let mut entry = serde_json::json!({ "kind": "tool_result", "ok": ok, "detail": crate::orchestrator::live::summarize(output) });
    match exit {
        _ if status == "declined" => entry["refused"] = serde_json::json!(true),
        // Exit 0 and a failed status say two things.
        Some(0) if stopped => {}
        Some(code) => crate::orchestrator::evidence::note_exit(&mut entry, code),
        None => {}
    }
    if let Some(id) = command.get(id).and_then(Value::as_str) {
        entry["callId"] = serde_json::json!(id);
    }
    crate::orchestrator::evidence::note_output(&mut entry, ok, output);
    entry
}

/// Fold one Codex NDJSON event into the accumulator and return any journal
/// entries it implies. Tolerant of BOTH Codex stream schemas — the modern
/// `{"type":"item.completed","item":{…}}` thread events and the older
/// `{"msg":{"type":"agent_message",…}}` experimental shape — because the CLI's
/// JSON contract has drifted across versions; unknown events are skipped, so a
/// schema surprise degrades to "no result" (an honest, recoverable failure),
/// never a crash.
pub(crate) fn codex_fold_event(accum: &mut CodexAccum, v: &Value) -> Vec<Value> {
    use serde_json::json;
    let mut entries = Vec::new();
    // ── Modern thread-event schema ──
    if let Some(t) = v.get("type").and_then(Value::as_str) {
        match t {
            "thread.started" => {
                if let Some(id) = v.get("thread_id").and_then(Value::as_str) {
                    accum.session_id = Some(id.to_string());
                }
            }
            "turn.started" => {
                accum.turn_open = true;
                accum.activity = true;
            }
            "turn.completed" => accum.turn_open = false,
            "turn.failed" | "error" => {
                let msg = v
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .or_else(|| v.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("codex reported an error");
                accum.error = Some(msg.to_string());
                match codex_spend_limit(msg) {
                    // Codex sends the limit on `error` and again on
                    // `turn.failed`: the journal names it once.
                    Some(limit) => {
                        if accum.spend_limit.is_none() {
                            entries.push(json!({ "kind": "notice", "text": spend_limit_message(limit) }));
                        }
                        accum.spend_limit = Some(limit);
                    }
                    None => entries.push(json!({ "kind": "notice", "text": format!("codex error — {msg}") })),
                }
            }
            "item.started" | "item.updated" | "item.completed" => {
                accum.activity = true;
                if let Some(item) = v.get("item") {
                    let itype = item
                        .get("item_type")
                        .or_else(|| item.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let completed = t == "item.completed";
                    match itype {
                        "assistant_message" | "agent_message" => {
                            if completed {
                                if let Some(text) = item.get("text").and_then(Value::as_str) {
                                    if !text.trim().is_empty() {
                                        accum.final_message = Some(text.to_string());
                                        // A message AFTER an error means the CLI
                                        // recovered (retried the turn) — a stale
                                        // sticky error must not outrank the
                                        // eventual real answer.
                                        accum.error = None;
                                        accum.spend_limit = None;
                                        entries.push(json!({ "kind": "text", "text": text.trim() }));
                                    }
                                }
                            }
                        }
                        "command_execution" => {
                            if t == "item.started" {
                                entries.push(codex_command_entry(item, "id", &accum.scope));
                            } else if completed {
                                let out = item
                                    .get("aggregated_output")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                entries.push(codex_result_entry(item, "id", out));
                            }
                        }
                        "file_change" => {
                            if completed {
                                let paths: Vec<&str> = item
                                    .get("changes")
                                    .and_then(Value::as_array)
                                    .map(|a| a.iter().filter_map(|c| c.get("path").and_then(Value::as_str)).collect())
                                    .unwrap_or_default();
                                let mut entry = json!({ "kind": "tool", "tool": "edit_file",
                                    "hint": crate::orchestrator::live::summarize(&paths.join(", ")) });
                                crate::orchestrator::evidence::note_files(&mut entry, &paths, &accum.scope);
                                // A patch that failed changed nothing, which its result says.
                                if matches!(item.get("status").and_then(Value::as_str), Some("failed" | "declined")) {
                                    let id = item.get("id").and_then(Value::as_str).unwrap_or("patch");
                                    entry["callId"] = json!(id);
                                    entries.push(entry);
                                    entries.push(json!({ "kind": "tool_result", "callId": id, "ok": false, "detail": "the patch failed" }));
                                } else {
                                    entries.push(entry);
                                }
                            }
                        }
                        "mcp_tool_call" | "web_search" => {
                            if completed {
                                entries.push(json!({ "kind": "tool", "tool": itype, "hint": "" }));
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        return entries;
    }
    // ── Legacy experimental schema ──
    if let Some(msg) = v.get("msg") {
        let mtype = msg.get("type").and_then(Value::as_str).unwrap_or("");
        if !matches!(mtype, "" | "session_configured" | "error") {
            accum.activity = true;
        }
        match mtype {
            "agent_message" => {
                if let Some(text) = msg.get("message").and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        accum.final_message = Some(text.to_string());
                        accum.error = None; // recovered — see the modern arm
                        entries.push(json!({ "kind": "text", "text": text.trim() }));
                    }
                }
            }
            "task_complete" => {
                if let Some(text) = msg.get("last_agent_message").and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        accum.final_message = Some(text.to_string());
                        accum.error = None; // recovered — see the modern arm
                    }
                }
            }
            "exec_command_begin" => entries.push(codex_command_entry(msg, "call_id", &accum.scope)),
            "exec_command_end" => entries.push(codex_result_entry(msg, "call_id", "")),
            "session_configured" => {
                if let Some(id) = msg.get("session_id").and_then(Value::as_str) {
                    accum.session_id = Some(id.to_string());
                }
            }
            "error" => {
                let m = msg.get("message").and_then(Value::as_str).unwrap_or("codex reported an error");
                accum.error = Some(m.to_string());
                entries.push(json!({ "kind": "notice", "text": format!("codex error — {m}") }));
            }
            _ => {}
        }
    }
    entries
}

/// Usage from a Codex stream event. Modern: `turn.completed` carries per-turn
/// usage (each event is a distinct key — `None` id ⇒ caller keys it uniquely).
/// Legacy: `token_count` events are cumulative, so they share the fixed key
/// `"token_count"` and latest-wins. Codex reports the FULL input including
/// cached and cache-written tokens (OpenAI-style), so both slices are split
/// out for pricing: `cached_input_tokens` at the cache-read rate and
/// `cache_write_input_tokens` (openai/codex `exec_events.rs` `Usage`,
/// `#[serde(default)]`, so older CLIs omit it) at the cache-write rate.
pub(crate) fn codex_usage_from_event(v: &Value) -> Option<(Option<String>, CliUsage)> {
    let (usage, key) = if v.get("type").and_then(Value::as_str) == Some("turn.completed") {
        (v.get("usage")?, None)
    } else if v.get("msg").and_then(|m| m.get("type")).and_then(Value::as_str) == Some("token_count")
    {
        (
            v.get("msg")?.get("info").and_then(|i| i.get("total_token_usage")).or_else(|| v.get("msg"))?,
            Some("token_count".to_string()),
        )
    } else {
        return None;
    };
    let g = |k: &str| usage.get(k).and_then(Value::as_u64).unwrap_or(0);
    let input = g("input_tokens");
    let cached = g("cached_input_tokens").min(input);
    let written = g("cache_write_input_tokens").min(input - cached);
    Some((
        key,
        CliUsage {
            input_tokens: input - cached - written,
            output_tokens: g("output_tokens"),
            cache_read_input_tokens: cached,
            cache_creation_input_tokens: written,
            cache_creation_1h_input_tokens: 0,
            fast: false,
            model: None,
            one_request: false,
        },
    ))
}

/// How Codex (0.176.0+) starts its stderr, exit 1 and before any JSON event,
/// when it has neither a sign-in nor an API key: ``Error: Not logged in. Run
/// `codex login` or set CODEX_API_KEY.`` (`tests/fixtures/codex/0.180.0/`).
const CODEX_NOT_LOGGED_IN: &str = "Error: Not logged in.";

/// The marker line in the error of a Codex stage that stopped because Codex
/// isn't signed in ([`is_codex_signed_out`]).
pub const CODEX_SIGNED_OUT: &str = "(halt: codex_signed_out)";

/// The first line of such a stop: what the journal and the run bar show.
pub const CODEX_SIGNED_OUT_LINE: &str = "Codex isn't signed in: run `codex login` or set CODEX_API_KEY, then re-run the stage.";

/// True when a stage error is a Codex stage stopped by a missing sign-in.
pub fn is_codex_signed_out(error: &str) -> bool {
    error.lines().any(|l| l == CODEX_SIGNED_OUT)
}

/// Whether Codex's stderr says it isn't signed in ([`CODEX_NOT_LOGGED_IN`]). Pure.
pub(crate) fn codex_not_logged_in(stderr: &str) -> bool {
    stderr.lines().any(|l| l.trim_start().starts_with(CODEX_NOT_LOGGED_IN))
}

/// Assemble a Codex stage outcome from the accumulated stream: the last
/// assistant message is the artifact; `turn.failed`/`error` (or a bad exit
/// with no message) is a failure, read as a missing sign-in when Codex's
/// stderr says so ([`CODEX_SIGNED_OUT_LINE`]). Usage is the deduped stream
/// sum, priced through the catalog (codex reports no USD).
pub(crate) fn build_codex_outcome(
    accum: &CodexAccum,
    usage: CliUsage,
    exit_success: bool,
    artifact_kind: ArtifactKind,
    model: &str,
    stderr_text: &str,
) -> StageOutcome {
    let cost = crate::orchestrator::cost::stage_cost(
        model,
        usage.input_tokens,
        usage.output_tokens,
        usage.cache_read_input_tokens,
        usage.cache_creation_input_tokens,
    );
    let failed = accum.error.is_some() || (!exit_success && accum.final_message.is_none());
    if failed {
        let mut error = match (accum.spend_limit, accum.error.as_deref()) {
            // The limit in plain words first, then the marker the drive reads
            // and Codex's own message.
            (Some(limit), Some(said)) => {
                format!("{}\n{SPEND_LIMIT_MARKER}\ncodex error — {said}", spend_limit_message(limit))
            }
            // Codex's own words follow in the stderr tail.
            (None, None) if codex_not_logged_in(stderr_text) => format!("{CODEX_SIGNED_OUT_LINE}\n{CODEX_SIGNED_OUT}"),
            _ => accum.error.clone().unwrap_or_else(|| "codex exited with an error".to_string()),
        };
        if let Some(m) = accum.final_message.as_deref().filter(|m| !m.trim().is_empty()) {
            error.push_str(&format!("\n— last message —\n{m}"));
        }
        let tail = stderr_tail(stderr_text, 10);
        if !tail.is_empty() {
            error.push_str(&format!("\n— stderr —\n{tail}"));
        }
        if accum.usage_unreported(&usage) {
            error.push_str(&format!("\n{USAGE_UNREPORTED}"));
        }
        let mut out = failed_stage(&error);
        out.input_tokens = usage.input_tokens;
        out.output_tokens = usage.output_tokens;
        out.cache_read_tokens = usage.cache_read_input_tokens;
        out.cache_creation_tokens = usage.cache_creation_input_tokens;
        out.cost_usd = cost;
        out.session_id = accum.session_id.clone();
        return out;
    }
    match accum.final_message.as_deref().filter(|m| !m.trim().is_empty()) {
        Some(text) => {
            let refs_worktree = matches!(artifact_kind, ArtifactKind::Diff | ArtifactKind::Tests);
            StageOutcome {
                cli: Default::default(),
                peer_spend: Vec::new(),
                artifact: StageArtifact {
                    kind: artifact_kind,
                    text: text.to_string(),
                    payload: None,
                    refs_worktree,
                },
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                cache_read_tokens: usage.cache_read_input_tokens,
                cache_creation_tokens: usage.cache_creation_input_tokens,
                cost_usd: cost,
                status: StageStatus::Done,
                tool_calls: vec![],
                error: None,
                verdict: parse_verdict(text),
                session_id: accum.session_id.clone(),
                blocked: None,
                blocked_transcript: None,
            }
        }
        None => {
            let mut error = format!(
                "codex produced no final message: {}",
                failure_detail(stderr_text, "the stream ended without an assistant message")
            );
            if accum.usage_unreported(&usage) {
                error.push_str(&format!("\n{USAGE_UNREPORTED}"));
            }
            let mut out = failed_stage(&error);
            out.input_tokens = usage.input_tokens;
            out.output_tokens = usage.output_tokens;
            out.cache_read_tokens = usage.cache_read_input_tokens;
            out.cache_creation_tokens = usage.cache_creation_input_tokens;
            out.cost_usd = cost;
            out.session_id = accum.session_id.clone();
            out
        }
    }
}

/// A tool call a Claude stream started and hasn't reported a result for yet.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct OpenTool {
    pub id: String,
    pub name: String,
    /// A Bash/PowerShell call's command: its first line, shortened.
    pub command: Option<String>,
}

impl OpenTool {
    /// A foreground command Claude Code may wait on for up to `BASH_MAX_TIMEOUT_MS`.
    fn is_command(&self) -> bool {
        matches!(self.name.as_str(), "Bash" | "PowerShell")
    }

    /// `Bash `npm test`` for a command, the bare tool name otherwise.
    pub(crate) fn label(&self) -> String {
        match &self.command {
            Some(c) => format!("{} `{c}`", self.name),
            None => self.name.clone(),
        }
    }
}

/// The tool calls still open in a Claude stream: each `tool_use` block of an
/// `assistant` event opens one, the `tool_result` with its id in a `user`
/// event closes it. A result for an id that never opened changes nothing.
#[derive(Debug, Default)]
pub(crate) struct OpenTools(Vec<OpenTool>);

impl OpenTools {
    pub(crate) fn observe(&mut self, v: &Value) {
        let kind = v.get("type").and_then(Value::as_str);
        let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array) else {
            return;
        };
        for b in blocks {
            match (kind, b.get("type").and_then(Value::as_str)) {
                (Some("assistant"), Some("tool_use")) => {
                    let Some(id) = b.get("id").and_then(Value::as_str) else { continue };
                    if self.0.iter().any(|t| t.id == id) {
                        continue;
                    }
                    let name = b.get("name").and_then(Value::as_str).unwrap_or("a tool").to_string();
                    let mut tool = OpenTool { id: id.to_string(), name, command: None };
                    if tool.is_command() {
                        tool.command = b.pointer("/input/command").and_then(Value::as_str).map(short_command);
                    }
                    self.0.push(tool);
                }
                (Some("user"), Some("tool_result")) => {
                    if let Some(id) = b.get("tool_use_id").and_then(Value::as_str) {
                        self.0.retain(|t| t.id != id);
                    }
                }
                _ => {}
            }
        }
    }

    /// True while a Bash/PowerShell call is open.
    pub(crate) fn command_open(&self) -> bool {
        self.0.iter().any(OpenTool::is_command)
    }

    /// The call a stall is blamed on: the latest open command, else the latest open tool.
    pub(crate) fn latest(&self) -> Option<&OpenTool> {
        self.0.iter().rev().find(|t| t.is_command()).or_else(|| self.0.last())
    }
}

/// A command's first non-empty line, at most 60 characters.
fn short_command(cmd: &str) -> String {
    let line = cmd.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let multi = cmd.trim().lines().count() > 1;
    if line.chars().count() > 60 {
        format!("{}…", line.chars().take(59).collect::<String>())
    } else if multi {
        format!("{line} …")
    } else {
        line.to_string()
    }
}

/// How long a Claude stage may stay silent while a Bash/PowerShell call is
/// open: the CLI's own command ceiling (`BASH_MAX_TIMEOUT_MS` from the stage
/// env, default 10 minutes; never below the plain idle window) plus a minute
/// for the result. An unreadable value counts as unset.
pub(crate) fn command_idle_window(bash_max_timeout_ms: Option<&str>) -> std::time::Duration {
    let ms = bash_max_timeout_ms
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .unwrap_or(BASH_MAX_TIMEOUT_DEFAULT_MS);
    std::time::Duration::from_millis(ms).max(std::time::Duration::from_secs(IDLE_TIMEOUT_SECS))
        + std::time::Duration::from_secs(COMMAND_RESULT_SLACK_SECS)
}

/// The env a sandboxed stage gets on top of the login shell's: the
/// prepared cache and temp-dir env and, for a Claude stage only,
/// `sandbox::claude_stage_env` (auto memory off, since the profile denies
/// it). An unsandboxed stage never goes through here. Pure.
pub(crate) fn sandboxed_stage_env(dialect: CliDialect, prepared: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut env = prepared;
    if dialect == CliDialect::Claude {
        env.extend(crate::orchestrator::sandbox::claude_stage_env());
    }
    env
}

/// Prepare a sandboxed Codex stage's own `CODEX_HOME`
/// (`sandbox::prepare_codex_home`), off the async runtime: the user's Codex
/// home is `CODEX_HOME` as the stage would see it (login shell, then the
/// app's env), else `~/.codex`, and `CODEX_API_KEY` counts when the stage
/// would inherit it. The error is the stage's failure message
/// ([`codex_home_failure`]).
async fn prepare_codex_stage_home(
    scope: &str,
    write_roots: &[String],
    exec_choice: &str,
    reads_confined: bool,
) -> Result<crate::orchestrator::sandbox::CodexHome, String> {
    use crate::orchestrator::sandbox::{prepare_codex_home, CodexHomeError};
    let (scope, roots, choice) = (scope.to_string(), write_roots.to_vec(), exec_choice.to_string());
    let joined = tokio::task::spawn_blocking(move || {
        let user_home = crate::codex_trust::codex_home()
            .ok_or_else(|| CodexHomeError::Setup("no home directory to find your Codex config in".into()))?;
        let env_key = stage_env_value("CODEX_API_KEY").is_some_and(|v| !v.trim().is_empty());
        prepare_codex_home(&scope, &roots, cli_cache_tenant(&choice, reads_confined), &user_home, env_key)
    })
    .await;
    match joined {
        Ok(Ok(home)) => Ok(home),
        Ok(Err(e)) => Err(codex_home_failure(&e)),
        Err(e) => Err(codex_home_failure(&CodexHomeError::Setup(e.to_string()))),
    }
}

/// The stage failure for a Codex home that couldn't be prepared: the
/// sign-in preflight's own message (e.g. "Open Codex once to refresh
/// sign-in"), or the sandbox's fail-closed line. Pure.
pub fn codex_home_failure(e: &crate::orchestrator::sandbox::CodexHomeError) -> String {
    use crate::orchestrator::sandbox::CodexHomeError;
    match e {
        CodexHomeError::SignIn(msg) => (*msg).to_string(),
        CodexHomeError::Setup(why) => {
            format!("Sandbox setup failed — refusing to run the stage without the requested isolation: {why}")
        }
    }
}

/// The variable "Quiet Claude Code in crews and Routines" sets (#703). Shared
/// with the Routines runner, which exports it to a Routine's own commands.
pub const QUIET_TRAFFIC_ENV: &str = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";

/// Claude Code's knob for a model's context window. 2.1.325: "Changed
/// `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to also set the context window of
/// unrecognized model IDs that start with `claude-`, such as a gateway's
/// `claude-sonnet-latest`".
pub const MAX_CONTEXT_TOKENS_ENV: &str = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";
/// Claude Code's switch back to a 200K window. 2.1.323: "Changed the context
/// window assumed for a model ID that Claude Code doesn't recognize from 200K
/// to 1M; use `/autocompact` to compact earlier, or
/// `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` to keep 200K".
pub const DISABLE_1M_CONTEXT_ENV: &str = "CLAUDE_CODE_DISABLE_1M_CONTEXT";
/// The window Claude Code (2.1.323+) assumes for a model id it doesn't know.
const UNRECOGNIZED_MODEL_CONTEXT: u64 = 1_000_000;
/// The window [`DISABLE_1M_CONTEXT_ENV`] keeps.
const KEPT_CONTEXT_WITHOUT_1M: u64 = 200_000;
/// The first Claude Code that applies [`MAX_CONTEXT_TOKENS_ENV`] to an
/// unrecognized id starting with `claude-` (2.1.325). That entry says the
/// variable "also" covers those ids, so ids that don't start with `claude-`
/// already honoured it before 2.1.325.
pub const CLAUDE_PREFIXED_MAX_CONTEXT_FLOOR: &str = "2.1.325";

/// The context-window variables a Claude stage on `model` gets, so Claude
/// Code compacts before a smaller gateway window fills instead of assuming
/// 1M. 2.1.323: "sessions on other vendors' models with a smaller window:
/// once full, they can fail every turn until `/clear`, so set
/// `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` before they fill" — and a headless
/// stage can't `/clear`. Pure:
/// - a built-in Anthropic catalog id (`builtin`, decided on the normalized
///   id, [`is_builtin_claude_model`]), or a model whose window is unknown
///   (`max_context` `None`/0) or at least 1M, gets nothing;
/// - any other model gets [`MAX_CONTEXT_TOKENS_ENV`] set to its window.
///   [`DISABLE_1M_CONTEXT_ENV`] is never used for an id that doesn't start
///   with `claude-`: it is process-wide, so it would also cap a subagent on
///   a builtin 1M model, and such ids honour the max-tokens variable anyway;
/// - an id starting with `claude-` on a Claude Code below
///   [`CLAUDE_PREFIXED_MAX_CONTEXT_FLOOR`] (or an unknown version,
///   `cli_version` `None`) ignores that variable, so at a window ≤ 200K it
///   also gets [`DISABLE_1M_CONTEXT_ENV`]`=1`, which keeps 200K. A window
///   below 200K can't be expressed there (2.1.323–324);
/// - a variable `user_set` reports (the user's own export) is never
///   overridden.
pub(crate) fn context_window_env(
    model: &str,
    builtin: bool,
    max_context: Option<u64>,
    cli_version: Option<&str>,
    user_set: impl Fn(&str) -> bool,
) -> Vec<(&'static str, String)> {
    let Some(window) = max_context.filter(|w| *w > 0 && *w < UNRECOGNIZED_MODEL_CONTEXT) else {
        return Vec::new();
    };
    if builtin {
        return Vec::new();
    }
    let mut picks = vec![(MAX_CONTEXT_TOKENS_ENV, window.to_string())];
    let claude_prefixed = model.trim().to_ascii_lowercase().starts_with("claude-");
    let old_cli = cli_version.is_none_or(|v| crate::agent_adapter::version_below(v, CLAUDE_PREFIXED_MAX_CONTEXT_FLOOR));
    if claude_prefixed && old_cli && window <= KEPT_CONTEXT_WITHOUT_1M {
        picks.push((DISABLE_1M_CONTEXT_ENV, "1".to_string()));
    }
    picks.into_iter().filter(|(k, _)| !user_set(k)).collect()
}

/// Whether Claude Code knows `model` and its window: its normalized id
/// ([`crate::token_engine::normalize_model_id`], so `bedrock/claude-haiku-4-5`
/// and `us.anthropic.claude-sonnet-5-v1:0` count) is a builtin Anthropic
/// catalog id.
pub(crate) fn is_builtin_claude_model(model: &str) -> bool {
    is_builtin_claude_id(&crate::token_engine::normalize_model_id(model))
}

/// Claude Code's switch for its shorter system prompt. 2.1.330: "Changed
/// unrecognized model names containing \"sonnet\" or \"haiku\" to use the
/// shorter system prompt, like other unrecognized names;
/// `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` gives every model the full one".
pub const SIMPLE_SYSTEM_PROMPT_ENV: &str = "CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT";

/// The system-prompt variable a Claude stage on `model` gets, so a Claude
/// model under a gateway's name keeps the full prompt Claude Code's tools
/// were tuned for. Pure:
/// - `model` normalizes ([`crate::token_engine::normalize_model_id`], the
///   pricing engine's) to an id `known` reports (the builtin Anthropic
///   catalog), and the string Claude Code sees isn't that canonical id (a
///   `[1m]` suffix or a dated snapshot still counts as canonical):
///   [`SIMPLE_SYSTEM_PROMPT_ENV`]`=0`;
/// - a canonical id, and any model that isn't a known Claude model (a local
///   or Ollama model keeps the short prompt), get nothing;
/// - the user's own export (`user_set`) is never overridden.
pub(crate) fn system_prompt_env(
    model: &str,
    known: impl Fn(&str) -> bool,
    user_set: impl Fn(&str) -> bool,
) -> Vec<(&'static str, String)> {
    let id = crate::token_engine::normalize_model_id(model);
    if !known(&id) || is_canonical_claude_id(model, &id) || user_set(SIMPLE_SYSTEM_PROMPT_ENV) {
        return Vec::new();
    }
    vec![(SIMPLE_SYSTEM_PROMPT_ENV, "0".to_string())]
}

/// Whether `model` is spelled the way Claude Code knows `id`: exactly, or
/// with a `[…]` capability suffix or a `-YYYYMMDD` snapshot.
fn is_canonical_claude_id(model: &str, id: &str) -> bool {
    let m = model.trim();
    let m = m.find('[').map_or(m, |i| &m[..i]);
    m == id
        || m.strip_prefix(id).is_some_and(|rest| {
            rest.len() == 9 && rest.starts_with('-') && rest[1..].bytes().all(|c| c.is_ascii_digit())
        })
}

/// [`system_prompt_env`] for a stage's model: known per the builtin
/// Anthropic catalog, a user's export read the way the CLI process will see
/// it ([`stage_env_value`]). Codex: nothing.
fn stage_system_prompt_env(dialect: CliDialect, model: &str) -> Vec<(&'static str, String)> {
    if dialect != CliDialect::Claude {
        return Vec::new();
    }
    system_prompt_env(model, is_builtin_claude_id, |k| stage_env_value(k).is_some())
}

/// Whether `id` (already normalized) is a builtin Anthropic catalog id.
fn is_builtin_claude_id(id: &str) -> bool {
    crate::provider_router::builtin_providers()
        .get("anthropic")
        .is_some_and(|p| p.models.iter().any(|m| m.id == id))
}

/// Whether a Claude stage on `model` runs a gateway's model: neither a
/// built-in Anthropic id ([`is_builtin_claude_model`]) nor a Claude Code alias
/// (`sonnet`, `opusplan`, `default`…), which Claude Code resolves to one.
pub(crate) fn is_gateway_model(model: &str) -> bool {
    let m = crate::token_engine::normalize_model_id(&model.trim().to_ascii_lowercase());
    let alias = matches!(m.as_str(), "default" | "best" | "opusplan" | "sonnet" | "opus" | "haiku" | "fable" | "mythos");
    !alias && !is_builtin_claude_model(model)
}

/// [`claude_uncompressed_replies_env`] for a stage. Codex: nothing.
fn stage_uncompressed_replies_env(dialect: CliDialect, model: &str, cli_version: Option<&str>) -> Vec<(&'static str, String)> {
    if dialect != CliDialect::Claude {
        return Vec::new();
    }
    claude_uncompressed_replies_env(model, cli_version)
}

/// The launch line's note when the stage asked for uncompressed replies
/// ([`stage_uncompressed_replies_env`]), so the run journal records it.
pub(crate) fn uncompressed_replies_label(dialect: CliDialect, model: &str, cli_version: Option<&str>) -> Option<&'static str> {
    (!stage_uncompressed_replies_env(dialect, model, cli_version).is_empty()).then_some(UNCOMPRESSED_REPLIES_LABEL)
}

/// The launch line's note when the stage keeps Claude Code's full prompt
/// under a gateway name ([`stage_system_prompt_env`]).
fn system_prompt_label(dialect: CliDialect, model: &str) -> Option<&'static str> {
    (!stage_system_prompt_env(dialect, model).is_empty()).then_some("full Claude Code prompt (gateway name)")
}

/// Claude Code's switch for uncompressed model replies. 2.1.331: "Added
/// `CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION` to ask for uncompressed model
/// responses behind a proxy".
pub const DISABLE_RESPONSE_COMPRESSION_ENV: &str = "CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION";
/// The first Claude Code that reads [`DISABLE_RESPONSE_COMPRESSION_ENV`].
/// Mirrored by `UNCOMPRESSED_REPLIES_FLOOR` in `src/lib/uncompressedReplies.ts`.
pub const RESPONSE_COMPRESSION_FLOOR: &str = "2.1.331";
/// The launch line's note when a stage asked for uncompressed replies.
pub const UNCOMPRESSED_REPLIES_LABEL: &str = "uncompressed replies";

/// The variable a Claude CLI stage or Run session on `model` gets when its
/// provider asks for uncompressed replies (#1363). Pure:
/// - the provider is the one `router` resolves `model` to
///   ([`crate::provider_router::ProviderRouter::find_model`]); a Claude Code
///   alias (`sonnet`, `opusplan`…, not [`is_gateway_model`]) the catalog
///   doesn't list goes to the builtin `anthropic`;
/// - it must ask and be able to ([`crate::provider_router::asks_uncompressed_replies`],
///   `base_url` reading Settings › Models' base URL override by provider);
/// - only a KNOWN Claude Code at or above [`RESPONSE_COMPRESSION_FLOOR`]: an
///   older or unknown one gets nothing (Settings › Models says why);
/// - the user's own export (`user_set`) is never overridden.
pub(crate) fn uncompressed_replies_env(
    router: &crate::provider_router::ProviderRouter,
    model: &str,
    cli_version: Option<&str>,
    base_url: impl Fn(&str) -> Option<String>,
    user_set: impl Fn(&str) -> bool,
) -> Vec<(&'static str, String)> {
    let provider = router
        .find_model(model)
        .map(|(p, _)| p)
        .or_else(|| if is_gateway_model(model) { None } else { router.provider("anthropic") });
    let asks = provider.is_some_and(|p| crate::provider_router::asks_uncompressed_replies(p, base_url(p.name.as_str()).as_deref()));
    let supported = cli_version
        .and_then(crate::agent_adapter::parse_claude_version)
        .is_some_and(|v| !crate::agent_adapter::version_below(&v, RESPONSE_COMPRESSION_FLOOR));
    if !asks || !supported || user_set(DISABLE_RESPONSE_COMPRESSION_ENV) {
        return Vec::new();
    }
    vec![(DISABLE_RESPONSE_COMPRESSION_ENV, "1".to_string())]
}

/// [`uncompressed_replies_env`] against the catalog on disk, the saved base
/// URL overrides and a user's export as the CLI process will see it
/// ([`stage_env_value`]). Only a model Claude Code runs; Codex: nothing.
pub(crate) fn claude_uncompressed_replies_env(model: &str, cli_version: Option<&str>) -> Vec<(&'static str, String)> {
    if dialect_for_model(model) != CliDialect::Claude {
        return Vec::new();
    }
    let Ok(router) = crate::provider_router::ProviderRouter::load() else {
        return Vec::new();
    };
    uncompressed_replies_env(&router, model, cli_version, crate::settings::get_provider_base_url, |k| {
        stage_env_value(k).is_some()
    })
}

/// [`context_window_env`] for a stage's model: built-in per
/// [`is_builtin_claude_model`]; the window comes from the provider catalog,
/// the user's custom model entries included (`ProviderRouter::find_model`);
/// `cli_version` is the version the stage probed before spawning
/// (`run_attempt`'s preflight; `None` when unknown); a user's export is read the way the CLI process will see it
/// ([`stage_env_value`]). Codex: nothing.
fn stage_context_env(dialect: CliDialect, model: &str, cli_version: Option<&str>) -> Vec<(&'static str, String)> {
    if dialect != CliDialect::Claude || is_builtin_claude_model(model) {
        return Vec::new();
    }
    let max_context = crate::provider_router::ProviderRouter::load()
        .ok()
        .and_then(|r| r.find_model(model).map(|(_, m)| m.max_context));
    context_window_env(model, false, max_context, cli_version, |k| stage_env_value(k).is_some())
}

/// The stage's own environment, applied to its CLI process after the
/// login-shell and sandbox variables: the dialect's pins
/// ([`CliDialect::stage_env`]), the inherited effort override dropped
/// ([`CliDialect::stage_env_remove`]), the subagent effort
/// ([`CliDialect::stage_effort_env`]), the quiet-traffic opt-in
/// ([`CliDialect::stage_quiet_env`]), a gateway model's context window
/// ([`stage_context_env`]), a gateway-named Claude model's full prompt
/// ([`stage_system_prompt_env`]) and its provider's uncompressed replies
/// ([`stage_uncompressed_replies_env`]). The ONE place a stage's env is set — fresh and
/// `--resume` runs, in-process and detached, all spawn through it. In a
/// mission that ships nothing, `barrier` is its process barrier and the PATH
/// the stage gets: the shims go first on it, the push rewrite follows the
/// `GIT_CONFIG_*` entries the stage inherits, and the tokens are removed
/// (`ship_barrier::Barrier::apply_tokio`). `None` leaves the env as it was.
pub(crate) fn apply_stage_env(
    command: &mut tokio::process::Command,
    dialect: CliDialect,
    model: &str,
    effort: Option<crate::providers::Effort>,
    quiet: bool,
    cli_version: Option<&str>,
    barrier: Option<(&crate::ship_barrier::Barrier, &str)>,
) {
    if let Some((barrier, path)) = barrier {
        barrier.apply_tokio(command, path, stage_env_value("GIT_CONFIG_COUNT").as_deref());
    }
    for (k, v) in dialect.stage_env() {
        command.env(k, v);
    }
    // After the login-shell env, which may carry the user's own export.
    for k in dialect.stage_env_remove(effort) {
        command.env_remove(k);
    }
    for (k, v) in dialect.stage_effort_env(effort) {
        command.env(k, v);
    }
    for (k, v) in dialect.stage_quiet_env(quiet) {
        command.env(k, v);
    }
    for (k, v) in stage_context_env(dialect, model, cli_version) {
        command.env(k, v);
    }
    for (k, v) in stage_system_prompt_env(dialect, model) {
        command.env(k, v);
    }
    for (k, v) in stage_uncompressed_replies_env(dialect, model, cli_version) {
        command.env(k, v);
    }
}

/// The workspace's port block (#1303) as a stage's CLI process gets it, fresh
/// or `--resume`d: `OCTOPUSH_PORT`, `OCTOPUSH_PORT_COUNT` and
/// `CONDUCTOR_PORT`, a value the login shell already exports kept
/// (`PortBlock::env_over`). Empty without a block.
pub(crate) fn stage_port_env(ports: Option<crate::workspace_ports::PortBlock>) -> Vec<(String, String)> {
    ports.map(|b| b.env_over(login_shell_env())).unwrap_or_default()
}

/// A variable as the stage's CLI process sees it: the login-shell env, which
/// the spawn sets over the app's own, else the app's. Also the best the app
/// can say for a Run terminal's Claude Code, whose shell reads the same
/// profile (`transcripts::session_compaction_point`, #1445).
pub(crate) fn stage_env_value(key: &str) -> Option<String> {
    login_shell_env()
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.clone())
        .or_else(|| std::env::var(key).ok())
}

/// Whole minutes, rounded up: `5 minutes`, `11 minutes`, `1 minute`.
fn minutes(d: std::time::Duration) -> u64 {
    d.as_secs().div_ceil(60).max(1)
}

/// What an idle stall found: the tool call still open when it tripped (if
/// any), the silence it waited, when the last line was a Claude
/// `system/api_retry` that retry's cause ("" when it named none), and whether
/// a Claude stage had sent its `system/init` but nothing since showed a
/// request going out ([`shows_a_request`]).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct IdleStall {
    pub tool: Option<OpenTool>,
    pub window: std::time::Duration,
    pub after_retry: Option<String>,
    pub before_first_request: bool,
}

/// The first Claude Code that doesn't hang `claude -p` before its first
/// request when the fetch of a model's settings stalls (2.1.327: "Fixed
/// `claude -p` hanging before its first request when the fetch of a model's
/// settings stalled, such as at a proxy").
pub const CLAUDE_FIRST_REQUEST_HANG_FIX: &str = "2.1.327";

/// The first Claude Code that stops `claude -p` waiting on a slow or stalled
/// `git status` before its first request (2.1.333: "Claude now continues after
/// 30 seconds"; before it, up to 10 minutes — in a big repo's worktree that is
/// most of a stage's idle window).
pub const CLAUDE_SLOW_GIT_STATUS_FIX: &str = "2.1.333";

/// The first Claude Code whose worktree sessions and subagents stop refusing
/// commands that name a path or branch such as `tests/eval` or `x/source`
/// (2.1.337, #1473). Every CLI stage runs in a worktree, so before it a stage
/// that runs `pytest tests/eval` can have the call refused
/// ([`worktree_path_refusal_note`]).
pub const CLAUDE_WORKTREE_PATH_REFUSAL_FIX: &str = "2.1.337";

/// Whether a stream line is Claude's `system/init`.
fn is_init_event(v: &Value) -> bool {
    v.get("type").and_then(Value::as_str) == Some("system") && v.get("subtype").and_then(Value::as_str) == Some("init")
}

/// Whether a Claude stream line shows the session got past start-up and
/// talked to the API: a model message (`assistant`, `stream_event`), a
/// `system/api_retry`, or a `rate_limit_event` (read from a response).
pub(crate) fn shows_a_request(v: &Value) -> bool {
    match v.get("type").and_then(Value::as_str) {
        Some("assistant" | "stream_event" | "rate_limit_event") => true,
        Some("system") => v.get("subtype").and_then(Value::as_str) == Some("api_retry"),
        _ => false,
    }
}

/// The longest retry delay [`retry_idle_window`] waits out without
/// [`RETRY_WATCHDOG_ENV`]: 300s, the ceiling Claude Code 2.1.323 set for
/// `CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS` (529 overload backoff). A 429
/// `Retry-After` can be longer; it is capped here too, so the window after a
/// retry stays about 10 minutes at most.
pub(crate) const MAX_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(300);

/// Claude Code's unattended retry mode: "For unattended sessions that need to
/// wait through longer outages, set `CLAUDE_CODE_RETRY_WATCHDOG` instead"
/// (<https://code.claude.com/docs/en/env-vars>). Octopush never sets it; when
/// the user did ([`stage_retry_watchdog`]), a stage waits out the delay a
/// `system/api_retry` reports up to its hard cap, not [`MAX_RETRY_DELAY`]
/// (#1478).
pub const RETRY_WATCHDOG_ENV: &str = "CLAUDE_CODE_RETRY_WATCHDOG";

/// How long a Claude stage may stay silent after a `system/api_retry` that
/// says it waits `retry_delay` before the next attempt: that delay plus the
/// plain window for the attempt itself, never below `limits.idle`. The delay
/// is capped at [`MAX_RETRY_DELAY`], or at the stage's hard cap
/// (`limits.cap`) under [`RETRY_WATCHDOG_ENV`].
pub(crate) fn retry_idle_window(limits: &ReadLimits, retry_delay: std::time::Duration) -> std::time::Duration {
    retry_delay.min(retry_delay_ceiling(limits)).saturating_add(limits.idle).max(limits.idle)
}

/// The longest retry delay a stage waits out ([`retry_idle_window`]).
fn retry_delay_ceiling(limits: &ReadLimits) -> std::time::Duration {
    if limits.retry_watchdog {
        limits.cap
    } else {
        MAX_RETRY_DELAY
    }
}

/// The journal line when a `system/api_retry` starts a wait longer than
/// [`MAX_RETRY_DELAY`] that the stage waits out only because of
/// [`RETRY_WATCHDOG_ENV`]: "waiting 25 min for the API, as
/// CLAUDE_CODE_RETRY_WATCHDOG asks". `None` for any other line, or without
/// the variable.
pub(crate) fn retry_watchdog_notice(value: &Value, limits: &ReadLimits) -> Option<String> {
    if !limits.retry_watchdog {
        return None;
    }
    let delay = crate::orchestrator::live::api_retry_delay(value).filter(|d| *d > MAX_RETRY_DELAY)?;
    Some(format!(
        "waiting {} min for the API, as {RETRY_WATCHDOG_ENV} asks",
        minutes(delay.min(retry_delay_ceiling(limits)))
    ))
}

/// Whether [`RETRY_WATCHDOG_ENV`] is on for a stage, from `process` (its
/// value in the env the stage's CLI process gets) and `settings`, the
/// Claude Code settings documents whose `env` block it reads, highest
/// precedence first. Claude Code applies a settings `env` block over the
/// environment it inherits, so the first document that names the variable
/// decides; otherwise the process env does. On/off as [`env_switch_on`]
/// reads it. Pure.
pub(crate) fn retry_watchdog_on(process: Option<&str>, settings: &[Value]) -> bool {
    env_switch_on(settings_env_value(RETRY_WATCHDOG_ENV, process, settings).as_deref())
}

/// [`retry_watchdog_on`] for a stage in `workspace`: the login-shell or app
/// env ([`stage_env_value`]), then its settings ([`stage_settings_docs`]).
pub(crate) fn stage_retry_watchdog(workspace: &std::path::Path) -> bool {
    retry_watchdog_on(stage_env_value(RETRY_WATCHDOG_ENV).as_deref(), &stage_settings_docs(workspace))
}

/// [`inner_sandbox_on`] for a stage in `workspace`, from the same settings
/// documents as [`stage_retry_watchdog`] (#1768).
pub(crate) fn stage_inner_sandbox_on(workspace: &std::path::Path) -> bool {
    inner_sandbox_on(&stage_settings_docs(workspace))
}

/// The Claude Code settings documents a stage in `workspace` runs under,
/// highest precedence first: the managed settings files merged, the
/// worktree's `.claude/settings.local.json` and `.claude/settings.json`, and
/// the user's settings. A file that is missing or doesn't read is skipped.
fn stage_settings_docs(workspace: &std::path::Path) -> Vec<Value> {
    use crate::otel_run_cost::{read_settings_file, user_settings_path, SettingsFile};
    let mut docs: Vec<Value> = crate::agent_adapter::merge_managed_files(&crate::agent_adapter::read_managed_settings_files(
        std::path::Path::new(crate::agent_adapter::MANAGED_SETTINGS_DIR),
    ))
    .into_iter()
    .collect();
    let files = [
        Some(workspace.join(".claude").join("settings.local.json")),
        Some(workspace.join(".claude").join("settings.json")),
        user_settings_path(),
    ];
    for path in files.into_iter().flatten() {
        if let SettingsFile::Read(doc) = read_settings_file(&path) {
            docs.push(doc);
        }
    }
    docs
}

/// Claude Code's switch that sends its requests to Amazon Bedrock.
pub const USE_BEDROCK_ENV: &str = "CLAUDE_CODE_USE_BEDROCK";
/// Claude Code's own wait on a silent model stream. 2.1.354: "Changed Bedrock
/// requests with betas off or after a failed stream to wait up to 15 minutes
/// and retry less, unless `CLAUDE_CODE_RETRY_WATCHDOG` is set;
/// `CLAUDE_STREAM_IDLE_TIMEOUT_MS=300000` undoes it" (#1893).
pub const STREAM_IDLE_TIMEOUT_ENV: &str = "CLAUDE_STREAM_IDLE_TIMEOUT_MS";
/// The first Claude Code that waits up to [`BEDROCK_STREAM_WAIT_SECS`] on a
/// Bedrock stream.
pub const CLAUDE_BEDROCK_STREAM_WAIT: &str = "2.1.354";
/// How long that Claude Code waits on a silent Bedrock stream by default.
const BEDROCK_STREAM_WAIT_SECS: u64 = 900;

/// A variable as a Claude stage's CLI sees it, from `process` (its value in
/// the env the CLI process gets) and `settings`, the Claude Code settings
/// documents whose `env` block it reads, highest precedence first: the first
/// document that names it decides, otherwise the process env does. Pure.
pub(crate) fn settings_env_value(key: &str, process: Option<&str>, settings: &[Value]) -> Option<String> {
    settings
        .iter()
        .find_map(|doc| match doc.get("env").and_then(Value::as_object)?.get(key)? {
            Value::String(s) => Some(s.clone()),
            Value::Null => None,
            other => Some(other.to_string()),
        })
        .or_else(|| process.map(str::to_string))
}

/// How long a Claude stage may stay silent while a model request is open
/// (#1893), or `None` for today's plain window. Only a stage routed to
/// Bedrock (`bedrock`) on a Claude Code known to be
/// [`CLAUDE_BEDROCK_STREAM_WAIT`] or newer: [`STREAM_IDLE_TIMEOUT_ENV`]'s
/// value when set (a positive number of ms), else 15 minutes, never below
/// the plain window, plus [`COMMAND_RESULT_SLACK_SECS`]. Under
/// [`RETRY_WATCHDOG_ENV`] Claude Code keeps its old wait, so without the
/// variable the window stays as it was. Pure.
pub(crate) fn stream_idle_window(
    bedrock: bool,
    stream_idle_timeout_ms: Option<&str>,
    retry_watchdog: bool,
    cli_version: Option<&str>,
) -> Option<std::time::Duration> {
    let new_cli = cli_version.is_some_and(|v| crate::agent_adapter::version_at_least(v, CLAUDE_BEDROCK_STREAM_WAIT));
    if !bedrock || !new_cli {
        return None;
    }
    let set = stream_idle_timeout_ms.and_then(|v| v.trim().parse::<u64>().ok()).filter(|ms| *ms > 0);
    let wait = match set {
        Some(ms) => std::time::Duration::from_millis(ms),
        None if retry_watchdog => return None,
        None => std::time::Duration::from_secs(BEDROCK_STREAM_WAIT_SECS),
    };
    Some(
        wait.max(std::time::Duration::from_secs(IDLE_TIMEOUT_SECS))
            .saturating_add(std::time::Duration::from_secs(COMMAND_RESULT_SLACK_SECS)),
    )
}

/// [`stream_idle_window`] with [`USE_BEDROCK_ENV`] and
/// [`STREAM_IDLE_TIMEOUT_ENV`] read through [`settings_env_value`]: `process`
/// gives a variable's value in the CLI process's env. Pure.
pub(crate) fn bedrock_stream_idle_window(
    process: impl Fn(&str) -> Option<String>,
    settings: &[Value],
    retry_watchdog: bool,
    cli_version: Option<&str>,
) -> Option<std::time::Duration> {
    let var = |key: &str| settings_env_value(key, process(key).as_deref(), settings);
    stream_idle_window(
        env_switch_on(var(USE_BEDROCK_ENV).as_deref()),
        var(STREAM_IDLE_TIMEOUT_ENV).as_deref(),
        retry_watchdog,
        cli_version,
    )
}

/// [`bedrock_stream_idle_window`] for a stage in `workspace`: the login-shell
/// or app env ([`stage_env_value`]), then its settings
/// ([`stage_settings_docs`]), as [`stage_retry_watchdog`] reads them.
pub(crate) fn stage_stream_idle_window(
    workspace: &std::path::Path,
    cli_version: Option<&str>,
    retry_watchdog: bool,
) -> Option<std::time::Duration> {
    bedrock_stream_idle_window(stage_env_value, &stage_settings_docs(workspace), retry_watchdog, cli_version)
}

/// The journal line when a Bedrock stage stays silent past the plain window
/// while a model request is open: "waiting on a slow Bedrock stream (up to
/// 15 min, as Claude Code does)". `window` is the stage's
/// ([`stream_idle_window`]); the line names Claude Code's own wait.
pub(crate) fn slow_stream_notice(window: std::time::Duration) -> String {
    let wait = window.saturating_sub(std::time::Duration::from_secs(COMMAND_RESULT_SLACK_SECS));
    format!("waiting on a slow Bedrock stream (up to {} min, as Claude Code does)", minutes(wait))
}

/// The stage error for an idle stall in the Bedrock stream window
/// ([`ReadLimits::stream_idle`]): "timed out — no output for 16 minutes while
/// waiting on a Bedrock stream (CLAUDE_STREAM_IDLE_TIMEOUT_MS shortens the
/// wait)". `None` with a tool call open, after an API retry, or for a stall
/// in any other window ([`idle_timeout_message`] then).
pub(crate) fn slow_stream_timeout_message(stall: &IdleStall, limits: &ReadLimits) -> Option<String> {
    if stall.tool.is_some() || stall.after_retry.is_some() || limits.stream_idle != Some(stall.window) {
        return None;
    }
    let m = minutes(stall.window);
    let unit = if m == 1 { "minute" } else { "minutes" };
    Some(format!(
        "timed out — no output for {m} {unit} while waiting on a Bedrock stream ({STREAM_IDLE_TIMEOUT_ENV} shortens the wait)"
    ))
}

/// The stage error for an idle stall, after the CLI's name: "timed out — no
/// output for 5 minutes", naming the open call ("timed out — Bash `npm
/// test` gave no result for 11 minutes"), or the API retry it was waiting
/// out ("timed out — no output for 10 minutes after an API retry
/// (overloaded)"). A Claude stage that never sent its first request says so
/// ("timed out — Claude Code sent no request in 5 minutes"), and on a known
/// CLI older than [`CLAUDE_FIRST_REQUEST_HANG_FIX`] or
/// [`CLAUDE_SLOW_GIT_STATUS_FIX`] names each update it lacks, then "Update
/// Claude Code" (an unknown version never does).
pub(crate) fn idle_timeout_message(stall: &IdleStall, cli_version: Option<&str>) -> String {
    let m = minutes(stall.window);
    let unit = if m == 1 { "minute" } else { "minutes" };
    if stall.before_first_request && stall.tool.is_none() && stall.after_retry.is_none() {
        let mut msg = format!("timed out — Claude Code sent no request in {m} {unit}");
        let below = |fix: &str| cli_version.is_some_and(|v| crate::agent_adapter::version_below(v, fix));
        let mut fixes = Vec::new();
        if below(CLAUDE_FIRST_REQUEST_HANG_FIX) {
            fixes.push(format!(
                "Claude Code {CLAUDE_FIRST_REQUEST_HANG_FIX} fixes a hang before the first request when a model's \
                 settings fetch stalls (for example at a proxy)."
            ));
        }
        if below(CLAUDE_SLOW_GIT_STATUS_FIX) {
            fixes.push(format!(
                "Claude Code {CLAUDE_SLOW_GIT_STATUS_FIX} stops waiting on a slow git status after 30 seconds."
            ));
        }
        if !fixes.is_empty() {
            msg.push_str(&format!("; {} Update Claude Code", fixes.join(" ")));
        }
        return msg;
    }
    match (&stall.tool, stall.after_retry.as_deref()) {
        (Some(t), _) => format!("timed out — {} gave no result for {m} {unit}", t.label()),
        (None, Some("")) => format!("timed out — no output for {m} {unit} after an API retry"),
        (None, Some(cause)) => format!("timed out — no output for {m} {unit} after an API retry ({cause})"),
        (None, None) => format!("timed out — no output for {m} {unit}"),
    }
}

/// The stage error for an idle stall that came while Claude Code waited out
/// an API retry under [`RETRY_WATCHDOG_ENV`]: "timed out — Claude Code was
/// still waiting out an API outage (CLAUDE_CODE_RETRY_WATCHDOG) after 65
/// minutes". Only when the variable lengthened the wait: the window is past
/// the longest one a retry gets without it ([`MAX_RETRY_DELAY`] plus
/// `limits.idle`) and isn't the Bedrock stream window
/// ([`ReadLimits::stream_idle`]), which a short retry can sit inside. `None`
/// without the variable, after a shorter retry, with a tool call open, or
/// when the last line was no retry ([`idle_timeout_message`] then).
pub(crate) fn retry_watchdog_timeout_message(stall: &IdleStall, limits: &ReadLimits) -> Option<String> {
    let lengthened =
        stall.window > MAX_RETRY_DELAY.saturating_add(limits.idle) && limits.stream_idle != Some(stall.window);
    if !limits.retry_watchdog || !lengthened || stall.tool.is_some() || stall.after_retry.is_none() {
        return None;
    }
    let m = minutes(stall.window);
    let unit = if m == 1 { "minute" } else { "minutes" };
    Some(format!(
        "timed out — Claude Code was still waiting out an API outage ({RETRY_WATCHDOG_ENV}) after {m} {unit}"
    ))
}

/// The journal line when a stage stays silent past the plain idle window
/// because a command is still running.
pub(crate) fn long_command_notice(window: std::time::Duration) -> String {
    format!("waiting on a long command (up to {} min)", minutes(window))
}

/// Why a Claude stage stayed silent past the plain idle window, with the
/// window it waits instead ([`read_stream`]'s `on_long_wait`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum LongWait {
    /// A Bash/PowerShell call is open ([`ReadLimits::command_idle`]).
    Command(std::time::Duration),
    /// A model request is open on a Bedrock stage ([`ReadLimits::stream_idle`]).
    Stream(std::time::Duration),
    /// The stage answered and left background work running
    /// ([`ReadLimits::background`]); journaled as soon as the wait starts.
    Background(std::time::Duration),
    /// Background work runs and the turn hasn't answered: Claude Code may hold
    /// its `result` until the work ends.
    Unanswered(std::time::Duration),
}

impl LongWait {
    /// The journal line.
    pub(crate) fn notice(self) -> String {
        match self {
            LongWait::Command(w) => long_command_notice(w),
            LongWait::Stream(w) => slow_stream_notice(w),
            LongWait::Background(w) => format!("answered · waiting for the background work it left running (up to {} min)", minutes(w)),
            LongWait::Unanswered(w) => format!("waiting for the background work it started (up to {} min)", minutes(w)),
        }
    }

    fn slot(self) -> usize {
        match self {
            LongWait::Command(_) => 0,
            LongWait::Stream(_) => 1,
            LongWait::Background(_) => 2,
            LongWait::Unanswered(_) => 3,
        }
    }
}

/// The background subagents and workflows of a Claude stage (#1820). Claude
/// Code keeps `-p` open for them after a `result`, and takes another turn when
/// one reports. A background command and a Monitor aren't followed: they may
/// never end (a dev server), so they get the plain settle grace.
///
/// A subagent runs in the background when its call asked for it, or didn't say
/// and came back before the subagent streamed anything (background is the
/// default since 2.1.198); a refused launch or a foreground answer doesn't. A
/// `system/task_notification` that names it ends it. On a CLI that sends none,
/// a turn that starts after a `result` ends the oldest: something reported.
#[derive(Clone, Debug, Default)]
pub(crate) struct BackgroundWatch {
    work: Vec<BackgroundTask>,
    /// A `result` arrived.
    answered: bool,
    /// A notification arrived since the latest `result`.
    notified: bool,
    /// A turn started after the latest `result`.
    turn_open: bool,
    /// Claude Code stopped some of the work, and Claude said nothing since.
    stopped: bool,
}

#[derive(Clone, Debug, Default)]
struct BackgroundTask {
    call: Option<String>,
    task: Option<String>,
    /// The call's `run_in_background`.
    asked: Option<bool>,
    /// The subagent streamed before its call came back: it runs in the foreground.
    streamed: bool,
    running: bool,
}

impl BackgroundWatch {
    pub(crate) fn observe(&mut self, v: &Value) {
        let text = |key: &str| v.get(key).and_then(Value::as_str);
        if let Some(parent) = text("parent_tool_use_id") {
            if let Some(w) = self.work.iter_mut().find(|w| w.call.as_deref() == Some(parent)) {
                w.streamed = true;
            }
            return;
        }
        if is_result_event(v) {
            self.answered = true;
            self.notified = false;
            self.turn_open = false;
            return;
        }
        let blocks = || v.pointer("/message/content").and_then(Value::as_array).into_iter().flatten();
        let str_of = |b: &Value, key: &str| b.get(key).and_then(Value::as_str).map(str::to_string);
        match (text("type"), text("subtype")) {
            (Some("assistant"), _) => {
                self.turn_starts();
                self.stopped = false;
                for b in blocks().filter(|b| matches!(b.get("name").and_then(Value::as_str), Some("Agent" | "Task"))) {
                    let asked = b.pointer("/input/run_in_background").and_then(Value::as_bool);
                    self.work.push(BackgroundTask { call: str_of(b, "id"), asked, ..Default::default() });
                }
            }
            (Some("user"), _) => {
                self.turn_starts();
                for b in blocks() {
                    let Some(call) = str_of(b, "tool_use_id") else { continue };
                    let refused = b.get("is_error").and_then(Value::as_bool) == Some(true);
                    self.work.retain_mut(|w| {
                        if !w.running && w.call.as_ref() == Some(&call) {
                            w.running = !refused && w.asked.unwrap_or(!w.streamed);
                            return w.running;
                        }
                        true
                    });
                }
            }
            (Some("system"), Some("task_started")) => {
                let (call, task) = (str_of(v, "tool_use_id"), str_of(v, "task_id"));
                if let Some(w) = self.work.iter_mut().find(|w| call.is_some() && w.call == call) {
                    w.task = task;
                } else if text("task_type").is_some_and(|t| t.contains("workflow")) {
                    self.work.push(BackgroundTask { call, task, running: true, ..Default::default() });
                }
            }
            (Some("system"), Some("task_notification")) => {
                self.notified = true;
                let (call, task) = (str_of(v, "tool_use_id"), str_of(v, "task_id"));
                let named = |w: &BackgroundTask| (call.is_some() && w.call == call) || (task.is_some() && w.task == task);
                if let Some(i) = self.work.iter().position(named) {
                    self.work.remove(i);
                    let stopped = text("status") == Some("stopped");
                    self.stopped |= stopped;
                    self.turn_open |= self.answered && !stopped;
                }
            }
            _ => {}
        }
    }

    /// A top-level message: after a `result`, a turn that something started.
    fn turn_starts(&mut self) {
        if self.answered && !self.turn_open {
            self.turn_open = true;
            if let Some(i) = self.work.iter().position(|w| w.running).filter(|_| !self.notified) {
                self.work.remove(i);
            }
        }
    }

    /// Whether work the stage left still runs.
    pub(crate) fn running(&self) -> bool {
        self.work.iter().any(|w| w.running)
    }

    /// A turn started after the latest `result` and hasn't reached its own.
    pub(crate) fn turn_open(&self) -> bool {
        self.turn_open
    }

    /// What was cut, when the run ended before its answer could cover it, for
    /// [`background_cut_line`]. `stopped`: the runner ended it, and
    /// `timed_out`: on the idle window or the stage cap. A CLI that exited by
    /// itself is a cut only when it says it stopped the work, on `stderr`
    /// ([`ceiling_stopped_work`]) or in the stream.
    pub(crate) fn cut(&self, stopped: bool, timed_out: bool, stderr: &str) -> Option<&'static str> {
        if self.stopped || ceiling_stopped_work(stderr) || (stopped && self.running()) {
            return Some("background work");
        }
        (timed_out && self.turn_open).then_some("a later turn")
    }
}

/// Whether Claude Code says on stderr that its ceiling on background work
/// ([`BG_WAIT_CEILING_MS`]) ran out and it stopped the work, whose results its
/// answer then lacks; the run still ends as a success. "Background tasks still
/// running 10m after the last turn (subagent "…", shell "…"); stopping them."
/// An older wording names no task. A list of nothing but commands isn't a cut.
pub(crate) fn ceiling_stopped_work(stderr: &str) -> bool {
    let Some(line) = stderr.lines().find(|l| l.trim_start().starts_with("Background tasks still running")) else { return false };
    line.split_once('(').is_none_or(|(_, tasks)| tasks.contains("agent \"") || tasks.contains("workflow \""))
}

/// The journal line, and the note on the hand-off, of a stage that ended while
/// `what` ([`BackgroundWatch::cut`]) was running.
pub(crate) fn background_cut_line(what: &str) -> String {
    format!("Stopped while {what} was still running: this answer came before its results.")
}

/// The journal line of a review whose PASS doesn't count: it was given while
/// background work ran, and no later answer gives a verdict.
pub(crate) const EARLY_PASS: &str = "the review's PASS came before its background work reported, so it doesn't count";

/// What the hand-off of that review ends with: whatever reads the verdict from
/// the text (`runner::parse_verdict`, the run's attestation) finds none.
pub(crate) const PASS_WITHDRAWN: &str = "VERDICT: NONE (the PASS above came before the background work reported)";

/// `outcome` with what its hand-off has to say after its text, so the next
/// stage doesn't read the answer as the final one: [`background_cut_line`] for
/// a `cut`, and [`PASS_WITHDRAWN`]. A failed stage's text is no answer, unless
/// it finished and only lost its session. Pure.
pub(crate) fn with_background_notes(mut outcome: StageOutcome, cut: Option<&str>, pass_withdrawn: bool) -> StageOutcome {
    if outcome.status == StageStatus::Failed && !outcome.error.as_deref().is_some_and(is_session_not_saved) {
        return outcome;
    }
    for note in cut.map(background_cut_line).into_iter().chain(pass_withdrawn.then(|| PASS_WITHDRAWN.to_string())) {
        outcome.artifact.text = format!("{}\n\n{note}", outcome.artifact.text.trim_end());
    }
    outcome
}

/// The text of a `result` line that is an answer; `None` for a failed turn's.
fn answer_text(line: &Value) -> Option<String> {
    let ok = line.get("is_error").and_then(Value::as_bool) != Some(true)
        && line.get("subtype").and_then(Value::as_str).is_none_or(|s| s == "success");
    ok.then(|| line.get("result").and_then(Value::as_str).unwrap_or_default().trim().to_string())
}

/// The `result` lines a Claude stage gave so far (#1820).
#[derive(Default)]
pub(crate) struct Answers {
    /// All of them, joined ([`joined_result_line`]): the stage's outcome.
    pub(crate) line: Option<String>,
    /// The same up to the latest answer, which a stage that was stopped, or
    /// whose later turn broke, still hands on ([`keeping_answer`]).
    pub(crate) answered: Option<String>,
    /// The verdict is a PASS from before the latest answer, which gives none.
    /// What brought a later turn was running then, so it doesn't count alone.
    pub(crate) early_pass: bool,
    /// The latest answer's own text, and [`Self::answered`] before it.
    own: Option<String>,
    before: Option<String>,
}

impl Answers {
    pub(crate) fn add(&mut self, line: &str) {
        use crate::orchestrator::{runner::parse_verdict, types::ReviewVerdict};
        let mut joined = self.line.as_deref().map_or_else(|| line.to_string(), |prev| joined_result_line(prev, line));
        if self.line != self.answered {
            // After a turn that failed, the text of those before it.
            joined = self.answered.as_deref().map_or_else(|| joined.clone(), |a| joined_result_line(a, &joined));
        }
        let text = |line: &str| serde_json::from_str::<Value>(line).ok().as_ref().and_then(answer_text);
        if let (Some(own), Some(all)) = (text(line), text(&joined)) {
            self.early_pass = parse_verdict(&own).is_none() && parse_verdict(&all) == Some(ReviewVerdict::Pass);
            self.before = self.answered.replace(joined.clone());
            self.own = Some(own);
        }
        self.line = Some(joined);
    }

    /// What [`keeping_answer`] keeps of a stage that ended as `outcome`: not
    /// the latest answer when `outcome` failed over its very text (Claude
    /// Code's limit notice, sent as a success), only the answers before it.
    pub(crate) fn kept(&self, outcome: &StageOutcome) -> Option<String> {
        match &self.own {
            Some(own) if outcome.status == StageStatus::Failed && failure_says(outcome, own) => self.before.clone(),
            _ => self.answered.clone(),
        }
    }
}

/// `text` is what failed `outcome` is about: its own text, or the last lines
/// of its error (`apply_plan_limit` puts the notice there). Pure.
fn failure_says(outcome: &StageOutcome, text: &str) -> bool {
    let text = text.trim();
    let error = outcome.error.as_deref().unwrap_or_default().trim_end();
    !text.is_empty() && (outcome.artifact.text.trim() == text || error == text || error.ends_with(&format!("\n{text}")))
}

/// The hand-off of a Claude stage that ran another turn after a `result`
/// (#1820): the `next` result line, with the answers joined in order, so a
/// last turn that only says "done" doesn't replace the review before it. A
/// `next` that failed keeps its own text, the reason it failed.
///
/// Cost and turns never go below `prev`'s. Whether `usage` is each turn's own
/// or the session's running total isn't documented: a count below `prev`'s
/// can't be a running total, so the turns are added up; otherwise `next`
/// covers them. `prev` may itself be joined. Pure.
pub(crate) fn joined_result_line(prev: &str, next: &str) -> String {
    let (Ok(before), Ok(mut line)) = (serde_json::from_str::<Value>(prev), serde_json::from_str::<Value>(next)) else {
        return next.to_string();
    };
    if let (Some(earlier), Some(last)) = (answer_text(&before), answer_text(&line)) {
        let joined = if last.contains(&earlier) { last } else { format!("{earlier}\n\n{last}") };
        line["result"] = Value::String(joined.trim_end().to_string());
    }
    for key in ["total_cost_usd", "num_turns"] {
        let of = |v: &Value| v.get(key).and_then(Value::as_f64).unwrap_or(0.0);
        if of(&before) > of(&line) {
            line[key] = before[key].clone();
        }
    }
    const COUNTS: [&str; 4] = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
    let count = |v: &Value, key: &str| v.pointer(&format!("/usage/{key}")).and_then(Value::as_u64).unwrap_or(0);
    if COUNTS.iter().any(|k| count(&line, k) < count(&before, k)) {
        let sums = COUNTS.map(|k| (k.to_string(), Value::from(count(&before, k) + count(&line, k))));
        line["usage"] = Value::Object(sums.into_iter().collect());
    }
    if let Some(earlier) = before.get("permission_denials").and_then(Value::as_array) {
        let mut refused = earlier.clone();
        let later = line.get("permission_denials").and_then(Value::as_array).cloned().unwrap_or_default();
        refused.extend(later.into_iter().filter(|d| !earlier.contains(d)));
        line["permission_denials"] = Value::Array(refused);
    }
    line.to_string()
}

/// `out` with the greater of its spend and `other`'s, tokens too: what a
/// `result` reported leaves out what was streamed after it, and the streamed
/// estimate leaves out what never reached the stream. Pure.
pub(crate) fn with_greater_spend(mut out: StageOutcome, other: &StageOutcome) -> StageOutcome {
    out.input_tokens = out.input_tokens.max(other.input_tokens);
    out.output_tokens = out.output_tokens.max(other.output_tokens);
    out.cache_read_tokens = out.cache_read_tokens.max(other.cache_read_tokens);
    out.cache_creation_tokens = out.cache_creation_tokens.max(other.cache_creation_tokens);
    out.cost_usd = out.cost_usd.max(other.cost_usd);
    out
}

/// A Claude stage that had answered (`answer`, its [`Answers::answered`]
/// parsed) before the director stopped it or a later turn broke: `outcome`
/// stays failed for its own reason, and keeps that answer and its session, for
/// the person to accept or resume, and the greater spend. An `early` answer's
/// PASS is withdrawn. One that finished and only lost its session already
/// holds its answer. An answer that is the failure's own text (a limit notice
/// sent as a success) is no answer. Pure.
pub(crate) fn keeping_answer(mut outcome: StageOutcome, answer: Option<StageOutcome>, early: bool) -> StageOutcome {
    let broke = outcome.status == StageStatus::Failed && !outcome.error.as_deref().is_some_and(is_session_not_saved);
    let answers = |a: &StageOutcome| a.status == StageStatus::Done && !failure_says(&outcome, &a.artifact.text);
    let Some(answer) = answer.filter(|a| broke && answers(a)) else { return outcome };
    let withdrawn = early && answer.verdict == Some(crate::orchestrator::types::ReviewVerdict::Pass);
    let answer = with_background_notes(answer, None, withdrawn);
    outcome = with_greater_spend(outcome, &answer);
    outcome.artifact = answer.artifact;
    outcome.session_id = outcome.session_id.or(answer.session_id);
    outcome.cli.turns = outcome.cli.turns.or(answer.cli.turns);
    outcome.cli.keeps_answer = true;
    outcome
}

/// A child's stderr, collected as it arrives: a process the CLI left behind
/// can hold it open after the CLI exits, and a byte that isn't UTF-8 can come
/// with it, and neither may lose what Claude Code wrote there.
pub(crate) struct Stderr {
    read: std::sync::Arc<parking_lot::Mutex<Vec<u8>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Stderr {
    pub(crate) fn collect(mut pipe: impl tokio::io::AsyncRead + Unpin + Send + 'static) -> Stderr {
        let read = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
        let into = std::sync::Arc::clone(&read);
        let task = tokio::spawn(async move {
            let mut chunk = vec![0u8; 8192];
            while let Ok(n @ 1..) = pipe.read(&mut chunk).await {
                into.lock().extend_from_slice(&chunk[..n]);
            }
        });
        Stderr { read, task }
    }

    /// Everything up to its end, or what came by `grace` if it stays open.
    pub(crate) async fn text(mut self, grace: std::time::Duration) -> String {
        let _ = tokio::time::timeout(grace, &mut self.task).await;
        String::from_utf8_lossy(&self.read.lock()).into_owned()
    }
}

impl Drop for Stderr {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// How the stdout read loop ended — drives the post-loop handling.
#[derive(Debug)]
pub(crate) enum ReadEnd {
    Eof(Option<String>, std::collections::VecDeque<String>),
    Idle(Option<String>, std::collections::VecDeque<String>, IdleStall),
    AbsCap(Option<String>, std::collections::VecDeque<String>),
    /// Claude emitted its `result` line and the process was still open
    /// [`ReadLimits::settle`] later (a background command), or
    /// [`ReadLimits::background`] later with [`BackgroundWatch`] work running.
    Settled(String, std::collections::VecDeque<String>),
}

/// Timing limits for [`read_stream`]: the consts above for a stage, short
/// ones in tests.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ReadLimits {
    pub idle: std::time::Duration,
    /// The idle window while a Bash/PowerShell call is open (Claude only;
    /// never shorter than `idle`).
    pub command_idle: std::time::Duration,
    pub cap: std::time::Duration,
    pub settle: std::time::Duration,
    /// The wait while [`BackgroundWatch`] work runs (Claude only): after a
    /// `result`, and in a silence before one. Longer than `idle`.
    pub background: std::time::Duration,
    /// The user turned on [`RETRY_WATCHDOG_ENV`]: a retry's delay is waited
    /// out up to `cap` ([`retry_idle_window`]).
    pub retry_watchdog: bool,
    /// The idle window while a model request is open on a stage Claude Code
    /// routes to Bedrock ([`stream_idle_window`]); `None` keeps `idle`.
    pub stream_idle: Option<std::time::Duration>,
}

impl ReadLimits {
    pub(crate) const STAGE: ReadLimits = ReadLimits {
        idle: std::time::Duration::from_secs(IDLE_TIMEOUT_SECS),
        command_idle: std::time::Duration::from_secs(BASH_MAX_TIMEOUT_DEFAULT_MS / 1000 + COMMAND_RESULT_SLACK_SECS),
        cap: std::time::Duration::from_secs(ABS_CAP_SECS),
        settle: std::time::Duration::from_secs(SETTLE_AFTER_RESULT_SECS),
        background: std::time::Duration::from_secs(BACKGROUND_WAIT_SECS),
        retry_watchdog: false,
        stream_idle: None,
    };

    /// [`ReadLimits::STAGE`] with the command window from the stage env's
    /// `BASH_MAX_TIMEOUT_MS` ([`command_idle_window`]) and whether
    /// [`RETRY_WATCHDOG_ENV`] is on ([`stage_retry_watchdog`]).
    pub(crate) fn for_stage(bash_max_timeout_ms: Option<&str>, retry_watchdog: bool) -> ReadLimits {
        ReadLimits { command_idle: command_idle_window(bash_max_timeout_ms), retry_watchdog, ..ReadLimits::STAGE }
    }
}

/// Read the CLI's stdout line by line until EOF, an idle stall, the absolute
/// cap, or (Claude) the settle grace after the `result` event. `on_event`
/// gets every JSON line (journal, usage, plan windows). We read RAW BYTES and
/// decode lossily — a chatty proxy can emit non-UTF-8 on stdout, and a
/// UTF-8-only line reader would abort the whole stream on the first bad byte
/// (losing the result event). Non-JSON lines (debug logs) are skipped, and a
/// bounded tail of recent lines is kept for diagnostics when no result event
/// ever arrives.
///
/// Claude: while a Bash/PowerShell call is open ([`OpenTools`]) the idle
/// window is [`ReadLimits::command_idle`] — Claude Code itself waits that
/// long on a foreground command that prints nothing to the stream. On a
/// Bedrock stage ([`ReadLimits::stream_idle`]), once `system/init` came and
/// while no tool call is open and no `result` arrived, a model request is out
/// and the window is that one: Claude Code waits up to 15 minutes on a slow
/// Bedrock stream (#1893). The first time a stage stays silent past `idle` on
/// either account, `on_long_wait` gets which and the window (the journal
/// line). After a `system/api_retry` with a numeric
/// `retry_delay_ms` the next silence may last that delay plus `idle`
/// ([`retry_idle_window`]) — the CLI is waiting out its own backoff; the
/// next line of any other kind goes back to the plain window. Codex keeps
/// the plain idle window.
///
/// Claude, with background subagents or workflows (#1820,
/// [`BackgroundWatch`]): while they run, silence may last
/// [`ReadLimits::background`], before a `result` too, since Claude Code may
/// hold it until they end. After a `result` the loop waits that long for them,
/// from the latest one. With none left it settles [`ReadLimits::settle`] after
/// the first such `result`, whatever a dev server or a Monitor prints or starts
/// meanwhile. A turn that starts in either wait is read to its own `result`.
pub(crate) async fn read_stream<R: tokio::io::AsyncRead + Unpin>(
    stdout: R,
    dialect: CliDialect,
    limits: ReadLimits,
    mut on_event: impl FnMut(&Value),
    mut on_long_wait: impl FnMut(LongWait),
) -> ReadEnd {
    let mut reader = tokio::io::BufReader::new(stdout);
    let mut result_line: Option<String> = None;
    // When the latest `result` line arrived.
    let mut result_at: Option<std::time::Instant> = None;
    // Since when an answered stage has nothing to wait for: starts the settle
    // grace. Not reset by later lines or turns: a background server that keeps
    // logging, or a Monitor that keeps reporting, must not hold the stage open.
    let mut quiet_at: Option<std::time::Instant> = None;
    let mut background = BackgroundWatch::default();
    let mut tail: std::collections::VecDeque<String> = std::collections::VecDeque::new();
    let mut raw: Vec<u8> = Vec::new();
    let started = std::time::Instant::now();
    // What a CLI gets to exit by itself after a turn that outlived the grace:
    // 5 s of a stage's 30.
    let exit_grace = limits.settle / 6;
    let mut open = OpenTools::default();
    // Which long waits were journaled already, by [`LongWait::slot`].
    let mut long_wait_noted = [false; 4];
    // The last line was a Claude `system/api_retry`: its cause and the
    // silence it allows ([`retry_idle_window`]).
    let mut retry_wait: Option<(String, std::time::Duration)> = None;
    // Claude: `system/init` arrived and no line since showed a request
    // ([`shows_a_request`]) — a stall now is one before the first request.
    let mut awaiting_request = false;
    let mut past_start_up = false;
    loop {
        let settles_at = match (result_at, quiet_at) {
            (Some(at), _) if background.running() => Some(at + limits.background),
            (Some(at), Some(quiet)) => Some((quiet + limits.settle).max(at + exit_grace)),
            _ => None,
        }
        .filter(|_| !background.turn_open());
        let settled = || settles_at.is_some_and(|t| std::time::Instant::now() >= t);
        if settled() {
            if let Some(line) = result_line.take() {
                return ReadEnd::Settled(line, tail);
            }
        }
        let elapsed = started.elapsed();
        if elapsed >= limits.cap {
            return ReadEnd::AbsCap(result_line, tail);
        }
        raw.clear();
        let command = open.command_open();
        // A model request is out on a Bedrock stage: start-up is over, no
        // tool call is open and the turn hasn't ended.
        let stream = limits.stream_idle.filter(|_| {
            dialect == CliDialect::Claude
                && open.latest().is_none()
                && (result_at.is_none() || background.turn_open())
                && (awaiting_request || past_start_up)
        });
        let mut window = match (command, stream) {
            (true, _) => limits.command_idle.max(limits.idle),
            (false, Some(s)) => s.max(limits.idle),
            (false, None) => limits.idle,
        };
        if let Some((_, w)) = &retry_wait {
            window = window.max(*w);
        }
        // A retry's wait is its own; only these are journaled.
        let long = match (command, stream) {
            (true, _) => Some(LongWait::Command(window)),
            (false, Some(_)) if retry_wait.is_none() => Some(LongWait::Stream(window)),
            _ if background.running() && settles_at.is_none() => Some(LongWait::Unanswered(limits.background)),
            _ => None,
        };
        if background.running() {
            window = window.max(limits.background);
        }
        let mut wait = window.min(limits.cap - elapsed);
        if let Some(at) = settles_at {
            wait = wait.min(at.saturating_duration_since(std::time::Instant::now()));
        }
        let read = match long.filter(|_| wait > limits.idle) {
            Some(kind) => {
                // Only an open command, a Bedrock request or a turn with
                // background work waits past `idle`: say so once when it
                // does, then wait out the rest. `raw` keeps a partial line.
                let first = tokio::time::timeout(limits.idle, reader.read_until(b'\n', &mut raw)).await;
                match first {
                    Err(_) => {
                        if !long_wait_noted[kind.slot()] {
                            long_wait_noted[kind.slot()] = true;
                            on_long_wait(kind);
                        }
                        tokio::time::timeout(wait - limits.idle, reader.read_until(b'\n', &mut raw)).await
                    }
                    done => done,
                }
            }
            None => tokio::time::timeout(wait, reader.read_until(b'\n', &mut raw)).await,
        };
        match read {
            Err(_) => {
                // Timed out after `wait`: the settle grace ran out, the
                // absolute cap was reached, or it's a genuine idle stall.
                if settled() {
                    continue;
                }
                if started.elapsed() >= limits.cap {
                    return ReadEnd::AbsCap(result_line, tail);
                }
                let after_retry = retry_wait.map(|(cause, _)| cause);
                return ReadEnd::Idle(
                    result_line,
                    tail,
                    IdleStall { tool: open.latest().cloned(), window, after_retry, before_first_request: awaiting_request },
                );
            }
            Ok(Ok(0)) => break,  // EOF
            Ok(Ok(_)) => {}
            Ok(Err(_)) => break, // read error
        }
        let line = String::from_utf8_lossy(&raw);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if tail.len() >= 20 {
            tail.pop_front();
        }
        tail.push_back(trimmed.to_string());
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if dialect == CliDialect::Claude {
            retry_wait = crate::orchestrator::live::api_retry_cause(&value).zip(
                crate::orchestrator::live::api_retry_delay(&value).map(|d| retry_idle_window(&limits, d)),
            );
            open.observe(&value);
            if shows_a_request(&value) || is_result_event(&value) {
                past_start_up = true;
            }
            awaiting_request = !past_start_up && (awaiting_request || is_init_event(&value));
            let turn_was_open = background.turn_open();
            background.observe(&value);
            if is_result_event(&value) {
                result_line = Some(trimmed.to_string());
                result_at = Some(std::time::Instant::now());
                if background.running() {
                    quiet_at = None;
                }
            } else if !turn_was_open && background.turn_open() && quiet_at.is_some_and(|t| t.elapsed() >= limits.settle) {
                // The grace is over: this turn is a dev server's or a
                // Monitor's, and the next one would be too.
                if let Some(line) = result_line.take() {
                    return ReadEnd::Settled(line, tail);
                }
            }
            if result_at.is_some() && !background.running() && !background.turn_open() {
                quiet_at.get_or_insert_with(std::time::Instant::now);
            }
        }
        on_event(&value);
        if is_result_event(&value) && background.running() && !std::mem::replace(&mut long_wait_noted[2], true) {
            on_long_wait(LongWait::Background(limits.background));
        }
    }
    ReadEnd::Eof(result_line, tail)
}

/// How long each polite signal in `stop_cli_child` gets before it escalates.
pub(crate) const STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// Stop a CLI stage's child and everything it started (it runs in its own
/// process group, see the spawn). SIGINT first — Claude Code ends the turn
/// cleanly; then SIGTERM — it terminates the process trees of its running Bash
/// commands and runs SessionEnd hooks; each gets `grace` to exit. Last, the
/// whole group gets SIGKILL: the escalation when the CLI ignored both, and a
/// sweep of any dev server, watch build or test runner left behind when it
/// did exit. Returns the child's exit status when it could be reaped.
pub(crate) async fn stop_cli_child(
    child: &mut tokio::process::Child,
    grace: std::time::Duration,
) -> Option<std::process::ExitStatus> {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        let pid = pid as libc::pid_t;
        let mut status = None;
        for sig in [libc::SIGINT, libc::SIGTERM] {
            // SAFETY: plain syscall on a pid that is still ours — `id()` is
            // Some only while the child is unreaped, so it can't be reused.
            unsafe {
                libc::kill(pid, sig);
            }
            if let Ok(Ok(s)) = tokio::time::timeout(grace, child.wait()).await {
                status = Some(s);
                break;
            }
        }
        // SAFETY: kill(-pid, SIGKILL) signals the group `process_group(0)`
        // created for this child. Once the leader is reaped the id stays
        // reserved while any member of its group lives; with none left the
        // call is a harmless ESRCH.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
        if status.is_none() {
            status = child.wait().await.ok();
        }
        return status;
    }
    let _ = child.kill().await;
    child.wait().await.ok()
}

/// The CLI substrate: runs a stage by shelling out to headless Claude Code.
pub struct CliRunner;

/// Whether a stage runs read-only: a worktree review stage's whole contract
/// is to judge the diff, not to change it (Action-environment roles keep
/// their write access — committing/pushing IS their job). Pure.
fn stage_is_read_only(stage: &StageSpec) -> bool {
    crate::orchestrator::read_only::role_is_read_only(&stage.artifact_kind, stage.role_environment)
}

/// `outcome` turned into a failure with `msg`, keeping the spend it burned so
/// the run meter stays truthful. Pure.
pub fn fail_keeping_usage(outcome: StageOutcome, msg: &str) -> StageOutcome {
    StageOutcome {
        cli: Default::default(),
        peer_spend: outcome.peer_spend,
        input_tokens: outcome.input_tokens,
        output_tokens: outcome.output_tokens,
        cache_read_tokens: outcome.cache_read_tokens,
        cache_creation_tokens: outcome.cache_creation_tokens,
        cost_usd: outcome.cost_usd,
        ..failed_stage(msg)
    }
}

#[async_trait::async_trait]
impl AgentRunner for CliRunner {
    async fn run(
        &self,
        stage: &StageSpec,
        input: &StageInput,
        ctx: &StageContext,
    ) -> AppResult<StageOutcome> {
        // A Codex writer in Codex's own sandbox: record the worktree's `.git`
        // entry, and after the stage put a changed gitdir pointer back before
        // anything runs git there (`sandbox::restore_git_entry`).
        let dialect = dialect_for_model(&stage.agent_model);
        if !guards_git_entry(dialect, stage_is_read_only(stage), &ctx.exec_isolation) {
            return self.run_stage(stage, input, ctx).await;
        }
        let ws = ctx.workspace_path.clone();
        let read_ws = ws.clone();
        let before = tokio::task::spawn_blocking(move || crate::orchestrator::sandbox::GitEntry::read(&read_ws))
            .await
            .map_err(|e| AppError::Other(format!("could not check the worktree's .git: {e}")))?;
        let result = self.run_stage(stage, input, ctx).await;
        let changed = tokio::task::spawn_blocking(move || crate::orchestrator::sandbox::restore_git_entry(&ws, &before))
            .await
            .unwrap_or_else(|e| Some(format!("Octopush could not check the worktree's .git after the stage ({e}). Don't run git in it until you have checked it.")));
        match (changed, result) {
            (None, result) => result,
            (Some(msg), Ok(outcome)) => Ok(fail_keeping_usage(outcome, &msg)),
            (Some(msg), Err(_)) => Ok(failed_stage(&msg)),
        }
    }
}

impl CliRunner {
    /// One stage, with the Codex resume fallback: a Codex stage with a
    /// session to resume runs `codex exec resume` when the installed CLI has
    /// it ([`crate::agent_adapter::codex_exec_resume_supported`]) and the
    /// session's reported total is known (the cost baseline). When the resume
    /// fails before any assistant message, or Codex answers with another
    /// session, the stage runs fresh ONCE with the feedback in the prompt, and
    /// the journal says why. Both attempts' spend is kept.
    ///
    /// A resumed Claude stage whose `--resume` came back on an empty
    /// conversation ([`ResumeWatch`]) is stopped and runs fresh ONCE the same
    /// way, with its full input and any feedback; the attempt journals why.
    async fn run_stage(
        &self,
        stage: &StageSpec,
        input: &StageInput,
        ctx: &StageContext,
    ) -> AppResult<StageOutcome> {
        let dialect = dialect_for_model(&stage.agent_model);
        if stage.resume_session.is_none() {
            return self.run_attempt(stage, input, ctx, true, &mut AttemptReport::default()).await;
        }
        if dialect == CliDialect::Claude {
            let mut report = AttemptReport::default();
            let resumed = self.run_attempt(stage, input, ctx, true, &mut report).await?;
            if report.empty_resume.is_none() {
                return Ok(resumed);
            }
            let fresh = self.run_attempt(stage, input, ctx, false, &mut AttemptReport::default()).await?;
            return Ok(merge_resume_fallback(resumed, fresh));
        }
        let emitter = crate::orchestrator::live::LiveEmitter::new(ctx.events.as_ref(), &ctx.run_id, &ctx.stage_id);
        let supported = tokio::task::spawn_blocking(crate::agent_adapter::codex_exec_resume_supported)
            .await
            .unwrap_or(false);
        if let Some(why) = codex_resume_skip_reason(supported, stage.resume_baseline.is_some()) {
            emitter.starts_fresh(&format!("Not resuming this stage's Codex session: {why}. It runs fresh, with the feedback in the prompt."));
            return self.run_attempt(stage, input, ctx, false, &mut AttemptReport::default()).await;
        }
        let mut report = AttemptReport::default();
        let resumed = self.run_attempt(stage, input, ctx, true, &mut report).await?;
        let Some(why) = report.resume_failure else {
            return Ok(resumed);
        };
        emitter.starts_fresh(&codex_resume_failure_notice(&why));
        let fresh = self.run_attempt(stage, input, ctx, false, &mut AttemptReport::default()).await?;
        Ok(merge_resume_fallback(resumed, fresh))
    }

    async fn run_attempt(
        &self,
        stage: &StageSpec,
        input: &StageInput,
        ctx: &StageContext,
        allow_resume: bool,
        report: &mut AttemptReport,
    ) -> AppResult<StageOutcome> {
        // The CLI substrate (Claude Code) owns its own tool surface, so the
        // per-stage tool allowlist does not apply here; the author's free-form
        // instructions still shape the stage via the system prompt.
        // CLI substrate has no `ask_director` tool — keep the strict never-ask
        // preamble by NOT appending the carve-out (`can_ask_director = false`).
        let mut system = crate::orchestrator::roles::compose_stage_system_prompt(&stage.role_prompt, stage.role_environment, stage_is_read_only(stage), stage.loop_mode.clone(), stage.instructions.as_deref(), false, None);
        // Same skill instructions the API substrate gets. The CLI resolves
        // `/slug` itself only for its own interactive input; a stage prompt is
        // not that, so the body is inlined here rather than hoping the CLI
        // reads the token out of the brief.
        system.push_str(&crate::skills::skill_prompt_section(&ctx.skills));
        system.push_str(&crate::workspace_ports::prompt_section(ctx.ports));
        let read_only = stage_is_read_only(stage);
        // The MODEL selects the CLI dialect (B6): claude-* → Claude Code,
        // OpenAI-family ids → Codex CLI. See `dialect_for_model`.
        let dialect = dialect_for_model(&stage.agent_model);
        // Version preflight (Claude Code only), cached per app session. An old
        // CLI is a journal warning, never a reason to stop the stage — but it
        // gets no `--effort`, which the tested floor is known to accept.
        let cli_version = if dialect == CliDialect::Claude {
            tokio::task::spawn_blocking(crate::agent_adapter::claude_cli_version).await.ok()
        } else {
            None
        };
        let old_cli = cli_version.as_ref().is_some_and(|v| v.below_floor);
        // Codex: named on the launch line (`codex --version`, cached the same
        // way) and picks how the effort is passed (`codex_takes_effort_flag`);
        // the Readiness card says when it lacks a sandbox fix.
        let codex_version = if dialect == CliDialect::Codex {
            tokio::task::spawn_blocking(crate::agent_adapter::codex_cli_version).await.ok().flatten()
        } else {
            None
        };
        let effort = stage.effort.filter(|_| !old_cli);
        // Resume only on dialects with a confirmed continuation contract; a
        // dialect without one falls back to a fresh run (worktree preserved,
        // feedback in the prompt) even when a session id is on the row.
        // A Codex writer outside a sandboxed mission runs in Codex's own
        // `workspace-write` sandbox, never the bypass flag — resumed or not.
        let write_scope = codex_write_scope(&ctx.exec_isolation);
        let workspace = ctx.workspace_path.to_string_lossy().into_owned();
        let resume_args = stage.resume_session.as_deref().filter(|_| allow_resume).and_then(|sid| {
            dialect.resume_argv(&stage.agent_model, sid, stage.max_iterations, read_only, write_scope, &workspace)
        });
        let resuming = resume_args.is_some();
        // A resumed Codex session reports the thread's running total: the
        // tokens it had already reported are subtracted (see `usage_since`).
        let baseline = if resuming && dialect == CliDialect::Codex { stage.resume_baseline } else { None };
        let (mut args, user) = match resume_args {
            Some(argv) => (
                argv,
                // An answered question-block resumes with the director's
                // decisions in the nudge — the CLI counterpart of the API
                // substrate's transcript continuation; a Codex loop-back with
                // the reviewer's findings. A plain halt-recovery resume has no
                // feedback and keeps the generic nudge. A dropped deferred
                // call gets its own prompt.
                input.continued(&dialect.resume_stdin(stage.feedback.as_deref(), stage.drop_deferred_call)),
            ),
            None => (
                dialect.argv(&stage.agent_model, &system, stage.max_iterations, read_only, write_scope, &workspace),
                dialect.stdin_payload(
                    &system,
                    &user_input_for(&stage.role, &ctx.task, input, stage.feedback.as_deref()),
                ),
            ),
        };
        // The director chose to continue another account's session (#1530):
        // this resume only.
        let switch_args = account_switch_args(dialect, resuming, stage.allow_account_switch);
        let switch_allowed = !switch_args.is_empty();
        args.extend(switch_args);
        // A mission the user chose to sandbox also confines the file tools'
        // reads (fresh and resumed). Keyed on the choice, not the effective
        // tier: a readonly mission's forced sandbox keeps the write guard only.
        let reads_confined = confine_reads_in_sandbox(dialect, &ctx.exec_choice, &mut args);
        // Every stage the Seatbelt profile wraps (the effective tier, so a
        // readonly mission's forced sandbox too) turns Claude Code's own Bash
        // sandbox off: it can't nest in the profile.
        let inner_sandbox_off = turn_off_inner_sandbox(dialect, &ctx.exec_isolation, &mut args);
        // Every other Claude stage under the user's own Claude Code sandbox
        // may reach its workspace's ports, and only those (#1768).
        let sandbox_on = if dialect == CliDialect::Claude && ctx.exec_isolation != "sandbox" && ctx.ports.is_some() {
            let ws = ctx.workspace_path.clone();
            tokio::task::spawn_blocking(move || stage_inner_sandbox_on(&ws)).await.unwrap_or(false)
        } else {
            false
        };
        let local_ports = open_workspace_ports(
            dialect,
            &ctx.exec_isolation,
            sandbox_on,
            cli_version.as_ref().and_then(|v| v.version.as_deref()),
            ctx.ports,
            &mut args,
        );
        // The project's "Don't run skill shell commands in crews"; the launch
        // line records it in the run journal.
        let skill_shell_off = disable_skill_shell(dialect, ctx.skill_shell_off, &mut args);
        // What the user's own Claude Code settings had off when the run began
        // stays off for all of it (#1822).
        if !pin_off(dialect, ctx.pinned_off, &mut args) {
            return Ok(failed_stage(PIN_OFF_UNAVAILABLE));
        }
        // A subagent worktree Claude Code checks out under `.claude/worktrees/`
        // stays out of Review and the collision radar (#1668).
        if dialect == CliDialect::Claude {
            let ws = ctx.workspace_path.to_path_buf();
            let excluded = tokio::task::spawn_blocking(move || crate::claude_hooks::ensure_subagent_worktrees_excluded(&ws)).await;
            if let Ok(Err(e)) = excluded {
                tracing::warn!(error = %e, "info/exclude not updated for subagent worktrees");
            }
        }
        // A mission that ships nothing (#1275): a Claude Code stage starts
        // with the ship-nothing guard (its PreToolUse hook and deny rules),
        // or not at all. Codex stages are refused before the drive.
        let guarded = ctx.ships_nothing && dialect == CliDialect::Claude;
        if guarded {
            // The guard fails closed only where Claude Code blocks a call
            // whose hook fails (`onFailure: "block"`).
            if let Some(why) = crate::ship_guard::version_refusal(cli_version.as_ref().and_then(|v| v.version.as_deref())) {
                return Ok(failed_stage(&format!("{SHIP_GUARD_UNAVAILABLE} ({why}).")));
            }
            let ready = tokio::task::spawn_blocking(|| -> Result<std::path::PathBuf, String> {
                if crate::agent_adapter::managed_hooks_restricted() {
                    return Err("a managed Claude Code policy on this Mac allows only managed hooks, or turns hooks off".into());
                }
                let helper = crate::ship_barrier::helper()?;
                crate::ship_guard::probe(&helper)?;
                Ok(helper)
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r);
            let added = match &ready {
                Ok(helper) => crate::ship_guard::guard_args(&crate::ship_guard::hook_command(helper), &mut args),
                Err(_) => false,
            };
            if !added {
                let why = ready.err().unwrap_or_else(|| "this stage's Claude Code settings couldn't take it".to_string());
                return Ok(failed_stage(&format!("{SHIP_GUARD_UNAVAILABLE} ({why}).")));
            }
        }
        // Claude Code meters its own spend: cap the stage at its share of the
        // run's remaining budget so one long stage can't run far past it (the
        // API substrate stops at the same headroom in `run_agentic_loop`).
        // Codex has no such flag and keeps the between-stage gate.
        let budget_cap = match dialect {
            CliDialect::Claude => cli_budget_cap(
                ctx.spend_limit,
                if resuming { stage.resume_prior_cost_usd } else { 0.0 },
            ),
            CliDialect::Codex => None,
        };
        args.extend(max_budget_args(budget_cap));
        dialect.push_effort_args(&mut args, &stage.agent_model, effort, codex_version.as_deref());
        // A Codex writer in Codex's own sandbox can't write `~/.npm` or
        // `~/.cargo`: its build caches go to its own root, made writable.
        let mut cache_env: Vec<(String, String)> = Vec::new();
        let mut cache_note: Option<String> = None;
        if dialect == CliDialect::Codex && !read_only && write_scope == CodexWriteScope::Workspace {
            let scope = ctx.workspace_path.to_string_lossy().into_owned();
            match tokio::task::spawn_blocking(move || crate::orchestrator::sandbox::codex_build_cache(&scope)).await {
                Ok(Ok((root, env))) => {
                    dialect.push_flags(&mut args, codex_writable_root_args(&root));
                    cache_env = env;
                }
                Ok(Err(e)) => cache_note = Some(e.to_string()),
                Err(e) => cache_note = Some(e.to_string()),
            }
        }

        let path_env = resolved_cli_path();
        // Never a ship-nothing shim (#1792): the stage adds its own guard.
        let real_program: std::ffi::OsString = resolve_executable(dialect.binary(), &crate::ship_barrier::outside_shims(&path_env))
            .map(Into::into)
            .unwrap_or_else(|| dialect.binary().into());

        // Seatbelt sandbox (macOS): when the mission asks for it, wrap the spawn
        // in `sandbox-exec -p <profile> claude …`. NO silent fallback — if the
        // sandbox can't be set up the stage fails rather than running unconfined.
        let mut sandbox_env: Vec<(String, String)> = cache_env;
        let mut left_out: Vec<String> = Vec::new();
        let (program, exec_args): (std::ffi::OsString, Vec<std::ffi::OsString>) =
            match ctx.exec_isolation.as_str() {
                "none" => (real_program, args.iter().map(Into::into).collect()),
                "sandbox" => {
                    let scope = ctx.workspace_path.to_string_lossy();
                    // A Claude stage keeps its state in `CLAUDE_CONFIG_DIR`
                    // when the user set one, so the profile grants that
                    // dir's state instead of `~/.claude`'s. A relative value
                    // isn't followed, and the launch line says so.
                    let (claude_config, config_note) = match dialect {
                        CliDialect::Claude => crate::orchestrator::sandbox::claude_config_dir(
                            stage_env_value("CLAUDE_CONFIG_DIR").as_deref(),
                        ),
                        _ => (None, None),
                    };
                    // A Claude stage gets its own temp dir (`TMPDIR`) beside
                    // its cache root; a read-confined one names both as
                    // working dirs, or the read guard refuses them. Both are
                    // keyed by the exec choice and the read guard too, so no
                    // stage with open reads (a Codex stage, an exec-`none`
                    // review) shares a read-confined stage's dirs.
                    // Codex's read-only sandbox can't nest in the profile:
                    // refused before anything is set up (#784).
                    if let Some(msg) = codex_read_only_refusal(dialect, read_only, write_scope) {
                        return Ok(failed_stage(msg));
                    }
                    let write_roots = &ctx.allowed_write_roots;
                    // Nothing it does in a workspace that is all Claude Code
                    // config could be saved, so it isn't begun.
                    if let Err(why) = crate::orchestrator::sandbox::claude_links_note(write_roots) {
                        return Ok(failed_stage(&why));
                    }
                    let tenant = cli_cache_tenant(&ctx.exec_choice, reads_confined);
                    // A Codex stage gets its own CODEX_HOME, made outside the
                    // sandbox after an unsandboxed sign-in preflight; it never
                    // writes the user's ~/.codex (#784).
                    let codex_home = match dialect {
                        CliDialect::Codex => match prepare_codex_stage_home(&scope, write_roots, &ctx.exec_choice, reads_confined).await {
                            Ok(home) => Some(home),
                            Err(msg) => return Ok(failed_stage(&msg)),
                        },
                        CliDialect::Claude => None,
                    };
                    // Its state DB and logs stay in that home whatever the
                    // user's config.toml says (fresh and resumed).
                    if let Some(home) = &codex_home {
                        dialect.push_flags(&mut args, home.args.clone());
                    }
                    match crate::orchestrator::sandbox::prepare_with(
                        write_roots,
                        Some(&*scope),
                        tenant,
                        &real_program,
                        &args,
                        dialect == CliDialect::Claude,
                        claude_config.as_deref(),
                        codex_home.as_ref(),
                        |own_dirs| sandbox_read_dir_args(reads_confined, own_dirs),
                    ) {
                        Ok(prepared) => {
                            sandbox_env = sandboxed_stage_env(dialect, prepared.env);
                            left_out = prepared.left_out;
                            left_out.extend(config_note);
                            (prepared.program, prepared.args)
                        }
                        Err(e) => {
                            return Ok(failed_stage(&format!(
                                "Sandbox setup failed — refusing to run the stage without the \
                                 requested isolation: {e}"
                            )));
                        }
                    }
                }
                // Fail CLOSED on any recognized-but-unimplemented tier (container /
                // cloud) rather than silently running unconfined — the whole point
                // of the axis is that isolation never degrades quietly.
                other => {
                    return Ok(failed_stage(&format!(
                        "Execution isolation '{other}' is not available yet — refusing to run \
                         the stage without the requested isolation."
                    )));
                }
            };

        // A mission that ships nothing (#1238): the stage starts behind the
        // process barrier, or not at all.
        let barrier = if ctx.ships_nothing {
            let ws = ctx.workspace_path.clone();
            match tokio::task::spawn_blocking(move || crate::ship_barrier::Barrier::for_workspace(&ws)).await {
                Ok(Ok(barrier)) => Some(barrier),
                Ok(Err(e)) => return Ok(failed_stage(&format!("The process barrier couldn't be set up — refusing to run the stage without it: {e}"))),
                Err(e) => return Ok(failed_stage(&format!("The process barrier couldn't be set up — refusing to run the stage without it: {e}"))),
            }
        } else {
            None
        };

        let mut command = tokio::process::Command::new(&program);
        command
            .args(&exec_args)
            .current_dir(&ctx.workspace_path);
        for (k, v) in login_shell_env() {
            command.env(k, v);
        }
        // The workspace's port block (#1303), so a dev server or e2e run the
        // stage starts doesn't fight another crew's.
        for (k, v) in stage_port_env(ctx.ports) {
            command.env(k, v);
        }
        // Sandboxed, or a Codex writer in its own sandbox: redirect build-tool
        // caches into the stage's own cache root (per workspace and access
        // mode) so builds work without exposing the real ~/.cargo etc.
        // Overrides any cache vars the login shell set.
        for (k, v) in sandbox_env {
            command.env(k, v);
        }
        // Before the stage's own env, which puts the barrier's shims ahead
        // of it.
        command.env("PATH", &path_env);
        apply_stage_env(
            &mut command,
            dialect,
            &stage.agent_model,
            effort,
            ctx.quiet_claude_code,
            cli_version.as_ref().and_then(|v| v.version.as_deref()),
            barrier.as_ref().map(|b| (b, path_env.as_str())),
        );
        for (k, v) in drop_deferred_env(dialect, resuming, stage.drop_deferred_call) {
            command.env(k, v);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Own process group, so a stop reaches the dev servers, watch builds
        // and test runners the stage started (`sandbox-exec` execs into the
        // CLI, so the group covers the sandboxed case too).
        #[cfg(unix)]
        command.process_group(0);
        // Created before the spawn so the journal can name the substrate the
        // moment it launches — the model id silently selects the dialect (B6),
        // and a stage quietly running `codex` instead of `claude` is exactly
        // the kind of surprise the journal exists to surface.
        let emitter = crate::orchestrator::live::LiveEmitter::new(
            ctx.events.as_ref(), &ctx.run_id, &ctx.stage_id,
        );
        for note in cli_version.as_ref().map(|v| v.stage_notices()).unwrap_or_default() {
            emitter.notice(&note);
        }
        // Claude Code 2.1.347+ with the user's CLAUDE_CONFIG_DIR doesn't load
        // ~/.claude's instructions (#1693). Once per stage: a resumed attempt's
        // journal already says it.
        if dialect == CliDialect::Claude && !resuming {
            let version = cli_version.as_ref().and_then(|v| v.version.clone());
            if let Ok(Some(note)) =
                tokio::task::spawn_blocking(move || crate::agent_adapter::home_instructions_note(version.as_deref())).await
            {
                emitter.notice(&note);
            }
        }
        // A read-only Claude stage gets no MCP tool (#2044); the journal names
        // the servers it goes without, so a quiet reviewer has a reason.
        if dialect == CliDialect::Claude && read_only && !resuming {
            let ws = ctx.workspace_path.clone();
            let withheld = tokio::task::spawn_blocking(move || withheld_mcp_servers_in(&ws)).await.unwrap_or_default();
            emitter.notice(&read_only_mcp_notice(&withheld));
        }
        if let (LocalPorts::TooOld(block), false) = (local_ports, resuming) {
            emitter.notice(&local_ports_too_old_notice(block));
        }
        if let (Some(e), true) = (stage.effort, old_cli) {
            emitter.notice(&format!(
                "This stage's {} effort is not passed to the older Claude Code; it runs at the CLI's default effort.",
                e.as_str()
            ));
        }
        if let Some(note) = dialect.unpassed_effort_notice(&stage.agent_model, effort) {
            emitter.notice(&note);
        }
        if let Some(e) = cache_note {
            emitter.notice(&format!(
                "Octopush could not set up this stage's build cache ({e}). In Codex's sandbox, npm, cargo and \
                 other package managers may fail to write their caches."
            ));
        }
        if let Some(note) = codex_git_notice(dialect, read_only, write_scope, stage.role_environment) {
            emitter.notice(note);
        }
        if dialect == CliDialect::Codex {
            if let Some(note) = crate::codex_trust::untrusted_note(&ctx.workspace_path) {
                emitter.notice(&format!("{} {}", note.line, note.how));
            }
        }
        // Stopped before this process, or between a resume that failed and
        // its fresh run: nothing starts (#1955).
        if ctx.cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok(failed_stage(&crate::orchestrator::runner::unfinished_stage_error(true, 0)));
        }
        let mut child = match command.spawn() {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(failed_stage(&dialect.not_found_message()));
            }
            Err(e) => return Ok(failed_stage(&format!("failed to launch {}: {e}", dialect.binary()))),
        };
        // Counted as the workspace's while it runs, so its listeners are found (#1594).
        let _stage_pid = crate::workspace_ports::track_stage(child.id(), &ctx.workspace_path);
        emitter.notice(&format!(
            "launching {} · {}{}{}{}{}{}{}{}{}{}{}{}{}",
            dialect.binary(),
            stage.agent_model,
            dialect.effort_level(&stage.agent_model, effort).map(|e| format!(" · {e} effort")).unwrap_or_default(),
            system_prompt_label(dialect, &stage.agent_model).map(|s| format!(" · {s}")).unwrap_or_default(),
            uncompressed_replies_label(dialect, &stage.agent_model, cli_version.as_ref().and_then(|v| v.version.as_deref()))
                .map(|s| format!(" · {s}"))
                .unwrap_or_default(),
            dialect.sandbox_label(read_only, write_scope).map(|s| format!(" · {s}")).unwrap_or_default(),
            read_guard_label(reads_confined, cli_version.as_ref().and_then(|v| v.version.as_deref()))
                .map(|s| format!(" · {s}"))
                .unwrap_or_default(),
            if inner_sandbox_off { format!(" · {INNER_SANDBOX_OFF_LABEL}") } else { String::new() },
            match local_ports {
                LocalPorts::Opened(block) => format!(" · {}", local_ports_label(block)),
                _ => String::new(),
            },
            if skill_shell_off { format!(" · {SKILL_SHELL_OFF_LABEL}") } else { String::new() },
            if guarded {
                format!(" · {SHIP_GUARD_LABEL}")
            } else {
                pinned_off_label(ctx.pinned_off).filter(|_| dialect == CliDialect::Claude).map(|s| format!(" · {s}")).unwrap_or_default()
            },
            if resuming { " · resuming session" } else { "" },
            crate::orchestrator::sandbox::left_out_label(&left_out).map(|s| format!(" · {s}")).unwrap_or_default(),
            dialect.version_label(codex_version.as_deref()).map(|s| format!(" · {s}")).unwrap_or_default(),
        ));
        if let Some(cap) = max_budget_args(budget_cap).get(1) {
            emitter.notice(&format!(
                "budget cap · ${cap} for this stage — Claude Code stops at it, measured by its own \
                 estimated API-equivalent cost, which can differ from your actual bill"
            ));
        }

        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(user.as_bytes()).await;
            // drop closes stdin
        }

        let stdout = child.stdout.take().expect("stdout was piped");
        let stderr = child.stderr.take().expect("stderr was piped");

        // Drain stderr concurrently: a chatty proxy/debug log can fill the pipe
        // buffer and block the child if we only ever read stdout.
        let stderr = Stderr::collect(stderr);

        // Stream stdout line-by-line (`read_stream`): emit live progress per
        // NDJSON event and keep the final `result` event.
        // Running usage estimate from streamed assistant events, readable from
        // the cancel branch too — a stop/timeout used to record ZERO usage
        // ("unknowable mid-flight"), silently understating real spend against
        // the budget. Keyed by message id (latest usage per message wins) so
        // the CLI's one-event-per-content-block stream never double-counts a
        // multi-block turn; id-less events get a unique synthetic key.
        let streamed_usage: std::sync::Arc<parking_lot::Mutex<std::collections::HashMap<String, CliUsage>>> =
            std::sync::Arc::new(parking_lot::Mutex::new(std::collections::HashMap::new()));
        let usage_in_loop = std::sync::Arc::clone(&streamed_usage);
        // What the stage's commands are read against as they're journaled
        // (#1483): the worktree, and the credentials a label must not show.
        let evidence_scope = crate::orchestrator::evidence::stage_scope(&ctx.workspace_path);
        // Codex terminal state accumulates across the stream (there is no
        // single `result` event); shared so the timeout/salvage paths below
        // can read it too.
        let codex_accum: std::sync::Arc<parking_lot::Mutex<CodexAccum>> =
            std::sync::Arc::new(parking_lot::Mutex::new(CodexAccum { scope: evidence_scope.clone(), ..CodexAccum::default() }));
        let codex_in_loop = std::sync::Arc::clone(&codex_accum);
        // Codex stream-schema tripwire: the codex CLI's JSON contract has
        // drifted across versions and `codex_fold_event` skips unknown
        // events — parsing many JSON lines while journaling NONE of them
        // means the installed CLI speaks a schema we don't, and the live
        // pane would sit silently empty until the stage settles. Say so
        // once instead.
        let mut codex_json_lines: u32 = 0;
        let mut codex_journaled = false;
        let mut codex_schema_warned = false;
        // From `system/init`: an API-key session's rate-limit events are
        // not plan windows and never reach the plan snapshot.
        let mut auth: Option<CliAuth> = None;
        // A Claude plan wall in the stream (never for an API-key session).
        let plan_watch = std::sync::Arc::new(parking_lot::Mutex::new(PlanLimitWatch::default()));
        let plan_watch_in_loop = std::sync::Arc::clone(&plan_watch);
        // A gateway answering 401 to every retry on Claude Code 2.1.353+ (#1819).
        let gateway_watch = parking_lot::Mutex::new(GatewayAuthWatch::default());
        // A retry storm journals one line per cause per 10 s, not one per attempt.
        let mut retry_throttle = crate::orchestrator::live::RetryThrottle::default();
        // From `system/init`: the model the session runs on, when it isn't
        // the one the stage asked for (settings such as `availableModels`
        // can make Claude Code pick another). Prices a stop's estimate and
        // goes on the outcome (`CliOutcomeMeta::ran_model`).
        let ran_model: std::sync::Arc<parking_lot::Mutex<Option<String>>> =
            std::sync::Arc::new(parking_lot::Mutex::new(None));
        let ran_in_loop = std::sync::Arc::clone(&ran_model);
        // The stage's latest context reading, handed to `PersistingSink` once
        // per message (#895). Claude only: Codex's stream has no per-message
        // prompt size, so its meter stays hidden.
        // It also knows what the stage's compaction point (#1422) depends on
        // besides the window: the CLI's version and the user's own
        // auto-compact variables, as the CLI process sees them.
        let mut context_watch = ContextWatch::for_stage(cli_version.as_ref().and_then(|v| v.version.clone()));
        // A resumed Claude stage: did `--resume` come back on an empty
        // conversation? Set once, then the select below stops the attempt.
        let mut resume_watch = stage
            .resume_session
            .as_deref()
            .filter(|_| resuming && dialect == CliDialect::Claude)
            .map(|sid| ResumeWatch::new(sid, stage.resume_context_tokens));
        let empty_resume: parking_lot::Mutex<Option<EmptyResume>> = parking_lot::Mutex::new(None);
        let empty_seen = tokio::sync::Notify::new();
        // Claude Code refused a Bash command because its own sandbox couldn't
        // start (`InnerSandboxWatch`, only in a stage the profile wraps):
        // a notice, and named on a failed outcome it decided, below.
        let sandbox_watch = std::sync::Arc::new(parking_lot::Mutex::new(InnerSandboxWatch::for_stage(
            dialect,
            &ctx.exec_isolation,
        )));
        let sandbox_watch_in_loop = std::sync::Arc::clone(&sandbox_watch);
        // Claude Code warned in the stream that it couldn't save the
        // transcript (2.1.340+): a done stage drops its session, below.
        let transcript_warned = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let transcript_warned_in_loop = std::sync::Arc::clone(&transcript_warned);
        // The answer streamed after the stage's last tool call: the artifact
        // when `result` holds only its end (#1766, below).
        let final_answer = parking_lot::Mutex::new(FinalAnswerWatch::default());
        // The `result` lines so far, joined into the hand-off, and the work
        // that brings another one (#1820).
        let answers = parking_lot::Mutex::new(Answers::default());
        let background = parking_lot::Mutex::new(BackgroundWatch::default());
        let probed = cli_version.as_ref().and_then(|v| v.version.as_deref());
        // Claude Code's own unattended retry mode, when the user turned it on
        // (#1478): a reported retry delay is waited out up to the hard cap.
        let retry_watchdog = dialect == CliDialect::Claude && stage_retry_watchdog(&ctx.workspace_path);
        // A stage Claude Code routes to Bedrock waits on a slow stream as long
        // as Claude Code 2.1.354+ does (#1893); unknown version: today's window.
        let stream_idle = if dialect == CliDialect::Claude {
            stage_stream_idle_window(
                &ctx.workspace_path,
                cli_version.as_ref().and_then(|v| v.version.as_deref()),
                retry_watchdog,
            )
        } else {
            None
        };
        let limits = ReadLimits {
            stream_idle,
            ..ReadLimits::for_stage(stage_env_value("BASH_MAX_TIMEOUT_MS").as_deref(), retry_watchdog)
        };
        let on_event = |value: &Value| match dialect {
            CliDialect::Claude => {
                sandbox_watch_in_loop.lock().observe(value);
                final_answer.lock().observe(value);
                background.lock().observe(value);
                if is_result_event(value) {
                    let line = value.to_string();
                    // A `result` that held only the end of the answer: the
                    // stream's whole answer is the artifact, and the journal
                    // says so.
                    let full = final_answer.lock().rebuilt(&line, probed);
                    if full.is_some() {
                        emitter.notice(FULL_ANSWER_KEPT);
                    }
                    answers.lock().add(&full.unwrap_or(line));
                }
                gateway_watch.lock().observe(value);
                if transcript_not_saved_event(value) {
                    transcript_warned_in_loop.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                if let Some(note) = retry_watchdog_notice(value, &limits) {
                    emitter.notice(&note);
                }
                if let Some(ran) = substituted_model(&stage.agent_model, value) {
                    let catalog = crate::token_engine::catalog();
                    emitter.notice(&ran_on_notice(&stage.agent_model, &ran, catalog.as_deref()));
                    *ran_in_loop.lock() = Some(ran);
                }
                if let Some((id, u)) = usage_from_stream_event(value) {
                    let mut map = usage_in_loop.lock();
                    let key = id.unwrap_or_else(|| format!("anon-{}", map.len()));
                    map.insert(key, u);
                }
                // The window follows the stage's configured model (its `[1m]`
                // suffix included), or the model Claude Code ran it on instead.
                let window_model = ran_in_loop.lock().clone().unwrap_or_else(|| stage.agent_model.clone());
                // Claude Code compacted the stage: its reading starts over
                // (the journal says so through `entries_from_stream_event`),
                // and a dropped point may come back with the next reading.
                if context_watch.compacted(value) {
                    emitter.context_cleared();
                }
                // The point rides with the reading, and is dropped once a
                // reading clearly passes it, so the row (`get_run`) and
                // `run://context` stop claiming it alike.
                if let Some((tokens, window, point)) = context_watch.reading(value, &window_model, catalog_context_window) {
                    emitter.context_at(tokens, window, point);
                }
                if retry_throttle.allow(value, std::time::Instant::now()) {
                    for entry in crate::orchestrator::live::entries_in(value, &evidence_scope) {
                        emitter.emit_raw_entry(entry);
                    }
                }
                forward_plan_and_login(&mut auth, value, &emitter);
                if auth != Some(CliAuth::ApiKey) {
                    plan_watch_in_loop.lock().observe(value);
                }
                if let Some(why) = resume_watch.as_mut().and_then(|w| w.observe(value)) {
                    *empty_resume.lock() = Some(why);
                    empty_seen.notify_one();
                }
            }
            CliDialect::Codex => {
                codex_json_lines += 1;
                let entries = codex_fold_event(&mut codex_in_loop.lock(), value);
                codex_journaled |= !entries.is_empty();
                for entry in entries {
                    emitter.emit_raw_entry(entry);
                }
                if let Some((id, u)) = codex_usage_from_event(value) {
                    let mut map = usage_in_loop.lock();
                    let key = id.unwrap_or_else(|| format!("anon-{}", map.len()));
                    map.insert(key, u);
                }
                if !codex_journaled && !codex_schema_warned && codex_json_lines >= 10 {
                    codex_schema_warned = true;
                    emitter.notice(
                        "codex is streaming events this version of Octopush doesn't \
                         recognize — the live journal may stay quiet until the stage \
                         finishes (the work itself is unaffected)",
                    );
                }
            }
        };
        // This attempt's own usage (a resume's baseline taken off), and why
        // the baseline couldn't be trusted, if it couldn't (see `usage_since`).
        let counted_usage = || {
            usage_since(
                &streamed_usage.lock(),
                baseline,
                stage.resume_session.as_deref(),
                codex_accum.lock().session_id.as_deref(),
            )
        };
        // What the stage had answered, for one that ends failed after it.
        let known_secrets = || crate::secret_scan::known_secrets_from(&crate::settings::load_settings().unwrap_or_default());
        let answered = |outcome: &StageOutcome| {
            let line = answers.lock().kept(outcome)?;
            parse_cli_result_redacting(&line, true, stage.artifact_kind.clone(), "", &known_secrets()).ok()
        };
        let on_long_wait = |wait: LongWait| emitter.notice(&wait.notice());
        let read_loop = read_stream(stdout, dialect, limits, on_event, on_long_wait);

        // Race the child's output against the director's stop signal: poll the
        // cancel flag every ~500ms and, when set, stop the child's process
        // group (`stop_cli_child`) and fail the stage with the director message
        // and the usage streamed so far. An idle timeout fires when NO output arrives
        // for IDLE_TIMEOUT_SECS (longer while a Claude Bash/PowerShell call is
        // open, see `read_stream`); an absolute cap fires after ABS_CAP_SECS total.
        let cancel = std::sync::Arc::clone(&ctx.cancel);
        let cancel_watch = async move {
            loop {
                if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            }
        };
        let read_end = tokio::select! {
            end = read_loop => Some(end),
            _ = empty_seen.notified() => None,
            _ = cancel_watch => {
                stop_cli_child(&mut child, STOP_GRACE).await;
                // Estimated spend from the streamed assistant events — a stop
                // used to record zero and silently understate the budget.
                let (counted, drift) = counted_usage();
                let ran = ran_model.lock().clone();
                let mut out = stopped_stage(
                    dialect,
                    &crate::orchestrator::runner::unfinished_stage_error(true, 0),
                    ran.as_deref().unwrap_or(&stage.agent_model),
                    &counted,
                    codex_accum.lock().turn_open,
                );
                flag_usage_drift(&mut out, drift.as_deref(), &emitter);
                out.cli.ran_model = ran;
                let early = {
                    let work = background.lock();
                    work.running() || work.turn_open()
                };
                let answer = answered(&out);
                return Ok(keeping_answer(out, answer, early));
            }
        };
        // An empty resume is never trusted, even when the stream already
        // ended: stop it with what it streamed, and `run_stage` runs fresh.
        let empty = empty_resume.lock().take();
        let read_end = match (empty, read_end) {
            (None, Some(end)) => end,
            (why, _) => {
                stop_cli_child(&mut child, STOP_GRACE).await;
                let (counted, drift) = counted_usage();
                let ran = ran_model.lock().clone();
                let mut out = stopped_stage(
                    dialect,
                    EMPTY_RESUME_STOP,
                    ran.as_deref().unwrap_or(&stage.agent_model),
                    &counted,
                    false,
                );
                flag_usage_drift(&mut out, drift.as_deref(), &emitter);
                out.cli.ran_model = ran;
                if let Some(why) = why {
                    let has_feedback = stage.feedback.as_deref().is_some_and(|f| !f.trim().is_empty());
                    emitter.starts_fresh(&empty_resume_notice(
                        &why,
                        cli_version.as_ref().and_then(|v| v.version.as_deref()),
                        has_feedback,
                    ));
                    report.empty_resume = Some(why);
                }
                return Ok(out);
            }
        };
        let bin = dialect.binary();
        let (result_line, tail, timeout_kind, settled) = match read_end {
            ReadEnd::Eof(r, t) => (r, t, None, false),
            ReadEnd::Idle(r, t, stall) => {
                let known = cli_version.as_ref().and_then(|v| v.version.as_deref());
                let msg = retry_watchdog_timeout_message(&stall, &limits)
                    .or_else(|| slow_stream_timeout_message(&stall, &limits))
                    .unwrap_or_else(|| idle_timeout_message(&stall, known));
                (r, t, Some(msg), false)
            }
            ReadEnd::AbsCap(r, t) => (r, t, Some("exceeded the 60-minute cap".to_string()), false),
            ReadEnd::Settled(r, t) => (Some(r), t, None, true),
        };
        // Is there a salvageable terminal state? Claude: a captured `result`
        // line (authoritative — the CLI declared itself finished). Codex has
        // NO terminal event: an accumulated assistant message on a TIMEOUT is
        // just the last narration of a stalled run, not proof of completion —
        // promoting it to a Done artifact would hand half-finished work
        // downstream unmarked. A stalled codex stage therefore fails honestly
        // (the journal keeps its messages; Accept-partial salvages them).
        let has_terminal = match dialect {
            CliDialect::Claude => result_line.is_some(),
            CliDialect::Codex => false,
        };
        if let (Some(kind), false) = (timeout_kind.as_deref(), has_terminal) {
            stop_cli_child(&mut child, STOP_GRACE).await;
            let (counted, drift) = counted_usage();
            let ran = ran_model.lock().clone();
            let mut out = stopped_stage(
                dialect,
                &format!("{bin} {kind}"),
                ran.as_deref().unwrap_or(&stage.agent_model),
                &counted,
                codex_accum.lock().turn_open,
            );
            flag_usage_drift(&mut out, drift.as_deref(), &emitter);
            out.cli.ran_model = ran;
            return Ok(out);
        }
        // Settled: the CLI declared itself finished and then stayed open on
        // background work it started — the `result` is the hand-off.
        let salvaged = timeout_kind.is_some() || settled;

        // When we salvaged a result from a slow-EOF idle/cap or a settle, the
        // child may still be lingering — stop its whole process group (so the
        // dev servers it started go too) instead of blocking on wait(), and
        // trust the result event's own is_error (same rationale as the
        // existing wait-hiccup comment). Otherwise (clean EOF) wait normally.
        let exit_success = if salvaged {
            stop_cli_child(&mut child, STOP_GRACE).await;
            if settled {
                emitter.notice("stage finished · stopped background work it left running");
            }
            true
        } else {
            child.wait().await.map(|s| s.success()).unwrap_or(true)
        };
        let stderr_out = stderr.text(std::time::Duration::from_secs(5)).await;

        // Question-as-result guard (both dialects): a Done outcome whose text
        // is a person-addressed question becomes a director block — the
        // question must reach the human, not the next stage's prompt disguised
        // as a result. Verdict-bearing reviews are exempt (they finished; the
        // verdict drives the loop).
        let apply_question_guard = |mut outcome: StageOutcome| -> StageOutcome {
            if matches!(outcome.status, StageStatus::Done) && outcome.verdict.is_none() {
                if let Some(ask) = detect_trailing_question(&outcome.artifact.text) {
                    emitter.notice(&format!(
                        "the agent ended with a question — pausing for the director: {}",
                        ask.questions[0].question
                    ));
                    outcome.status = StageStatus::AwaitingCheckpoint;
                    outcome.blocked = Some(ask);
                }
            }
            outcome
        };

        let result_line = result_line.map(|line| answers.lock().line.clone().unwrap_or(line));
        // Claude Code before 2.1.354 exits 1 when a usage-limit update comes
        // after its answer (#2007): the stage finished, so the exit doesn't count.
        let late_exit = !exit_success
            && matches!(dialect, CliDialect::Claude)
            && result_line.as_deref().is_some_and(|line| exited_after_answer(line, &stderr_out));
        if late_exit {
            emitter.notice(&exited_after_answer_note(cli_version.as_ref().and_then(|v| v.version.as_deref())));
        }
        let exit_success = exit_success || late_exit;
        // The answer came before the results of work that was still running.
        let cut = result_line.as_ref().and_then(|_| background.lock().cut(salvaged, timeout_kind.is_some(), &stderr_out));
        if let Some(what) = cut {
            emitter.notice(&background_cut_line(what));
        }
        // Work or a turn that outlived the last `result` isn't in its cost.
        let spent_after = cut.is_some() || background.lock().turn_open();

        match dialect {
            CliDialect::Codex => {
                let accum = codex_accum.lock().clone();
                let total = sum_usage(&streamed_usage.lock());
                let (counted, drift) = counted_usage();
                let u = sum_usage(&counted);
                let mut outcome = build_codex_outcome(
                    &accum,
                    u,
                    exit_success,
                    stage.artifact_kind.clone(),
                    &stage.agent_model,
                    &stderr_out,
                );
                outcome.cli.session_usage = codex_session_usage(&accum, &total);
                flag_usage_drift(&mut outcome, drift.as_deref(), &emitter);
                if resuming {
                    report.resume_failure = codex_resume_failure(
                        stage.resume_session.as_deref().unwrap_or_default(),
                        &accum,
                        matches!(outcome.status, StageStatus::Failed),
                        &stderr_out,
                    );
                }
                Ok(apply_question_guard(outcome))
            }
            CliDialect::Claude => match result_line {
                Some(line) => match parse_cli_result_redacting(
                    &line,
                    exit_success,
                    stage.artifact_kind.clone(),
                    &stderr_out,
                    &known_secrets(),
                ) {
                    Ok(mut outcome) => {
                        outcome.cli.ran_model = ran_model.lock().clone();
                        if spent_after {
                            let ran = outcome.cli.ran_model.as_deref().unwrap_or(&stage.agent_model);
                            let streamed = failed_stage_with_usage("", ran, &counted_usage().0);
                            outcome.cli.usage_unreported |= streamed.error.as_deref().is_some_and(is_usage_unreported);
                            outcome = with_greater_spend(outcome, &streamed);
                        }
                        for call in &outcome.cli.refused_calls {
                            emitter.notice(&refused_notice(call));
                        }
                        if let Some(note) = worktree_path_refusal_note(
                            &outcome.cli.refused_calls,
                            cli_version.as_ref().and_then(|v| v.version.as_deref()),
                        ) {
                            emitter.notice(note);
                        }
                        let outcome = with_known_bad_release(
                            outcome,
                            &stage.agent_model,
                            cli_version.as_ref().and_then(|v| v.version.as_deref()),
                        );
                        let outcome =
                            with_thrash_version_note(outcome, cli_version.as_ref().and_then(|v| v.version.as_deref()));
                        let (refused, decisive) = {
                            let w = sandbox_watch.lock();
                            (w.refused(), w.decisive())
                        };
                        if refused {
                            emitter.notice(INNER_SANDBOX_OFF);
                        }
                        let outcome = apply_account_switch_refused(
                            outcome,
                            resuming,
                            switch_allowed,
                            result_ran_turns(&line),
                            &format!("{line}\n{stderr_out}"),
                        );
                        let watch = plan_watch.lock();
                        let outcome = name_inner_sandbox_off(
                            apply_sign_in_expired(
                                apply_plan_limit(with_free_space(outcome, || free_bytes(&ctx.workspace_path)), &watch),
                                &watch,
                            ),
                            decisive,
                        );
                        let outcome = apply_gateway_key_refused(
                            outcome,
                            &gateway_watch.lock(),
                            cli_version.as_ref().and_then(|v| v.version.as_deref()),
                            stage_has_custom_base_url(),
                        );
                        let ran = outcome.cli.ran_model.clone();
                        let outcome = apply_model_rule_refused(outcome, &stage.agent_model, ran.as_deref(), &stderr_out);
                        let warned = transcript_warned.load(std::sync::atomic::Ordering::Relaxed);
                        let mut outcome = drop_unsaved_transcript(outcome, warned);
                        let early_pass = outcome.verdict == Some(crate::orchestrator::types::ReviewVerdict::Pass)
                            && (cut.is_some() || answers.lock().early_pass);
                        if early_pass {
                            emitter.notice(EARLY_PASS);
                            outcome.verdict = None;
                        }
                        let outcome = with_background_notes(apply_question_guard(outcome), cut, early_pass);
                        let answer = answered(&outcome);
                        Ok(keeping_answer(outcome, answer, true))
                    }
                    Err(_) => Ok(failed_stage(&format!(
                        "claude produced no parseable result: {}",
                        failure_detail(&stderr_out, &line)
                    ))),
                },
                // No result event, but stderr carries Claude Code's own
                // "Sandbox required but unavailable … failed validation" line.
                None if !exit_success && refused_setting(None, &stderr_out, None).is_some() => {
                    let line = refused_setting(None, &stderr_out, None).unwrap_or_default();
                    Ok(failed_stage(&settings_refused_error(&line, &stderr_out)))
                }
                // No result event, but stderr names a skill or command that
                // couldn't build its prompt (#1669).
                None if !exit_success && skill_prompt_failure(None, "", &stderr_out).is_some() => {
                    let f = skill_prompt_failure(None, "", &stderr_out).expect("checked above");
                    Ok(failed_stage(&skill_prompt_failed_error(&f, &stderr_out)))
                }
                None => {
                    let recent = tail.into_iter().collect::<Vec<_>>().join("\n");
                    let fallback = if recent.trim().is_empty() {
                        "claude emitted no result event"
                    } else {
                        &recent
                    };
                    // A crashed or killed CLI still burned what it streamed;
                    // so did one that finished and lost its output (#1360).
                    let (counted, drift) = counted_usage();
                    let ran = ran_model.lock().clone();
                    let mut out = claude_no_result_stage(
                        &failure_detail(&stderr_out, fallback),
                        ran.as_deref().unwrap_or(&stage.agent_model),
                        &counted,
                        exit_success,
                        cli_version.as_ref().and_then(|v| v.version.as_deref()),
                    );
                    flag_usage_drift(&mut out, drift.as_deref(), &emitter);
                    out.cli.ran_model = ran;
                    let out = with_known_bad_release(
                        out,
                        &stage.agent_model,
                        cli_version.as_ref().and_then(|v| v.version.as_deref()),
                    );
                    let (refused, decisive) = {
                        let w = sandbox_watch.lock();
                        (w.refused(), w.decisive())
                    };
                    if refused {
                        emitter.notice(INNER_SANDBOX_OFF);
                    }
                    // No result line to count turns: output it streamed
                    // means a turn ran.
                    let ran_turns = out.output_tokens > 0;
                    let out = apply_account_switch_refused(out, resuming, switch_allowed, ran_turns, &stderr_out);
                    let watch = plan_watch.lock();
                    let out = name_inner_sandbox_off(apply_sign_in_expired(apply_plan_limit(out, &watch), &watch), decisive);
                    let out = apply_gateway_key_refused(
                        out,
                        &gateway_watch.lock(),
                        cli_version.as_ref().and_then(|v| v.version.as_deref()),
                        stage_has_custom_base_url(),
                    );
                    let ran = out.cli.ran_model.clone();
                    Ok(apply_model_rule_refused_by_stderr(out, &stage.agent_model, ran.as_deref(), &stderr_out))
                }
            },
        }
    }
}

/// What [`CliRunner::run_attempt`] tells [`CliRunner::run_stage`] beyond
/// the outcome.
#[derive(Debug, Default)]
pub(crate) struct AttemptReport {
    /// Why a `codex exec resume` attempt counts as failed to resume (see
    /// [`codex_resume_failure`]); `None` on a fresh run, a resume that
    /// worked, or a stop/timeout (never retried).
    pub resume_failure: Option<String>,
    /// A `claude -p --resume` that came back on an empty conversation
    /// ([`ResumeWatch`]): the attempt was stopped and the stage runs fresh.
    pub empty_resume: Option<EmptyResume>,
}

/// Why a Codex stage with a session to resume runs fresh without trying:
/// the installed `codex` has no `exec resume` (the help probe), or the
/// session's reported total is unknown, so the resumed run's thread-wide
/// usage couldn't be told apart from what was already counted. Pure.
pub fn codex_resume_skip_reason(exec_resume_supported: bool, baseline_known: bool) -> Option<&'static str> {
    if !exec_resume_supported {
        Some("the installed Codex CLI has no `codex exec resume`")
    } else if !baseline_known {
        Some("its earlier run never reported usage, so the resumed run's cost couldn't be counted")
    } else {
        None
    }
}

/// Why a finished `codex exec resume` attempt didn't resume, so the stage
/// should run fresh once; `None` when it did. Two cases:
/// - Codex streamed a different session id than the one asked for (a
///   UUID is resumed as is in 0.169.0, so this is a guard, not an expected path);
/// - the attempt failed before any assistant message: an unknown session
///   (exit 1, no JSONL, `thread/resume failed: no rollout found …` on
///   stderr), an argument error, or a `turn.failed` on the first request
///   (e.g. the resumed history no longer fits the context window).
/// A failure after an assistant message is the stage's own outcome, and so
/// is an OpenAI spend limit or Codex's "Not logged in": they belong to the
/// account, not the session, so a fresh run would meet them too. Pure.
pub(crate) fn codex_resume_failure(requested: &str, accum: &CodexAccum, failed: bool, stderr: &str) -> Option<String> {
    if accum.spend_limit.is_some() || (failed && accum.error.is_none() && codex_not_logged_in(stderr)) {
        return None;
    }
    if let Some(got) = accum.session_id.as_deref().filter(|got| *got != requested) {
        return Some(format!("Codex answered with session {got}, not {requested}"));
    }
    if !failed || accum.final_message.is_some() {
        return None;
    }
    let stderr_error = stderr
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with("Error:") || l.starts_with("error:"))
        .map(|l| l.trim_start_matches("Error:").trim_start_matches("error:").trim().to_string());
    Some(
        accum
            .error
            .clone()
            .or(stderr_error)
            .unwrap_or_else(|| "it failed before any assistant message".to_string()),
    )
}

/// True when a [`codex_resume_failure`] reason is clearly about resuming the
/// session itself: another session id, an unknown session (`no rollout
/// found`, `thread/resume`), an argument error on `codex exec resume`, or a
/// resumed history that no longer fits the context window. Anything else
/// (quota, auth, network…) is a failure that happened to hit the resumed
/// run, not proof the session can't be continued. Pure.
pub(crate) fn is_resume_problem(why: &str) -> bool {
    let w = why.to_ascii_lowercase();
    w.starts_with("codex answered with session")
        || w.contains("no rollout found")
        || w.contains("thread/resume")
        || w.contains("unexpected argument")
        || w.contains("context window")
}

/// The journal line before a failed resume's fresh run: "could not resume"
/// only when the reason is a resume problem ([`is_resume_problem`]),
/// otherwise a neutral "failed before answering on the resumed session". Pure.
pub(crate) fn codex_resume_failure_notice(why: &str) -> String {
    if is_resume_problem(why) {
        format!(
            "Codex could not resume this stage's session ({why}). Running the stage fresh once, with the feedback in the prompt."
        )
    } else {
        format!(
            "Codex failed before answering on the resumed session ({why}); running fresh once, with the feedback in the prompt."
        )
    }
}

/// The first Claude Code whose `--resume` no longer opens an empty session
/// (2.1.330: "Fixed `--continue` and `--resume` opening an empty session or
/// failing"). Older CLIs can answer a resume on a blank conversation.
pub const CLAUDE_EMPTY_RESUME_FIX: &str = "2.1.330";

/// A resumed Claude stage's first reply must have read at least this share of
/// the context its session last reported, or it came back empty.
pub(crate) const EMPTY_RESUME_SHARE_PCT: u64 = 15;

/// The floor when the session's last context isn't known.
pub(crate) const EMPTY_RESUME_MIN_TOKENS: u64 = 8_000;

/// Why a `claude -p --resume <id>` came back on an empty conversation.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum EmptyResume {
    /// `system/init` named another session than the one passed to `--resume`.
    OtherSession { requested: String, got: String },
    /// The first top-level reply read less context than `floor`.
    SmallContext { tokens: u64, floor: u64 },
}

/// Watches a resumed Claude stage's stream for an empty resume: decides once,
/// on the `system/init` session id, then on the first top-level assistant
/// message's context size ([`context_from_stream_event`]). The stage's own
/// `compact_boundary` before that reply makes it stand down with no verdict.
#[derive(Debug)]
pub(crate) struct ResumeWatch {
    requested: String,
    /// The context the session last reported (`None` when none was recorded).
    prior_context: Option<u64>,
    decided: bool,
    /// The stage's own `compact_boundary` came before the first reply.
    compacted: bool,
}

impl ResumeWatch {
    pub(crate) fn new(requested: &str, prior_context: Option<u64>) -> Self {
        Self { requested: requested.to_string(), prior_context, decided: false, compacted: false }
    }

    /// The least context a real continuation's first reply reads: 15% of the
    /// session's last reading, or 8K tokens when none was recorded. Pure.
    pub(crate) fn floor(prior_context: Option<u64>) -> u64 {
        match prior_context.filter(|p| *p > 0) {
            Some(p) => p * EMPTY_RESUME_SHARE_PCT / 100,
            None => EMPTY_RESUME_MIN_TOKENS,
        }
    }

    /// Feed one stream event; `Some` once, when the resume came back empty.
    pub(crate) fn observe(&mut self, v: &Value) -> Option<EmptyResume> {
        if self.decided {
            return None;
        }
        if is_init_event(v) {
            let got = v.get("session_id").and_then(Value::as_str).filter(|s| !s.is_empty())?;
            if got != self.requested {
                self.decided = true;
                return Some(EmptyResume::OtherSession { requested: self.requested.clone(), got: got.to_string() });
            }
            return None;
        }
        // The stage's own compaction before its first reply: that reply reads
        // the summary, so its size says nothing about the resume (#1443).
        if is_stage_compact_boundary(v) {
            self.compacted = true;
            return None;
        }
        let (tokens, _) = context_from_stream_event(v)?;
        self.decided = true;
        if self.compacted {
            return None;
        }
        let floor = Self::floor(self.prior_context);
        (tokens < floor).then_some(EmptyResume::SmallContext { tokens, floor })
    }
}

/// `142000` → `142k`; under 1,000 as is. Pure.
fn short_tokens(t: u64) -> String {
    if t < 1_000 {
        t.to_string()
    } else {
        format!("{}k", t / 1_000)
    }
}

/// The journal line for an empty resume before the stage reruns fresh; on a
/// known CLI older than [`CLAUDE_EMPTY_RESUME_FIX`] it names the update
/// (an unknown version never does, like [`idle_timeout_message`]). It names
/// the answers only when the fresh rerun carries feedback (an answered block;
/// a plain Resume has none). Pure.
pub(crate) fn empty_resume_notice(why: &EmptyResume, cli_version: Option<&str>, has_feedback: bool) -> String {
    let detail = match why {
        EmptyResume::OtherSession { requested, got } => format!(
            "it started session {} instead of {}",
            got.chars().take(8).collect::<String>(),
            requested.chars().take(8).collect::<String>()
        ),
        EmptyResume::SmallContext { tokens, floor } => format!(
            "its first reply read {} tokens of context, under the {} a continuation reads",
            short_tokens(*tokens),
            short_tokens(*floor)
        ),
    };
    let with = if has_feedback { "its full input and your answers" } else { "its full input" };
    let mut msg = format!(
        "resume came back empty: Claude Code opened a new conversation ({detail}). \
         The stage runs fresh, with {with}."
    );
    if cli_version.is_some_and(|v| crate::agent_adapter::version_below(v, CLAUDE_EMPTY_RESUME_FIX)) {
        msg.push_str(&format!(
            " Claude Code {CLAUDE_EMPTY_RESUME_FIX} fixes --resume opening an empty session; update Claude Code."
        ));
    }
    msg
}

/// The stage error of a resumed attempt stopped as empty (replaced by the
/// fresh run's outcome; kept on the outcome if that run never happens).
pub(crate) const EMPTY_RESUME_STOP: &str = "stopped: the resumed Claude Code session came back empty";

/// `map`'s usage with `baseline` (the session's earlier reported total)
/// taken off, as one entry; `map` unchanged without a baseline. A resumed
/// Codex run's `turn.completed` reports the thread's running total (openai/codex
/// `exec/src/event_processor_with_jsonl_output.rs` `usage_from_last_total`,
/// seeded from the rollout on resume), so without this the earlier runs'
/// tokens, already retired onto the run, would be counted again.
///
/// The subtraction is only trusted when the stream is the requested
/// session's continuation. When Codex answered with another session id
/// (`got` ≠ `requested`), or any field of the reported total is below the
/// baseline (usage drift), nothing is subtracted: `map` comes back unchanged
/// with `Some(why)`, and the caller flags the stage `usage_unreported` and
/// journals `why` — the raw usage may double-count, but the stage never
/// records ~0 for work it really did. Pure.
pub(crate) fn usage_since(
    map: &std::collections::HashMap<String, CliUsage>,
    baseline: Option<crate::orchestrator::types::SessionUsage>,
    requested: Option<&str>,
    got: Option<&str>,
) -> (std::collections::HashMap<String, CliUsage>, Option<String>) {
    let Some(b) = baseline else { return (map.clone(), None) };
    if map.is_empty() {
        return (map.clone(), None);
    }
    if let (Some(req), Some(got)) = (requested, got) {
        if req != got {
            return (
                map.clone(),
                Some(format!(
                    "Codex reported usage for session {got}, not the resumed {req}, so its earlier total wasn't subtracted"
                )),
            );
        }
    }
    let t = sum_usage(map);
    let Some(d) = session_usage_of(&t).since(&b) else {
        return (
            map.clone(),
            Some(
                "the resumed session's reported total is below what it had reported before, so the earlier total wasn't subtracted"
                    .to_string(),
            ),
        );
    };
    (
        std::collections::HashMap::from([(
            "resumed".to_string(),
            CliUsage {
                input_tokens: d.input_tokens,
                output_tokens: d.output_tokens,
                cache_read_input_tokens: d.cache_read_tokens,
                cache_creation_input_tokens: d.cache_creation_tokens,
                ..t
            },
        )]),
        None,
    )
}

/// The journal line for a resumed Codex run whose usage couldn't be taken
/// off its earlier total (see [`usage_since`]).
pub(crate) fn usage_drift_notice(why: &str) -> String {
    format!("Usage not reported exactly: {why}. This attempt counts the session's raw usage, which may include earlier runs.")
}

fn session_usage_of(u: &CliUsage) -> crate::orchestrator::types::SessionUsage {
    crate::orchestrator::types::SessionUsage {
        input_tokens: u.input_tokens,
        output_tokens: u.output_tokens,
        cache_read_tokens: u.cache_read_input_tokens,
        cache_creation_tokens: u.cache_creation_input_tokens,
    }
}

/// The running total a Codex session reported by the end of an attempt
/// (`total` = the raw stream sum, before any baseline is taken off), kept as
/// the next resume's baseline. `None` when it's unknown: no session id, no
/// usage, or a last turn that never completed. Pure.
pub(crate) fn codex_session_usage(accum: &CodexAccum, total: &CliUsage) -> Option<crate::orchestrator::types::SessionUsage> {
    (accum.session_id.is_some() && !accum.turn_open && *total != CliUsage::default()).then(|| session_usage_of(total))
}

/// Flag `outcome`'s spend as not exactly reported and journal why, when
/// [`usage_since`] couldn't subtract the resume baseline.
fn flag_usage_drift(
    outcome: &mut StageOutcome,
    drift: Option<&str>,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
) {
    if let Some(why) = drift {
        outcome.cli.usage_unreported = true;
        outcome.cli.usage_unreported_journaled = true;
        emitter.notice(&usage_drift_notice(why));
    }
}

/// The outcome of a failed resume followed by its fresh run: the fresh run's
/// result, with the failed attempt's spend added (it was really burned) and
/// its unknown spend, if any, still flagged. Pure.
pub(crate) fn merge_resume_fallback(resumed: StageOutcome, mut fresh: StageOutcome) -> StageOutcome {
    fresh.input_tokens += resumed.input_tokens;
    fresh.output_tokens += resumed.output_tokens;
    fresh.cache_read_tokens += resumed.cache_read_tokens;
    fresh.cache_creation_tokens += resumed.cache_creation_tokens;
    fresh.cost_usd += resumed.cost_usd;
    // A stop marker in the resumed error was never journaled (its error is
    // dropped), so only drift-only unknowns on both sides skip the generic line.
    let resumed_stopped = resumed.error.as_deref().is_some_and(is_usage_unreported);
    let unjournaled = |cli: &crate::orchestrator::types::CliOutcomeMeta|cli.usage_unreported && !cli.usage_unreported_journaled;
    let journaled = !resumed_stopped && !unjournaled(&resumed.cli) && !unjournaled(&fresh.cli);
    fresh.cli.usage_unreported |= resumed.cli.usage_unreported || resumed_stopped;
    fresh.cli.usage_unreported_journaled = fresh.cli.usage_unreported && journaled;
    fresh
}

/// A failed Claude stage on a gateway model ([`is_gateway_model`]) whose
/// error is a `max_tokens` one, on a
/// `cli_version` that is a known bad release: the error names that release
/// and asks for the update first ([`crate::agent_adapter::known_bad_stage_error`]).
/// Any other outcome is unchanged.
pub(crate) fn with_known_bad_release(mut outcome: StageOutcome, model: &str, cli_version: Option<&str>) -> StageOutcome {
    if !matches!(outcome.status, StageStatus::Failed) {
        return outcome;
    }
    let named = outcome.error.as_deref().and_then(|e| {
        crate::agent_adapter::known_bad_stage_error(
            e,
            cli_version,
            is_gateway_model(model),
            crate::agent_adapter::CLAUDE_KNOWN_BAD_RELEASES,
        )
    });
    if let Some(e) = named {
        outcome.error = Some(e);
    }
    outcome
}

/// Preview (≤400 chars) of stderr if it has content, else of `fallback`
/// (the unparseable result line or recent stdout tail) — for failure messages.
fn failure_detail(stderr: &str, fallback: &str) -> String {
    let src = if stderr.trim().is_empty() { fallback } else { stderr };
    src.chars().take(400).collect()
}

/// Last `n` non-empty lines of stderr, joined — appended to a failure message
/// when claude itself gave no detail. Empty string when stderr is blank.
fn stderr_tail(stderr: &str, n: usize) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

/// Sum the per-message usage map into one total (see `usage_from_stream_event`).
pub(crate) fn sum_usage(map: &std::collections::HashMap<String, CliUsage>) -> CliUsage {
    let mut total = CliUsage::default();
    for u in map.values() {
        total.add(u);
    }
    total
}

/// The streamed per-message usage priced as an estimate ([`streamed_estimate`]).
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct StreamedEstimate {
    /// The tokens to record: every message's when none could be priced,
    /// otherwise only the priced messages' (so the baseline never re-prices
    /// tokens whose cost is unknown and reports them as saved).
    pub(crate) usage: CliUsage,
    pub(crate) cost_usd: f64,
    /// The (model, speed) groups that have tokens but no price, as `model`
    /// or `model (fast)`, sorted and deduplicated. Empty when the estimate is
    /// complete, and also when every token is the stage's own unpriced model
    /// at standard speed (the ledger already reads that stage "unpriced" from
    /// its model). Token-less groups and CLI placeholder models such as
    /// `<synthetic>` are never listed.
    pub(crate) unpriced: Vec<String>,
}

/// The estimated cost of the streamed per-message usage. Messages are
/// grouped by (model, speed) — each message's own `message.model` (a
/// subagent may run on another model), falling back to the stage's `model` —
/// and each group is priced for its own model through the normal catalog:
/// standard speed at the model's price, fast mode at its fast rate
/// (`token_engine::prices_at_speed`). Inside a group each Claude message is
/// priced on its own (`token_engine::request_cost_split`), so a request over
/// a long-prompt threshold (Haiku 5.5 past 100K) pays its own tier; a Codex
/// turn total spans many requests and keeps the base tier. A group with no price (an unknown
/// model, or fast mode on a model with no fast rate) is never billed at
/// another rate and never read as free: it lands in `unpriced`, except a
/// stage whose usage is all its own unpriced model at standard speed — the
/// ledger already reads that stage "unpriced" from its model. A group with
/// no tokens, or on a CLI placeholder model (`<synthetic>`, which Claude Code
/// stamps on its own error messages), billed nothing and is never unpriced.
pub(crate) fn streamed_estimate(model: &str, map: &std::collections::HashMap<String, CliUsage>) -> StreamedEstimate {
    use crate::token_engine::{normalize_model_id, prices_at_speed, prices_for, request_cost_split, SPEED_FAST};
    let stage = normalize_model_id(model);
    let mut groups: std::collections::BTreeMap<(String, bool), (String, CliUsage, Vec<&CliUsage>)> =
        std::collections::BTreeMap::new();
    for u in map.values() {
        let m = u.model.as_deref().unwrap_or(model);
        let entry = groups
            .entry((normalize_model_id(m), u.fast))
            .or_insert_with(|| (m.to_string(), CliUsage::default(), Vec::new()));
        entry.1.add(u);
        entry.2.push(u);
    }
    let mut all = CliUsage::default();
    let mut priced = CliUsage::default();
    let mut any_priced = false;
    let mut cost = 0.0;
    let mut unpriced = Vec::new();
    let mut only_stage_model_unpriced = true;
    for ((key, fast), (m, u, messages)) in &groups {
        all.add(u);
        let speed = if *fast { Some(SPEED_FAST) } else { None };
        match prices_at_speed(m, prices_for(m), speed) {
            Some(p) => {
                any_priced = true;
                priced.add(u);
                for one in messages {
                    let (i, o, r, w, w1h) = (
                        one.input_tokens,
                        one.output_tokens,
                        one.cache_read_input_tokens,
                        one.cache_creation_input_tokens,
                        one.cache_creation_1h_input_tokens,
                    );
                    cost += if one.one_request { request_cost_split(m, p, i, o, r, w, w1h) } else { p.cost_split(i, o, r, w, w1h) };
                }
            }
            None if u.total() == 0 || m.starts_with('<') => {}
            None => {
                only_stage_model_unpriced &= !*fast && *key == stage;
                unpriced.push(if *fast { format!("{m} (fast)") } else { m.clone() });
            }
        }
    }
    if only_stage_model_unpriced && !any_priced {
        unpriced.clear();
    }
    unpriced.sort();
    unpriced.dedup();
    StreamedEstimate { usage: if any_priced { priced } else { all }, cost_usd: cost, unpriced }
}

/// [`streamed_estimate`]'s cost alone.
#[cfg(test)]
pub(crate) fn streamed_cost(model: &str, map: &std::collections::HashMap<String, CliUsage>) -> f64 {
    streamed_estimate(model, map).cost_usd
}

/// A failed outcome carrying the ESTIMATED usage summed from the streamed
/// assistant events (no terminal `result` event arrived to be authoritative).
/// Cost is priced through the normal catalog ([`streamed_estimate`]) so the
/// run meter and budget see the burned spend instead of zero; a part it
/// can't price appends [`USAGE_UNPRICED`] (with the models) to the error, so
/// the stage reads "+ usage not reported" instead of a smaller total.
fn failed_stage_with_usage(msg: &str, model: &str, map: &std::collections::HashMap<String, CliUsage>) -> StageOutcome {
    let est = streamed_estimate(model, map);
    let msg = if est.unpriced.is_empty() {
        msg.to_string()
    } else {
        format!("{msg}\n{USAGE_UNPRICED} ({})", est.unpriced.join(", "))
    };
    let u = est.usage;
    let mut out = failed_stage(&msg);
    out.input_tokens = u.input_tokens;
    out.output_tokens = u.output_tokens;
    out.cache_read_tokens = u.cache_read_input_tokens;
    out.cache_creation_tokens = u.cache_creation_input_tokens;
    out.cost_usd = est.cost_usd;
    out
}

/// The outcome of a stage stopped before it finished (director stop, stall,
/// 60-minute cap): the streamed usage priced as an estimate. A Codex stage
/// whose last turn never completed (`turn_open`) or that streamed no usage
/// event never reported those tokens — its error carries [`USAGE_UNREPORTED`]
/// so its cost reads unknown (or "+ usage not reported") instead of a total.
pub(crate) fn stopped_stage(
    dialect: CliDialect,
    msg: &str,
    model: &str,
    map: &std::collections::HashMap<String, CliUsage>,
    turn_open: bool,
) -> StageOutcome {
    if dialect == CliDialect::Codex && (turn_open || map.is_empty()) {
        return failed_stage_with_usage(&format!("{msg}\n{USAGE_UNREPORTED}"), model, map);
    }
    failed_stage_with_usage(msg, model, map)
}

/// The first Claude Code release whose `claude -p` keeps the end of a
/// successful run's piped output on macOS and Linux. Before it, a stage that
/// finished can lose its final `result` line and exit 0 (#1360).
pub const CLAUDE_LOST_OUTPUT_FIX: &str = "2.1.333";

/// The first Claude Code release whose `claude -p` exits 0 when a usage-limit
/// update arrives after the run's `result`. Before it, such a run wrote
/// [`NO_MESSAGES_RETURNED`] to stderr and exited 1 (#2007).
pub const CLAUDE_LATE_LIMIT_EXIT_FIX: &str = "2.1.354";

/// What Claude Code before [`CLAUDE_LATE_LIMIT_EXIT_FIX`] writes to stderr
/// when it exits 1 after its answer.
pub const NO_MESSAGES_RETURNED: &str = "No messages returned from query";

/// The journal's note on a stage whose CLI exited 1 after its answer.
pub const EXITED_AFTER_ANSWER: &str = "Claude Code exited 1 after its answer";

/// [`EXITED_AFTER_ANSWER`], naming the fix only when `cli_version` is known
/// to be older than [`CLAUDE_LATE_LIMIT_EXIT_FIX`]. Pure.
pub(crate) fn exited_after_answer_note(cli_version: Option<&str>) -> String {
    let old = cli_version.is_some_and(|v| crate::agent_adapter::version_below(v, CLAUDE_LATE_LIMIT_EXIT_FIX));
    if old {
        format!("{EXITED_AFTER_ANSWER} (fixed in {CLAUDE_LATE_LIMIT_EXIT_FIX})")
    } else {
        EXITED_AFTER_ANSWER.to_string()
    }
}

/// True when a Claude stage that exited non-zero had already given its
/// answer: its `result` is a success with text, and stderr carries
/// [`NO_MESSAGES_RETURNED`]. The answer stands; the exit code doesn't. Pure.
pub(crate) fn exited_after_answer(result_line: &str, stderr: &str) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(result_line.trim()) else {
        return false;
    };
    v.get("subtype").and_then(Value::as_str) == Some("success")
        && v.get("is_error").and_then(Value::as_bool) == Some(false)
        && v.get("result").and_then(Value::as_str).is_some_and(|t| !t.trim().is_empty())
        && stderr.contains(NO_MESSAGES_RETURNED)
}

/// The start of the error of a Claude stage that exited 0 with no `result`
/// line on a CLI before [`CLAUDE_LOST_OUTPUT_FIX`]; `stageHalt.ts` reads it.
pub const OUTPUT_LOST: &str = "Claude Code finished but its last output was lost";

/// True when a stage error is a lost-output halt ([`claude_no_result_stage`]):
/// the drive must not escalate it — the work is done and in the workspace,
/// and a stronger model would only redo it.
pub fn is_output_lost(error: &str) -> bool {
    error.starts_with(OUTPUT_LOST)
}

/// The outcome of a Claude stage whose stream reached EOF with no `result`
/// line, with the streamed usage priced as an estimate
/// ([`failed_stage_with_usage`]) instead of $0. A process that exited 0 on a
/// `cli_version` before [`CLAUDE_LOST_OUTPUT_FIX`] finished and lost its
/// output ([`OUTPUT_LOST`]); anything else is a crashed or killed CLI, not a
/// stop: "claude produced no result: `detail`".
pub(crate) fn claude_no_result_stage(
    detail: &str,
    model: &str,
    map: &std::collections::HashMap<String, CliUsage>,
    exit_success: bool,
    cli_version: Option<&str>,
) -> StageOutcome {
    if exit_success && cli_version.is_some_and(|v| crate::agent_adapter::version_below(v, CLAUDE_LOST_OUTPUT_FIX)) {
        return failed_stage_with_usage(
            &format!(
                "{OUTPUT_LOST} (fixed in Claude Code {CLAUDE_LOST_OUTPUT_FIX}). The stage's changes are in the workspace."
            ),
            model,
            map,
        );
    }
    failed_stage_with_usage(&format!("claude produced no result: {detail}"), model, map)
}

pub(crate) fn failed_stage(msg: &str) -> StageOutcome {
    StageOutcome {
        cli: Default::default(),
        peer_spend: Vec::new(),
        artifact: StageArtifact {
            kind: ArtifactKind::Note,
            text: String::new(),
            payload: None,
            refs_worktree: false,
        },
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: 0.0,
        status: StageStatus::Failed,
        tool_calls: vec![],
        error: Some(msg.to_string()),
        verdict: None,
        session_id: None,
        blocked: None,
                blocked_transcript: None,
    }
}

/// The login-shell probe is bounded and its fallback keeps the common dirs
/// (#1087, #1090).
#[cfg(test)]
mod login_probe_tests {
    use super::*;

    /// An executable `/bin/sh` script standing in for the user's `$SHELL`.
    fn stub_shell(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let file = dir.join("shell");
        std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file
    }

    #[test]
    fn the_probe_reads_the_env_a_shell_prints() {
        let dir = tempfile::tempdir().unwrap();
        let shell = stub_shell(dir.path(), "printf 'PATH=/opt/x/bin\\000OCTO_1087=1\\000'");
        let env = probe_login_shell_env(shell.to_str().unwrap(), std::time::Duration::from_secs(5));
        assert_eq!(env, vec![("PATH".to_string(), "/opt/x/bin".to_string()), ("OCTO_1087".to_string(), "1".to_string())]);
        let failing = stub_shell(dir.path(), "printf 'PATH=/opt/x/bin\\000'; exit 1");
        assert!(probe_login_shell_env(failing.to_str().unwrap(), std::time::Duration::from_secs(5)).is_empty());
    }

    #[test]
    fn a_hung_login_shell_times_out_and_its_jobs_are_killed() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join("job.pid");
        let shell = stub_shell(dir.path(), &format!("sleep 30 &\necho $! > '{}'\nwait", pidfile.display()));
        let started = std::time::Instant::now();
        let env = probe_login_shell_env(shell.to_str().unwrap(), std::time::Duration::from_millis(500));
        assert!(env.is_empty(), "{env:?}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "bounded: {:?}", started.elapsed());
        let pid: i32 = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // SAFETY: signal 0 only checks whether the process still exists.
        while unsafe { libc::kill(pid, 0) } == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "the job the shell started was killed with it");
    }

    #[test]
    fn a_job_holding_the_pipe_after_the_shell_exited_keeps_the_printed_env() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join("job.pid");
        let shell = stub_shell(
            dir.path(),
            &format!("printf 'PATH=/opt/x/bin\\000'\nsleep 30 &\necho $! > '{}'\nexit 0", pidfile.display()),
        );
        let started = std::time::Instant::now();
        let env = probe_login_shell_env(shell.to_str().unwrap(), std::time::Duration::from_millis(800));
        assert_eq!(env, vec![("PATH".to_string(), "/opt/x/bin".to_string())]);
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "bounded: {:?}", started.elapsed());
        let pid: i32 = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // SAFETY: signal 0 only checks whether the process still exists.
        while unsafe { libc::kill(pid, 0) } == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "the job holding the pipe was stopped");
    }

    #[test]
    fn without_a_login_path_the_common_dirs_remain() {
        with_login_shell_env(&[("OCTO_1087", "1")], || {
            assert_eq!(login_env_path(), None);
            let path = resolved_cli_path();
            for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
                assert!(path.split(':').any(|d| d == dir), "{dir} in {path}");
            }
        });
        with_login_shell_env(&[("PATH", "")], || assert_eq!(login_env_path(), None));
        with_login_shell_env(&[("PATH", "/opt/x/bin")], || assert_eq!(login_env_path(), Some("/opt/x/bin")));
    }
}

/// A stage the model its alias moved to refused by rule (#1855).
#[cfg(test)]
mod model_rule_tests {
    use super::*;

    const RETENTION: &str = "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\
         \"message\":\"This model requires 30-day data retention for your organization.\"}}";
    const THINKING: &str = "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\
         \"message\":\"thinking.type: 'disabled' is not supported for this model\"}}";

    #[test]
    fn opus_5_6_retention_400_halts_with_both_fixes() {
        for model in ["opus", "opusplan", "default", "best", "claude-opus-5-6", "claude-opus-5-6[1m]", "us.anthropic.claude-opus-5-6-v1:0"] {
            let out = apply_model_rule_refused(failed_stage(RETENTION), model, None, "");
            let err = out.error.as_deref().unwrap();
            assert!(is_opus_retention_refused(err), "{model}: {err}");
            assert!(is_model_rule_refused(err));
            assert_eq!(err.lines().next(), Some(OPUS_RETENTION_REFUSED_LINE));
            assert!(err.ends_with(RETENTION), "the CLI's own error is kept");
            assert_eq!(out.status, StageStatus::Failed);
        }
        for fix in ["ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-opus-5-5"] {
            assert!(OPUS_RETENTION_REFUSED_LINE.contains(fix), "{fix}");
        }
        // The words in stderr only count too.
        let out = apply_model_rule_refused(failed_stage("claude exited with an error"), "opus", None, RETENTION);
        assert!(is_opus_retention_refused(out.error.as_deref().unwrap()));
        // Applied twice, it stays one halt.
        let again = apply_model_rule_refused(out.clone(), "opus", None, RETENTION);
        assert_eq!(again.error, out.error);
    }

    #[test]
    fn sonnet_5_6_thinking_400_halts_with_both_fixes() {
        for model in ["sonnet", "claude-sonnet-5-6", "Claude-Sonnet-5-6[1m]"] {
            let err = apply_model_rule_refused(failed_stage(THINKING), model, None, "").error.unwrap();
            assert!(is_sonnet_thinking_refused(&err), "{model}: {err}");
            assert_eq!(err.lines().next(), Some(SONNET_THINKING_REFUSED_LINE));
        }
        let between = THINKING.replace("'disabled'", "'between_tools'");
        assert!(is_sonnet_thinking_refused(
            &apply_model_rule_refused(failed_stage(&between), "sonnet", None, "").error.unwrap()
        ));
        for fix in ["CLAUDE_CODE_EXTRA_BODY", "claude-sonnet-5-5"] {
            assert!(SONNET_THINKING_REFUSED_LINE.contains(fix), "{fix}");
        }
    }

    #[test]
    fn another_model_or_another_failure_keeps_its_own_error() {
        let same = |error: &str, model: &str, ran: Option<&str>| {
            assert_eq!(apply_model_rule_refused(failed_stage(error), model, ran, "").error.as_deref(), Some(error), "{model}");
        };
        // Not the model whose rule it is.
        for model in ["claude-opus-5-5", "sonnet", "haiku", "claude-sonnet-5-5"] {
            same(RETENTION, model, None);
        }
        for model in ["claude-sonnet-5-5", "opus", "claude-opus-5-6", "haiku"] {
            same(THINKING, model, None);
        }
        // The alias ran on a pinned predecessor (ANTHROPIC_DEFAULT_OPUS_MODEL).
        same(RETENTION, "opus", Some("claude-opus-5-5"));
        // Not a 400, or a 400 about something else.
        same("data retention policy file is missing", "opus", None);
        same("API Error: 400 prompt is too long", "opus", None);
        same("API Error: 400 thinking budget too large", "sonnet", None);
        // Another named halt keeps its cause.
        same(&format!("{SIGN_IN_EXPIRED_LINE}\n{SIGN_IN_EXPIRED}\n{RETENTION}"), "opus", None);
        // The repo hooks stop wins: it comes before any request (#1822).
        let hooks = crate::orchestrator::launch::REPO_HOOKS_ON;
        same(&format!("It would turn hooks on.\n{hooks}\n{RETENTION}"), "opus", None);
        same(&format!("It would turn hooks on.\n{hooks}\n{THINKING}"), "sonnet", None);
        // A finished stage is never a refusal.
        let mut done = failed_stage(RETENTION);
        done.status = StageStatus::Done;
        assert_eq!(apply_model_rule_refused(done, "opus", None, RETENTION).status, StageStatus::Done);
    }

    #[test]
    fn with_no_result_only_stderr_is_judged() {
        // Empty stderr: the error is the stage's own stream, the agent's words (#2093).
        for (tail, model) in [
            ("Seeded 400 rows for the data-retention job", "opus"),
            ("Status 400: I was thinking the button is disabled", "sonnet"),
        ] {
            let out = claude_no_result_stage(
                &failure_detail("", tail),
                model,
                &std::collections::HashMap::new(),
                false,
                None,
            );
            let error = out.error.clone().unwrap();
            let out = apply_model_rule_refused_by_stderr(out, model, None, "");
            assert_eq!(out.error.as_deref(), Some(error.as_str()), "{model}");
        }
        // Stderr with the API's refusal still counts.
        let no_result = || claude_no_result_stage("", "opus", &std::collections::HashMap::new(), false, None);
        assert!(is_opus_retention_refused(
            apply_model_rule_refused_by_stderr(no_result(), "opus", None, RETENTION).error.as_deref().unwrap()
        ));
        assert!(is_sonnet_thinking_refused(
            apply_model_rule_refused_by_stderr(no_result(), "sonnet", None, THINKING).error.as_deref().unwrap()
        ));
    }

    #[test]
    fn the_words_count_only_on_one_line() {
        let error = "API Error: 500 {\"type\":\"error\",\"error\":{\"type\":\"api_error\"}}";
        let stderr = "wrote 400 lines\ndata retention check ok";
        assert!(!retention_refused_text(stderr));
        let out = apply_model_rule_refused(failed_stage(error), "opus", None, stderr);
        assert_eq!(out.error.as_deref(), Some(error));
        let stderr = "wrote 400 lines\nthinking: the toggle is disabled";
        assert!(!thinking_refused_text(stderr));
        let out = apply_model_rule_refused(failed_stage(error), "sonnet", None, stderr);
        assert_eq!(out.error.as_deref(), Some(error));
        // The fixtures, alone or among other stderr lines, are still each rule.
        assert!(retention_refused_text(RETENTION));
        assert!(thinking_refused_text(THINKING));
        assert!(retention_refused_text(&format!("starting\n{RETENTION}\nexiting")));
        assert!(thinking_refused_text(&format!("starting\n{THINKING}\nexiting")));
    }

    #[test]
    fn lost_output_and_inner_sandbox_off_keep_their_cause() {
        let lost = claude_no_result_stage("", "opus", &std::collections::HashMap::new(), true, Some("2.1.300"));
        let lost_error = lost.error.clone().unwrap();
        assert!(is_output_lost(&lost_error));
        for (model, stderr) in [("opus", RETENTION), ("sonnet", THINKING)] {
            let out = apply_model_rule_refused_by_stderr(lost.clone(), model, None, stderr);
            assert_eq!(out.error.as_deref(), Some(lost_error.as_str()), "{model}");
            let off = name_inner_sandbox_off(failed_stage(stderr), true);
            let off_error = off.error.clone().unwrap();
            assert!(is_inner_sandbox_off(&off_error));
            assert_eq!(apply_model_rule_refused(off, model, None, stderr).error, Some(off_error), "{model}");
        }
    }
}

#[cfg(test)]
mod late_limit_tests;
