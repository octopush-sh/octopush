// src-tauri/src/providers/mod.rs
//! Normalized LLM request/response types + the `LlmProvider` trait.
//!
//! All providers (Anthropic, OpenAI-compatible, etc.) speak this common
//! language.  `chat_engine.rs` builds an `LlmRequest`, calls the right
//! `LlmProvider::complete()`, and gets back an `LlmResponse` — no
//! provider-specific code leaks into the engine.

use crate::error::AppResult;
use serde::{Deserialize, Serialize};

// ─── Reasoning effort ─────────────────────────────────────────────────────────

/// Per-request reasoning-effort knob — the author-facing "how hard the model
/// thinks" lever. Provider-portable: Anthropic maps it to `output_config.effort`
/// (or a `budget_tokens` thinking budget on the models that predate effort),
/// OpenAI-compat maps it to `reasoning_effort`. `None` (represented as "off" in
/// the UI) means no thinking params at all.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
    /// Talk's Swift: the least reasoning the model takes, never more than its
    /// own default. The adapters lower the effort without turning thinking on
    /// (`low` effort alone on an Anthropic effort model, `none` on an OpenAI
    /// model that accepts it, otherwise `low`) and send nothing to a model
    /// without effort control. Internal: never stored, never read from a
    /// request (`skip_deserializing`).
    #[serde(skip_deserializing)]
    Least,
}

impl Effort {
    /// Canonical lowercase token — the DB storage form and the API level string.
    pub fn as_str(&self) -> &'static str {
        match self {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::Xhigh => "xhigh",
            Effort::Max => "max",
            // As a level string it is the lowest common one.
            Effort::Least => "low",
        }
    }
    /// Parse the DB/token form back into an `Effort`. `None` for an unknown or
    /// absent value (so a NULL column round-trips to "off").
    pub fn from_str(s: &str) -> Option<Effort> {
        match s.trim().to_ascii_lowercase().as_str() {
            "low" => Some(Effort::Low),
            "medium" => Some(Effort::Medium),
            "high" => Some(Effort::High),
            "xhigh" => Some(Effort::Xhigh),
            "max" => Some(Effort::Max),
            _ => None,
        }
    }
}

// ─── Request types ────────────────────────────────────────────────────────────

#[derive(Serialize, Clone, Debug)]
pub struct LlmRequest {
    pub model: String,
    pub max_tokens: u32,
    pub system: String,
    pub messages: Vec<LlmMessage>,
    pub tools: Vec<LlmTool>,
    /// Force the model to call this named tool (guaranteed-shape structured
    /// output — the schema-call primitive). `None` leaves tool use optional.
    /// Name only a result-extraction tool, never one that acts: on models
    /// that reject forced tool use (`rejects_forced_tool`) both providers send
    /// that tool's schema as the response format instead (Anthropic's
    /// structured outputs, an OpenAI-compatible endpoint's `json_schema`), and
    /// the JSON comes back as text.
    pub tool_choice: Option<String>,
    /// How hard the model should think for this request. `None` ⇒ no thinking
    /// params (the provider omits them), with one exception: when the
    /// Anthropic provider moves a forced tool to structured outputs, `None`
    /// sends `output_config.effort: "low"`, since those models think by
    /// default and the forced call it replaces didn't. The provider maps it
    /// per the model-capability matrix (see `anthropic::thinking_json`).
    pub effort: Option<Effort>,
    /// Whether to mark stable prefixes (tools, system, conversation head) with
    /// Anthropic prompt-cache breakpoints. Set `true` only for **repeated-prefix**
    /// contexts — agentic loops and multi-turn chat (TALK, DIRECT), where the
    /// same tokens are re-sent within the cache TTL so the ~0.1× read repays the
    /// 1.25× write. Leave `false` for one-shot calls (REVIEW / structured
    /// `tool_choice`), where a cache write would just be a wasted 25% surcharge.
    /// Anthropic-only: the OpenAI-compatible provider caches automatically and
    /// ignores this (see `openai_compat::build_request`).
    pub cache: bool,
    /// A stable key for the conversation this request continues (a Talk
    /// thread's `prompt_cache_key`, [`prompt_cache_key`]), so OpenAI routes
    /// its requests together and their shared prefix hits the cache. Sent
    /// only to OpenAI's own API (`openai_compat`); `None` for one-shot calls.
    pub cache_key: Option<String>,
}

/// The `prompt_cache_key` of a Talk thread: a hash of its id, so the key is
/// stable for the thread's life and says nothing about it (never its title).
pub fn prompt_cache_key(thread_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("octopush-talk:{thread_id}").as_bytes());
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("talk-{hex}")
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LlmMessage {
    pub role: LlmRole,
    pub content: LlmContent,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub enum LlmRole {
    User,
    Assistant,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub enum LlmContent {
    /// Plain text (most common — user prompts, simple assistant replies).
    Text(String),
    /// A user turn carrying text plus one or more inline image blocks
    /// (attachments). Text-only providers degrade to the text part.
    Multimodal(Vec<LlmBlock>),
    /// Assistant turn that called one or more tools.
    /// Also carries any text the assistant emitted alongside the tool calls.
    AssistantWithTools {
        /// The assistant turn's FULL content-block array, VERBATIM and in the
        /// original order (thinking, redacted_thinking, text, tool_use — however
        /// they were interleaved). When thinking is on, the API requires each
        /// block replayed unchanged and in order (a signed thinking block can't
        /// be dropped, and reordering interleaved thinking/tool_use 400s the next
        /// request). On an OpenAI Responses turn with reasoning, its output items
        /// behind an origin item instead (`openai_compat::parse_responses_response`).
        /// Empty for Chat Completions and for turns built without a captured
        /// response (TALK, a truncated round with no signed thinking: see
        /// [`truncated_round_turn`]) — the serializer then rebuilds from
        /// `text` + `tool_uses`.
        raw: Vec<serde_json::Value>,
        text: String,
        tool_uses: Vec<LlmToolUse>,
    },
    /// User-role turn carrying the results of previously-called tools.
    ToolResults(Vec<LlmToolResult>),
}

/// A single block within a multimodal message.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub enum LlmBlock {
    Text(String),
    /// A base64-encoded image with its IANA media type (e.g. `image/png`).
    Image { media_type: String, data: String },
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LlmToolUse {
    /// Provider-assigned id used to correlate tool_result back to tool_use.
    pub id: String,
    pub name: String,
    pub input: serde_json::Value,
    /// Set when the provider sent arguments that aren't valid JSON (a local
    /// model's slip, or a call cut at the output limit): the error result the
    /// model gets instead of a run, with the raw text's start. `input` is then
    /// `{}`, so every provider can still replay the turn. Never executed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_error: Option<String>,
}

/// Parse a tool call's arguments string. Invalid JSON gives `{}` and the
/// `input_error` the model reads instead of a result (`LlmToolUse`). Empty
/// arguments (some servers send `""` for a call with no parameters) are `{}`.
pub fn parse_tool_arguments(raw: &str) -> (serde_json::Value, Option<String>) {
    if raw.trim().is_empty() {
        return (serde_json::json!({}), None);
    }
    match serde_json::from_str(raw) {
        Ok(input) => (input, None),
        Err(e) => {
            let head: String = raw.chars().take(200).collect();
            let error = format!(
                "The arguments were not valid JSON: {e}. First 200 characters: {head}\n\
                 The tool did not run. Call it again with the arguments as one complete JSON object."
            );
            (serde_json::json!({}), Some(error))
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LlmToolResult {
    pub tool_use_id: String,
    pub content: String,
    pub is_error: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct LlmTool {
    pub name: String,
    pub description: String,
    /// JSON schema for the tool input.
    pub input_schema: serde_json::Value,
}

/// Whether a model rejects forced tool use: a `tool_choice` of `any` or a
/// named tool is a 400 ("tool_choice: type \"tool\" and \"any\" are not
/// supported for this model.") on Opus 5.5, Sonnet 5.5, Fable 5.1/5.2 and
/// Mythos 5.1/5.2 (Claude's "Define tools" page, forcing tool use), and on
/// Opus 5.6 and Sonnet 5.6 ("Use auto or none", "Request requirements" on
/// each one's migration guide, checked 2026-12-23). Opus 5,
/// Sonnet 5, Haiku 5.5, Fable 5 and Mythos 5 still accept it. On these models
/// a forced call that only exists to get JSON back moves to structured
/// outputs, on the Anthropic API and behind an OpenAI-compatible gateway,
/// which turns a forced function into the same rejected `tool_choice`
/// (`structured_result_tool`).
///
/// Matched on the normalized id, so gateway and cloud spellings
/// (`claude-opus-5.5`, `anthropic/claude-…`, `anthropic.claude-…-v1:0`,
/// `…[1m]`) count, and a dated Fable 5 or Mythos 5 id
/// (`claude-fable-5-20260301`) is not read as 5.2.
pub fn rejects_forced_tool(model: &str) -> bool {
    let id = crate::token_engine::normalize_model_id(&model.to_ascii_lowercase());
    ["opus-5-6", "sonnet-5-6", "opus-5-5", "sonnet-5-5", "fable-5-1", "fable-5-2", "mythos-5-1", "mythos-5-2"]
        .iter()
        .any(|m| id.contains(m))
}

/// Whether a model has preserved thinking: each signed thinking block belongs
/// to the system prompt, tools and earlier messages it was written after, and
/// the API checks that when the block comes back. Anthropic's "Prefix checks
/// on thinking blocks" page (checked 2026-12-23) lists nine models: Fable and
/// Mythos 5.1 and 5.2, Opus and Sonnet 5.5 and 5.6, and Haiku 5.5. A block
/// whose earlier context changed is always a 400 on Fable 5.2, Mythos 5.1 and
/// 5.2, Opus 5.6 and Sonnet 5.6. On Fable 5.1, Opus 5.5, Sonnet 5.5 and Haiku
/// 5.5 it can be one, and otherwise the model reasons from content that is no
/// longer there. A request that changes what came before drops the blocks
/// instead ([`forget_thinking`]). Matched on the normalized id, as
/// [`rejects_forced_tool`].
pub fn preserves_thinking(model: &str) -> bool {
    let id = crate::token_engine::normalize_model_id(&model.to_ascii_lowercase());
    [
        "opus-5-6", "sonnet-5-6", "opus-5-5", "sonnet-5-5", "haiku-5-5",
        "fable-5-1", "fable-5-2", "mythos-5-1", "mythos-5-2",
    ]
    .iter()
    .any(|m| id.contains(m))
}

/// Take the `thinking` and `redacted_thinking` blocks out of every assistant
/// turn in `messages`; the text and tool calls stay, in order. For a
/// [`preserves_thinking`] model whose earlier context changed. Always every
/// block: the page above allows a request to leave out the oldest, the newest
/// or all of its thinking blocks, never one from the middle. The rounds after
/// it think on what is left, so from then on only the oldest are missing.
/// These models only think adaptively, which doesn't need an assistant turn
/// to start with its thinking (a budget-thinking model does, so never call it
/// for one). An OpenAI Responses turn holds no such blocks and is left as it
/// is. Returns how many blocks went.
pub fn forget_thinking(messages: &mut [LlmMessage]) -> usize {
    let mut dropped = 0;
    for m in messages.iter_mut() {
        if let LlmContent::AssistantWithTools { raw, .. } = &mut m.content {
            let before = raw.len();
            raw.retain(|b| !matches!(b["type"].as_str(), Some("thinking" | "redacted_thinking")));
            dropped += before - raw.len();
        }
    }
    dropped
}

/// The forced tool whose schema a request sends as its response format
/// instead: the request forces a tool it carries, on a model that rejects
/// forced tool use. The tool only exists to get its input back as JSON
/// (`build_ai_request`), so the providers drop it and the choice, and the
/// JSON comes back as the text, which `ai_response_text` already reads.
pub fn structured_result_tool(req: &LlmRequest) -> Option<&LlmTool> {
    req.tool_choice
        .as_deref()
        .filter(|_| rejects_forced_tool(&req.model))
        .and_then(|name| req.tools.iter().find(|t| t.name == name))
}

/// A JSON schema as structured outputs takes it: every object schema that
/// doesn't say otherwise gets `additionalProperties: false`, which the API
/// requires of objects (Claude's structured-outputs page, JSON Schema
/// limitations; OpenAI's strict mode asks the same). Everything else passes
/// through, so a schema the API can't take still fails loudly with its 400
/// rather than being quietly rewritten.
pub fn structured_output_schema(schema: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    let Value::Object(map) = schema else {
        return schema.clone();
    };
    // Walk only the keywords that hold subschemas, so a property that happens
    // to be named `type` or `properties`, or an `enum`/`default` value, is
    // never mistaken for a schema.
    let mut out = map.clone();
    for key in ["properties", "$defs", "definitions"] {
        if let Some(Value::Object(subs)) = map.get(key) {
            let walked = subs.iter().map(|(k, v)| (k.clone(), structured_output_schema(v))).collect();
            out.insert(key.into(), Value::Object(walked));
        }
    }
    for key in ["items", "additionalProperties", "not"] {
        if let Some(sub @ Value::Object(_)) = map.get(key) {
            out.insert(key.into(), structured_output_schema(sub));
        }
    }
    for key in ["anyOf", "allOf", "oneOf", "prefixItems"] {
        if let Some(Value::Array(subs)) = map.get(key) {
            out.insert(key.into(), Value::Array(subs.iter().map(structured_output_schema).collect()));
        }
    }
    let is_object = match map.get("type") {
        Some(Value::String(t)) => t == "object",
        Some(Value::Array(ts)) => ts.iter().any(|t| t == "object"),
        _ => map.contains_key("properties"),
    };
    if is_object && !out.contains_key("additionalProperties") {
        out.insert("additionalProperties".into(), Value::Bool(false));
    }
    Value::Object(out)
}

// ─── Response types ───────────────────────────────────────────────────────────

/// `Default` is an empty answer that ended its turn, for fixtures: a literal
/// ending in `..Default::default()` keeps compiling when a field is added.
#[derive(Debug, Default)]
pub struct LlmResponse {
    pub text: String,
    pub tool_uses: Vec<LlmToolUse>,
    pub stop_reason: LlmStopReason,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Tokens that were served from the prompt cache (cheaper than regular input).
    #[allow(dead_code)]
    pub cache_read_tokens: u64,
    /// Tokens written into the prompt cache this turn (slightly more expensive than regular input).
    #[allow(dead_code)]
    pub cache_creation_tokens: u64,
    /// The provider's reported rate-limit state for this response, when it
    /// surfaces one (Anthropic does via `anthropic-ratelimit-*` headers). Lets
    /// the agentic loop pace itself under the org's per-minute budget instead of
    /// charging into a 429. `None` when the provider reports nothing.
    pub rate_limit: Option<RateLimitSnapshot>,
    /// The response's FULL content-block array, kept VERBATIM and in order
    /// (thinking/redacted_thinking with `signature`/`data`, text, tool_use).
    /// Replayed unchanged as the next assistant turn so signed thinking survives
    /// and interleaved thinking/tool_use ordering is preserved (reordering 400s).
    /// For an OpenAI Responses turn with reasoning: an origin item naming the
    /// model, then its reasoning / message / `function_call` output items in
    /// order (replayed only to that same model). Empty for Chat Completions.
    pub raw_content: Vec<serde_json::Value>,
    /// The provider sent no usage for this answer (a stream that ended
    /// without its usage chunk), so the token counts are 0 because they are
    /// unknown, not because it was free. Callers record it on the existing
    /// usage-not-reported path (the `usage_unreported` stage flag, `unpriced`
    /// in the ledger), never as $0.
    pub usage_unreported: bool,
    /// Where the request ran, from `usage.inference_geo` (`"us"` for US-only
    /// inference, `"global"`), when the provider reported it (Anthropic's
    /// Messages API). Every API cost path prices it through
    /// `token_engine::request_cost_for_geo`; a value Octopush doesn't know
    /// leaves the request unpriced.
    pub inference_geo: Option<String>,
}

/// A provider's reported rate-limit headroom, normalized across providers.
#[derive(Debug, Clone, Copy, Default)]
pub struct RateLimitSnapshot {
    /// Input tokens still available in the current window, if reported.
    pub input_tokens_remaining: Option<u64>,
    /// Seconds until the input-token window resets, if reported (already
    /// converted from the provider's absolute reset timestamp to a delay).
    pub reset_after_secs: Option<f64>,
}

#[derive(Debug, PartialEq, Clone, Default)]
pub enum LlmStopReason {
    #[default]
    EndTurn,
    ToolUse,
    MaxTokens,
    Other(String),
}

/// The leading complete thinking blocks of a response's content: signed
/// `thinking` and `redacted_thinking` blocks, up to the first other block.
/// Empty for an OpenAI Responses turn or a response without thinking.
fn leading_signed_thinking(raw: &[serde_json::Value]) -> Vec<serde_json::Value> {
    if openai_compat::is_responses_raw(raw) {
        return Vec::new();
    }
    let nonempty = |v: &serde_json::Value| v.as_str().is_some_and(|s| !s.is_empty());
    raw.iter()
        .take_while(|b| match b["type"].as_str() {
            Some("thinking") => nonempty(&b["signature"]),
            Some("redacted_thinking") => nonempty(&b["data"]),
            _ => false,
        })
        .cloned()
        .collect()
}

/// The assistant turn of a round cut off at `max_tokens` mid-tool-use, shared
/// by the Talk director and the sub-agent / Direct loop (`run_agentic_loop`).
/// It is rebuilt from its text and tool calls, since a cut-off turn can end in
/// a partial block, but its leading signed thinking blocks are kept in front:
/// with a thinking budget on, the API rejects a final assistant turn that
/// doesn't start with one. A thinking block after those is left out while it
/// is still the conversation's newest, which [`preserves_thinking`] allows.
pub fn truncated_round_turn(response: &LlmResponse) -> LlmMessage {
    let mut raw = leading_signed_thinking(&response.raw_content);
    if !raw.is_empty() {
        if !response.text.is_empty() {
            raw.push(serde_json::json!({ "type": "text", "text": response.text }));
        }
        for u in &response.tool_uses {
            raw.push(serde_json::json!({ "type": "tool_use", "id": u.id, "name": u.name, "input": u.input }));
        }
    }
    LlmMessage {
        role: LlmRole::Assistant,
        content: LlmContent::AssistantWithTools {
            raw,
            text: response.text.clone(),
            tool_uses: response.tool_uses.clone(),
        },
    }
}

/// One piece of a streamed answer, the same shape for every provider. Tool
/// events carry the content-block `index`, which ties a tool's input pieces
/// and its end to its start.
#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    /// More answer text.
    Text(String),
    /// A tool call opened; its input follows in pieces.
    ToolStart { index: usize, id: String, name: String },
    /// A piece of a tool call's input JSON, as sent (not valid JSON alone).
    ToolInput { index: usize, partial: String },
    /// A tool call's input is complete.
    ToolEnd { index: usize },
    /// The attempt failed and is being sent again: drop everything streamed
    /// since the call began.
    Reset,
}

// ─── Trait ────────────────────────────────────────────────────────────────────

#[async_trait::async_trait]
pub trait LlmProvider: Send + Sync {
    async fn complete(
        &self,
        api_base: &str,
        api_key: Option<&str>,
        req: &LlmRequest,
        client: &reqwest::Client,
    ) -> AppResult<LlmResponse>;

    /// Like `complete`, handing `sink` each piece of the answer as it is
    /// generated, and returning the same assembled response (usage,
    /// `raw_content`), so pricing and replay don't change. This default
    /// doesn't stream: it calls `complete` and hands over the whole text as
    /// one `Text`, so a provider without streaming of its own works as is.
    async fn stream(
        &self,
        api_base: &str,
        api_key: Option<&str>,
        req: &LlmRequest,
        client: &reqwest::Client,
        sink: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> AppResult<LlmResponse> {
        let resp = self.complete(api_base, api_key, req, client).await?;
        if !resp.text.is_empty() {
            sink(StreamEvent::Text(resp.text.clone()));
        }
        Ok(resp)
    }
}

// ─── Transient-failure resilience ──────────────────────────────────────────────

use crate::error::{AppError, ProviderErrorKind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Default number of automatic retries for a transient provider failure before
/// the stage is allowed to halt. Five attempts across exponential backoff spans
/// roughly a minute of grace — long enough to ride out a rate-limit window or a
/// brief overload, short enough not to strand a run.
pub const DEFAULT_MAX_RETRIES: u32 = 5;

/// Retries for a model server on this Mac (a loopback base: Ollama, LM
/// Studio, a local gateway) that refuses the connection. One, because a
/// server that isn't running won't start in the next minute, and waiting out
/// the full backoff (about a minute) only delays the message that says so.
pub const LOCAL_CONNECT_RETRIES: u32 = 1;

/// Whether `api_base` points at this Mac: `localhost` (or a `*.localhost`
/// name), `127.0.0.0/8` or `::1`. Decided on the URL alone, never by DNS.
pub fn is_loopback_base(api_base: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(api_base.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    // An IPv6 host comes bracketed ("[::1]").
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(ip) => ip.is_loopback(),
        Err(_) => {
            let name = host.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost" || name.ends_with(".localhost")
        }
    }
}

/// Whether `api_base` names this Mac by one of the three hosts nothing can
/// send elsewhere: `localhost`, `127.0.0.1` or `::1` (the ones
/// `readiness::loopback_addr` probes). Stricter than [`is_loopback_base`],
/// which also takes a `*.localhost` name and the rest of `127.0.0.0/8`: a
/// request resolves a `*.localhost` name through DNS, so plain http to it
/// goes wherever DNS answers. The rule for a key over http
/// (`connection::key_may_go_to`) and for a keyless server "on this Mac"
/// (`connection::compatible_plan`) uses this one.
pub fn is_loopback_literal(api_base: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(api_base.trim()) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    // The URL parser lowercases a name and writes an IPv4 address in full
    // (`127.1` → `127.0.0.1`); an IPv6 host comes bracketed ("[::1]").
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(ip) => ip == std::net::Ipv4Addr::LOCALHOST || ip == std::net::Ipv6Addr::LOCALHOST,
        Err(_) => host == "localhost",
    }
}

/// The client a request to `api_base` goes out on: `given` for a remote
/// provider, the pooled loopback client (`tls::local_llm_client`: no read
/// bound, no proxy) for a model server on this Mac, so a slow local model
/// that takes an hour to answer is never cut off.
pub fn client_for<'a>(api_base: &str, given: &'a reqwest::Client) -> &'a reqwest::Client {
    if is_loopback_base(api_base) {
        crate::tls::local_llm_client()
    } else {
        given
    }
}

/// Base unit for exponential backoff. Delay for attempt N (1-indexed) is
/// `BASE * 2^(N-1)`, capped at [`RETRY_MAX_DELAY_SECS`]: 2, 4, 8, 16, 32, …
const RETRY_BASE_SECS: u64 = 2;
/// Ceiling on any single backoff wait (also the ceiling applied to a
/// server-advised `retry-after`, so a hostile header can't park a run forever).
const RETRY_MAX_DELAY_SECS: u64 = 60;

/// Backoff delay (seconds) for a given 1-indexed attempt, capped.
fn backoff_secs(attempt: u32) -> u64 {
    RETRY_BASE_SECS
        .saturating_mul(1u64 << (attempt - 1).min(16))
        .min(RETRY_MAX_DELAY_SECS)
}

/// Sleep `secs`, but wake early (returning `false`) if `cancel` is raised. The
/// wait is broken into short chunks so a director "stop" interrupts a long
/// backoff/throttle instead of having to wait it out. Returns `true` if the
/// full delay elapsed without a cancel.
pub async fn interruptible_sleep(secs: u64, cancel: &AtomicBool) -> bool {
    let mut remaining_ms = secs.saturating_mul(1000);
    while remaining_ms > 0 {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        let chunk = remaining_ms.min(200);
        tokio::time::sleep(Duration::from_millis(chunk)).await;
        remaining_ms -= chunk;
    }
    !cancel.load(Ordering::Relaxed)
}

/// Call `provider.complete`, automatically retrying *transient* failures (429,
/// 529, 5xx, a connection that couldn't be opened or dropped mid-body) with
/// capped exponential backoff that honors a server `retry-after`. Everything
/// else returns at once: auth and bad requests, which retrying can't fix; a
/// spend-cap 429 and any status the provider marks `x-should-retry: false`
/// ([`classify_status`]); and a connection lost or timed out after the
/// request was sent ([`request_error`]), which the provider may still be
/// working on. A model server on this Mac that refuses
/// the connection gets [`LOCAL_CONNECT_RETRIES`] retry, then fails with the
/// message that it isn't reachable. The backoff is interruptible:
/// a raised `cancel` aborts the wait and surfaces the last error so the stage
/// lands in the normal halt/abort flow. `on_retry(attempt, of, delay_secs,
/// kind)` is invoked before each wait so callers can narrate it into the run
/// journal; `of` is this failure's retry budget (`max_retries`, or
/// [`LOCAL_CONNECT_RETRIES`] for a local server that refuses).
#[allow(clippy::too_many_arguments)]
pub async fn complete_with_retry(
    provider: &dyn LlmProvider,
    api_base: &str,
    api_key: Option<&str>,
    req: &LlmRequest,
    client: &reqwest::Client,
    cancel: &AtomicBool,
    max_retries: u32,
    on_retry: &mut (dyn FnMut(u32, u32, u64, ProviderErrorKind) + Send),
) -> AppResult<LlmResponse> {
    let mut attempt: u32 = 0;
    let local = is_loopback_base(api_base);
    loop {
        match provider.complete(api_base, api_key, req, client).await {
            Ok(resp) => return Ok(resp),
            Err(e) => {
                // Only transient failures are worth waiting on.
                let Some((kind, retry_after)) = e.transient_retry() else {
                    return Err(e);
                };
                attempt += 1;
                let local_unreachable = local && kind == ProviderErrorKind::Network;
                let budget = if local_unreachable { max_retries.min(LOCAL_CONNECT_RETRIES) } else { max_retries };
                if attempt > budget {
                    // A local server that still refuses is a standing fault
                    // now: the message already says it isn't reachable.
                    return Err(if local_unreachable { into_final(e) } else { e });
                }
                // Prefer the server's advice; fall back to exponential backoff.
                // Either way, never wait longer than the cap.
                let delay = retry_after
                    .unwrap_or_else(|| backoff_secs(attempt))
                    .min(RETRY_MAX_DELAY_SECS);
                on_retry(attempt, budget, delay, kind);
                if !interruptible_sleep(delay, cancel).await {
                    // A stop landed mid-backoff — don't keep retrying.
                    return Err(e);
                }
            }
        }
    }
}

/// The journal/turn line for retry `attempt` of `of` (the budget
/// `complete_with_retry` reports): the same words wherever a provider call
/// is retried (sub-agents, Direct stages, the Talk director).
pub fn retry_notice(attempt: u32, of: u32, delay_secs: u64, kind: ProviderErrorKind) -> String {
    format!("{} — retrying in {delay_secs}s (retry {attempt} of {of})", kind.label())
}

/// How often a request raced against a cancel flag looks at the flag: short
/// enough that Stop reads as instant, long enough to cost nothing.
const CANCEL_POLL_MS: u64 = 100;

/// Resolve once `cancel` is raised. It polls because a turn's cancel is a
/// plain `AtomicBool` shared with the tool loop, `run_command` and the
/// sub-agents; a Stop is never more than [`CANCEL_POLL_MS`] late.
pub async fn until_cancelled(cancel: &AtomicBool) {
    while !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(CANCEL_POLL_MS)).await;
    }
}

/// Run `fut` unless `cancel` is raised first. `None` means the cancel won:
/// `fut` is dropped where it stands, which for a provider call closes the
/// HTTP connection, so the request in flight is abandoned instead of waited
/// out (a backoff sleep inside it ends too).
pub async fn or_cancelled<F: std::future::Future>(fut: F, cancel: &AtomicBool) -> Option<F::Output> {
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    tokio::select! {
        out = fut => Some(out),
        _ = until_cancelled(cancel) => None,
    }
}

/// How a cancellable, retried provider call ended.
#[derive(Debug)]
pub enum Completion {
    Done(LlmResponse),
    /// The cancel flag was raised during the request (abandoned), during a
    /// backoff wait, or as the last attempt failed. A stop, not a failure.
    Cancelled,
    /// The call failed for good. `retries` is how many retries ran first:
    /// the full bound for a transient error that never cleared, 0 for one no
    /// retry can fix.
    Failed { error: AppError, retries: u32 },
}

/// [`complete_with_retry`] raced against `cancel` with [`or_cancelled`]: the
/// same backoff, `retry-after` handling and `on_retry` narration, plus a Stop
/// that ends the request in flight instead of waiting for its answer.
#[allow(clippy::too_many_arguments)]
pub async fn complete_cancellable(
    provider: &dyn LlmProvider,
    api_base: &str,
    api_key: Option<&str>,
    req: &LlmRequest,
    client: &reqwest::Client,
    cancel: &AtomicBool,
    max_retries: u32,
    on_retry: &mut (dyn FnMut(u32, u32, u64, ProviderErrorKind) + Send),
) -> Completion {
    let mut retries = 0u32;
    let outcome = {
        let mut counting = |attempt: u32, of: u32, delay: u64, kind: ProviderErrorKind| {
            retries = attempt;
            on_retry(attempt, of, delay, kind);
        };
        or_cancelled(
            complete_with_retry(provider, api_base, api_key, req, client, cancel, max_retries, &mut counting),
            cancel,
        )
        .await
    };
    match outcome {
        Some(Ok(resp)) => Completion::Done(resp),
        // A stop that interrupts a backoff surfaces the last error: it is
        // still the user's stop.
        Some(Err(error)) if !cancel.load(Ordering::Relaxed) => Completion::Failed { error, retries },
        _ => Completion::Cancelled,
    }
}

/// How long a streamed answer from `api_base` may send nothing at all before
/// the turn gives up on it: the adapter's own `bound` (`anthropic::STREAM_IDLE`,
/// `openai_compat::STREAM_IDLE`, as only some servers ping while they work).
/// Final, never retried ([`silent_stream_error`]): the request was answered
/// with a 200, so the provider may still be generating. A model server on
/// this Mac has no bound (`None`), as it has no read bound (`client_for`).
pub fn stream_idle(api_base: &str, bound: Duration) -> Option<Duration> {
    (!is_loopback_base(api_base)).then_some(bound)
}

/// The streamed counterpart of [`complete_cancellable`]: `provider.stream`
/// with the same backoff, `retry-after` handling, `on_retry` narration and
/// local-server rule, each attempt raced against `cancel`. When an attempt
/// that already streamed something fails and is sent again, `sink` gets
/// [`StreamEvent::Reset`] first, so the partial answer is dropped.
#[allow(clippy::too_many_arguments)]
pub async fn stream_with_retry(
    provider: &dyn LlmProvider,
    api_base: &str,
    api_key: Option<&str>,
    req: &LlmRequest,
    client: &reqwest::Client,
    cancel: &AtomicBool,
    max_retries: u32,
    on_retry: &mut (dyn FnMut(u32, u64, ProviderErrorKind) + Send),
    sink: &mut (dyn FnMut(StreamEvent) + Send),
) -> Completion {
    let local = is_loopback_base(api_base);
    let mut attempt: u32 = 0;
    loop {
        let mut streamed = false;
        let outcome = {
            let mut counted = |ev: StreamEvent| {
                streamed = true;
                sink(ev);
            };
            or_cancelled(provider.stream(api_base, api_key, req, client, &mut counted), cancel).await
        };
        let error = match outcome {
            None => return Completion::Cancelled,
            Some(Ok(resp)) => return Completion::Done(resp),
            Some(Err(_)) if cancel.load(Ordering::Relaxed) => return Completion::Cancelled,
            Some(Err(error)) => error,
        };
        let Some((kind, retry_after)) = error.transient_retry() else {
            return Completion::Failed { error, retries: attempt };
        };
        attempt += 1;
        let local_unreachable = local && kind == ProviderErrorKind::Network;
        let budget = if local_unreachable { max_retries.min(LOCAL_CONNECT_RETRIES) } else { max_retries };
        if attempt > budget {
            let error = if local_unreachable { into_final(error) } else { error };
            return Completion::Failed { error, retries: attempt - 1 };
        }
        if streamed {
            sink(StreamEvent::Reset);
        }
        let delay = retry_after.unwrap_or_else(|| backoff_secs(attempt)).min(RETRY_MAX_DELAY_SECS);
        on_retry(attempt, delay, kind);
        if !interruptible_sleep(delay, cancel).await {
            return Completion::Cancelled;
        }
    }
}

/// What the user reads when a provider call failed for good after `retries`
/// retries: what happened, that nothing is lost and how to go on, then the
/// provider's own message. An error that wasn't retried keeps the provider's
/// message as it is (an auth error still names the API key).
pub fn final_failure_text(error: &AppError, retries: u32) -> String {
    match error.transient_retry() {
        Some((kind, _)) if retries > 0 => {
            let label = kind.label();
            let (first, rest) = label.split_at(1);
            format!(
                "{}{rest}, still failing after {retries} {}. The conversation is saved: send \
                 your message again, or say \"continue\", to pick up where it left off. ({error})",
                first.to_ascii_uppercase(),
                if retries == 1 { "retry" } else { "retries" },
            )
        }
        _ => error.to_string(),
    }
}

/// Why a request that was sent but not answered isn't sent again: the
/// provider may already be generating the answer (and counting its tokens),
/// so a retry could run the whole request a second time.
const NOT_RETRIED: &str = "It was not retried: the provider may still be working on the request, and sending it again could run it twice. Send your message again to retry.";

/// Build an [`AppError::Provider`] for a `reqwest` send error to `api_base`,
/// prefixed with `what`:
/// - a connection that couldn't be opened (refused, DNS, connect timeout,
///   proxy): the request never reached the provider, so it is
///   [`network_error`] (transient; the retry layer sends it again). For a
///   model server on this Mac the message says it isn't reachable;
/// - a TLS failure no retry can fix (a compromised-CA denylist refusal, a TLS
///   version/suite mismatch): `ProviderErrorKind::Other`, with the reason;
/// - anything after the request went out (the read timeout, a connection
///   reset or closed while waiting): final, `ProviderErrorKind::Other`, and
///   the message says why it wasn't retried ([`NOT_RETRIED`]).
pub fn request_error(what: &str, api_base: &str, e: &reqwest::Error) -> AppError {
    let detail = crate::tls::describe_request_error(e);
    if crate::tls::is_permanent_tls_failure(e) {
        return final_error(format!("{what}: {detail}"));
    }
    if e.is_connect() {
        return network_error(if is_loopback_base(api_base) {
            format!("The model server on this Mac at {} isn't reachable. Is it running? ({what}: {detail})", api_base.trim())
        } else {
            format!("{what}: {detail}")
        });
    }
    if e.is_timeout() {
        return final_error(format!("{what}: the provider sent no answer before the read timeout ({detail}). {NOT_RETRIED}"));
    }
    final_error(format!("{what}: the connection was lost after the request was sent ({detail}). {NOT_RETRIED}"))
}

/// Build the error for an answer whose body couldn't be read in full, never
/// reported as a JSON error. A connection that dropped after the 200 (a
/// reset mid-body) is [`network_error`], transient: the answer it carried
/// is gone, so the retry layer sends the request again. One that went
/// silent hit the read bound and is final, like a send that timed out.
pub fn body_error(what: &str, e: &reqwest::Error) -> AppError {
    let detail = crate::tls::describe_request_error(e);
    if e.is_timeout() {
        return final_error(format!("{what}: the connection went silent while the answer was arriving ({detail}). {NOT_RETRIED}"));
    }
    network_error(format!("{what}: the connection was lost while the answer was arriving ({detail})"))
}

/// Parse a `retry-after` header (delta-seconds form, per RFC 9110) into a
/// whole-second delay, as Anthropic and OpenAI send it on a 429.
pub(crate) fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}

/// The provider's `x-should-retry` header, when it sends one (`true` or
/// `false`): its own word on whether the same request can succeed.
pub(crate) fn parse_should_retry(headers: &reqwest::header::HeaderMap) -> Option<bool> {
    let value = headers.get("x-should-retry")?.to_str().ok()?.trim().to_ascii_lowercase();
    match value.as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

/// What a 429's body says when the limit is one the account set or ran out
/// of, rather than a per-minute rate (Anthropic's usage limit, OpenAI's
/// quota), lowercased.
const SPEND_CAP_MARKERS: [&str; 6] = [
    "usage limit",
    "spend limit",
    "spending limit",
    "insufficient_quota",
    "exceeded your current quota",
    "credit balance",
];

/// Classify a non-success answer: its status, then what the provider says
/// about retrying it. A transient status marked `x-should-retry: false` is
/// final (`Other`). A 429 with no `retry-after` whose body names a spend or
/// usage limit is [`ProviderErrorKind::SpendCap`]: it keeps failing however
/// long the backoff waits. A 500 whose body is a context-length error in a
/// shape `context::budget::is_context_overflow` knows (LM Studio can answer
/// a prompt too long for the loaded model so) is a
/// [`ProviderErrorKind::BadRequest`]: the same request would be refused
/// again, so it isn't retried as is, and the context guard shortens it.
pub(crate) fn classify_status(status: u16, retry_after: Option<u64>, should_retry: Option<bool>, body: &str) -> ProviderErrorKind {
    let kind = ProviderErrorKind::from_http_status(status);
    if kind == ProviderErrorKind::RateLimit && retry_after.is_none() {
        let body = body.to_ascii_lowercase();
        if SPEND_CAP_MARKERS.iter().any(|m| body.contains(m)) {
            return ProviderErrorKind::SpendCap;
        }
    }
    if status == 500 && crate::context::budget::is_context_overflow(body) {
        return ProviderErrorKind::BadRequest;
    }
    if kind.is_transient() && should_retry == Some(false) {
        return ProviderErrorKind::Other;
    }
    kind
}

/// The error for a non-success answer: `label` (how the provider's errors
/// open), the status and the body as sent, classified by [`classify_status`].
pub(crate) async fn status_error(label: &str, resp: reqwest::Response) -> AppError {
    let status = resp.status();
    // Read the headers BEFORE the body consumes the response.
    let retry_after = parse_retry_after(resp.headers());
    let should_retry = parse_should_retry(resp.headers());
    let text = resp.text().await.unwrap_or_default();
    AppError::Provider {
        kind: classify_status(status.as_u16(), retry_after, should_retry, &text),
        retry_after,
        // Keep the historical message shape — the UI and journals already
        // key off the embedded status + body text.
        message: format!("{label} {status}: {text}"),
    }
}

/// The error for a stream that sent nothing for `idle` after its 200. Final,
/// like a body that dropped: the provider may still be generating, and
/// sending the request again could run (and bill) it twice.
pub fn silent_stream_error(what: &str, idle: Duration) -> AppError {
    final_error(format!("{what}: the stream sent nothing for {idle:?} while the answer was arriving. {NOT_RETRIED}"))
}

/// The error for a stream that ended before the provider said the answer
/// was complete. Final, like a body cut off mid-answer.
pub fn cut_off_error(what: &str) -> AppError {
    final_error(format!("{what}: the stream ended before the answer was complete. {NOT_RETRIED}"))
}

/// A provider failure no retry is attempted for.
fn final_error(message: String) -> AppError {
    AppError::Provider { kind: ProviderErrorKind::Other, retry_after: None, message }
}

/// `e` as a final error with the same text, for a failure the retry layer
/// has given up on early (a model server on this Mac that isn't running).
fn into_final(e: AppError) -> AppError {
    match e {
        AppError::Provider { message, .. } => final_error(message),
        other => other,
    }
}

/// Build an [`AppError::Provider`] for a request that never reached the
/// server (the connection couldn't be opened). Always transient: sending it
/// again is safe.
pub fn network_error(message: impl Into<String>) -> AppError {
    AppError::Provider {
        kind: ProviderErrorKind::Network,
        retry_after: None,
        message: message.into(),
    }
}

// ─── Sub-modules ──────────────────────────────────────────────────────────────

pub mod anthropic;
pub mod openai_compat;
pub mod sse;

#[cfg(test)]
mod tests;
