//! Headless agentic tool-loop. Reuses the chat-engine leaf helpers
//! (`build_llm_tools`, `execute_tool`) but, unlike `chat_engine::send_agentic`,
//! it persists nothing and emits no events — it just runs and returns a result.

use crate::chat_engine::{build_llm_tools, execute_tool_with_env};
use crate::error::{AppResult, ProviderErrorKind};
use crate::orchestrator::types::{BlockedAsk, BlockedQuestion, ToolCallLog};
use crate::providers::{
    complete_with_retry, forget_thinking, interruptible_sleep, preserves_thinking, retry_notice, Effort, LlmContent, LlmMessage,
    LlmProvider, LlmRequest, LlmResponse, LlmRole, LlmStopReason, LlmTool, LlmToolResult,
    LlmToolUse, truncated_round_turn, DEFAULT_MAX_RETRIES,
};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

/// Upper bound on a single proactive rate-limit pause. A window reset is at most
/// ~60s out; the small margin absorbs clock skew without parking a run.
const MAX_THROTTLE_SECS: u64 = 65;

/// Cap (bytes) on a tool result fed back to the model. A single huge read can
/// otherwise inflate every later turn's input tokens for the rest of the stage.
/// Talk's director caps MCP results to the same size.
pub(crate) const TOOL_RESULT_CAP_BYTES: usize = 24_000;

/// The `max_tokens` floor for a stage given its effort. High-effort thinking
/// spends its own tokens before the answer, so the output cap must clear that
/// or a deep-thinking stage truncates mid-answer. (Every catalog model takes
/// 64k output, so 64k is safe.) `None`/low/medium keep the historical 32768.
pub fn max_tokens_for(effort: Option<Effort>) -> u32 {
    match effort {
        None | Some(Effort::Least) | Some(Effort::Low) | Some(Effort::Medium) => 32768,
        Some(Effort::High) => 48000,
        Some(Effort::Xhigh) | Some(Effort::Max) => 64000,
    }
}

/// Decide how long, if at all, to pause before the NEXT model call given the
/// rate-limit headroom the provider just reported. Returns `Some(secs)` only
/// when the remaining input-token budget is below what this turn consumed — the
/// context only grows, so the next call would almost certainly 429 — and the
/// window's reset delay is known. Bounded by [`MAX_THROTTLE_SECS`]. Talk's
/// director paces itself with the same rule.
pub(crate) fn compute_throttle(resp: &LlmResponse) -> Option<u64> {
    let rl = resp.rate_limit.as_ref()?;
    let remaining = rl.input_tokens_remaining?;
    let reset = rl.reset_after_secs?;
    if resp.input_tokens > 0 && remaining < resp.input_tokens && reset > 0.0 {
        Some((reset.ceil() as u64).clamp(1, MAX_THROTTLE_SECS))
    } else {
        None
    }
}

/// The journal/turn line for a proactive rate-limit pause of `wait` seconds.
pub(crate) fn throttle_notice(wait: u64) -> String {
    format!("input-token budget low — pausing {wait}s for the rate-limit window to reset")
}

/// The copy of a tool's result the model reads: capped, and marked as
/// untrusted output of its tool (`chat_history::mark_untrusted`, #1147)
/// unless the gate denied the call, whose text is Octopush's own. A loaded
/// skill (`Skill`, #1135) is instructions to follow, so it isn't marked.
fn model_copy(tool: &str, result: &str, denied: bool) -> String {
    let capped = cap_tool_result(result);
    if denied || tool == crate::skills::SKILL_TOOL_NAME {
        capped
    } else {
        crate::chat_history::mark_untrusted(tool, &capped)
    }
}

/// Cap an oversized tool result before it's fed back to the model. The FULL
/// result is still kept in the work journal as evidence — only the copy sent
/// back to the model is trimmed (head + tail), with a marker telling the model
/// how to retrieve the omitted middle if it needs it.
fn cap_tool_result(s: &str) -> String {
    if s.len() <= TOOL_RESULT_CAP_BYTES {
        return s.to_string();
    }
    let head_budget = TOOL_RESULT_CAP_BYTES * 3 / 4;
    let tail_budget = TOOL_RESULT_CAP_BYTES - head_budget;
    let mut head_end = head_budget.min(s.len());
    while !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len() - tail_budget;
    while !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    let shown = head_end + (s.len() - tail_start);
    format!(
        "{}\n… [tool output truncated — {shown} of {} bytes shown; re-run with a narrower range or query if you need the omitted middle] …\n{}",
        &s[..head_end],
        s.len(),
        &s[tail_start..],
    )
}

/// Aggregate result of a headless agentic run.
#[derive(Clone, Debug, Default)]
pub struct AgenticResult {
    pub text: String,
    /// The whole conversation as it stood when the loop returned — what a
    /// continuation (more turns, an answer) resumes from.
    pub transcript: Vec<LlmMessage>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    /// The loop's own spend at `model`'s rate, priced request by request
    /// (`token_engine::request_cost_for_geo`) so a request over a
    /// long-prompt threshold pays its own tier and a US-only one its geo's
    /// multiplier. Excludes `peer_cost_usd` and `unpriced`.
    pub cost_usd: f64,
    /// The loop's requests that came back with no price (a model with none,
    /// or an `inference_geo` Octopush can't price): their tokens are in the
    /// counts above, their cost in no figure. A DIRECT stage with any is
    /// flagged "usage not reported"; a sub-agent's get their own unpriced
    /// ledger row, with their geo.
    pub unpriced: crate::token_engine::UnpricedRequests,
    pub tool_calls: Vec<ToolCallLog>,
    /// False when the loop exhausted `max_iterations` without a final answer.
    /// Callers must not treat an unfinished result as a successful stage.
    pub finished: bool,
    /// Set when the loop stopped because the model called `ask_director`: the
    /// stage is blocked on a director decision. The caller parks it as a
    /// checkpoint and re-runs it once answered. `finished` stays false.
    pub blocked: Option<BlockedAsk>,
    /// Structured verdict from a `submit_verdict` tool call (auto-loop review
    /// stages only). `None` when the stage didn't call it — the caller may
    /// still fall back to the text sentinel.
    pub verdict: Option<crate::orchestrator::types::ReviewVerdict>,
    /// True when `text` came from the forced close at the iteration cap: the
    /// loop ran out of tool turns and the model was asked to write its final
    /// answer with what it had. `finished` is true, but the caller should
    /// annotate the artifact as possibly incomplete.
    pub closed_at_cap: bool,
    /// The loop left its turns because its own spend reached `spend_limit`
    /// (not the iteration cap). Whatever the close produced, more turns
    /// would not help: the money is what ran out.
    pub spend_stopped: bool,
    /// Set alongside `blocked`: the full conversation up to (and including)
    /// the `ask_director` turn, so the answered stage can CONTINUE the same
    /// conversation instead of re-running — and re-paying — from scratch.
    pub blocked_transcript: Option<BlockedTranscript>,
    /// Spend from `ask_stage` peer consultations, priced at each PEER model's
    /// rate (the caller must add it to the stage cost rather than re-pricing
    /// these tokens at the stage's own model).
    pub peer_cost_usd: f64,
    /// Peer-consultation token counts (kept out of the main counters so the
    /// stage-model pricing stays correct).
    pub peer_input_tokens: u64,
    pub peer_output_tokens: u64,
    /// The priced part of that peer spend per peer model and geo, so the
    /// ledger books each on its own row at its own model. Consultations with
    /// no price are in `peer_unpriced` instead.
    pub peer_spend: Vec<crate::orchestrator::types::PeerSpend>,
    /// `ask_stage` consultations that came back with no price: their tokens
    /// are in the peer counts, their cost isn't in `peer_cost_usd`.
    pub peer_unpriced: crate::token_engine::UnpricedRequests,
    /// The part of `peer_unpriced` whose peer model is known, per model and
    /// geo, so the ledger books it unpriced on the PEER's model
    /// (`runner::api_stage_booking`) and a later price re-prices it there.
    pub peer_unpriced_by_model: Vec<crate::orchestrator::types::PeerUnpriced>,
    /// The loop's own provider responses. The forced close counts too (#2039):
    /// a loop closed at its cap of N tool turns reports N + 1.
    pub requests: u32,
    /// The `inference_geo` its first response reported.
    pub inference_geo: Option<String>,
    /// A later response reported another geo than the first.
    pub mixed_geo: bool,
}

impl AgenticResult {
    /// Every request of the run that has no price: its own and its peer
    /// consultations'.
    pub fn unpriced_requests(&self) -> u32 {
        self.unpriced.requests + self.peer_unpriced.requests
    }

    /// Every token of the run (input, output, cache read, cache write; peer
    /// consultations in the first two).
    pub fn all_usage(&self) -> (u64, u64, u64, u64) {
        (
            self.input_tokens + self.peer_input_tokens,
            self.output_tokens + self.peer_output_tokens,
            self.cache_read_tokens,
            self.cache_creation_tokens,
        )
    }

    /// The priced requests' tokens: the stage's own and its consultations',
    /// less those with no price. A DIRECT stage whose cost can't be known in
    /// full keeps only these, so the savings baseline never counts the
    /// unknown part as saved (`runner::api_stage_booking`).
    pub fn priced_usage(&self) -> (u64, u64, u64, u64) {
        let all = self.all_usage();
        let u = self.unpriced.merged(&self.peer_unpriced);
        (
            all.0.saturating_sub(u.input_tokens),
            all.1.saturating_sub(u.output_tokens),
            all.2.saturating_sub(u.cache_read_tokens),
            all.3.saturating_sub(u.cache_creation_tokens),
        )
    }
}

/// A loop that errored after real rounds: the error, and the result as it
/// stood — its usage and cost (billed, so they must be recorded), and its
/// transcript up to the last complete round (`blocked_transcript` too, so a
/// Resume continues there). The transcript is empty when no round of this
/// call completed: there is nothing new to continue from.
#[derive(Debug)]
pub struct LoopFailure {
    pub error: crate::error::AppError,
    pub partial: AgenticResult,
}

/// The conversation state persisted while a stage is parked on `ask_director`:
/// every message so far, the assistant turn that asked included (with its raw
/// content blocks, so signed thinking replays), plus the ask's tool_use id —
/// the director's answers come back as that call's tool_result.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct BlockedTranscript {
    pub messages: Vec<LlmMessage>,
    pub ask_tool_use_id: String,
}

/// Build the resume message list for a CONTINUATION (a stage that failed at
/// the iteration cap or was stopped, now Resumed with a fresh turn budget):
/// the saved transcript plus the continuation note — appended INTO the
/// trailing tool-result when the tail is one (a separate consecutive user
/// turn breaks role alternation on strict providers), else as its own user
/// turn.
pub fn resume_messages_for_continuation(
    transcript: &BlockedTranscript,
    note: &str,
) -> Vec<LlmMessage> {
    let mut messages = transcript.messages.clone();
    match messages.last_mut() {
        Some(LlmMessage { content: LlmContent::ToolResults(results), .. }) if !results.is_empty() => {
            if let Some(last) = results.last_mut() {
                last.content.push_str("\n\n[system] ");
                last.content.push_str(note);
            }
        }
        _ => messages.push(LlmMessage {
            role: LlmRole::User,
            content: LlmContent::Text(note.to_string()),
        }),
    }
    messages
}

/// Build the resume message list for an answered `ask_director` block: the
/// saved transcript plus a tool-result turn answering the ask (and an
/// explicit not-executed error for any sibling tool calls from that turn —
/// the API requires a result for every tool_use). `answer` is the formatted
/// director-decisions text.
pub fn resume_messages_for_answered_block(
    transcript: &BlockedTranscript,
    answer: &str,
) -> Vec<LlmMessage> {
    let mut messages = transcript.messages.clone();
    let mut results: Vec<LlmToolResult> = Vec::new();
    if let Some(LlmMessage { content: LlmContent::AssistantWithTools { tool_uses, .. }, .. }) =
        messages.last()
    {
        for u in tool_uses {
            if u.id == transcript.ask_tool_use_id {
                results.push(LlmToolResult {
                    tool_use_id: u.id.clone(),
                    content: answer.to_string(),
                    is_error: false,
                });
            } else {
                results.push(LlmToolResult {
                    tool_use_id: u.id.clone(),
                    content: "not executed — superseded by ask_director; call it again if still needed"
                        .to_string(),
                    is_error: true,
                });
            }
        }
    }
    if results.is_empty() {
        // Defensive: a transcript whose tail isn't a tool turn can't take
        // tool results — deliver the answer as a plain user turn instead.
        messages.push(LlmMessage { role: LlmRole::User, content: LlmContent::Text(answer.to_string()) });
    } else {
        messages.push(LlmMessage { role: LlmRole::User, content: LlmContent::ToolResults(results) });
    }
    messages
}

/// The DIRECT-only escape-valve tool. Appended to every DIRECT stage's toolset
/// AFTER the per-stage allowlist filter — so it survives a review stage's
/// read-only allowlist — and never added to TALK (which shares
/// `build_llm_tools` but has a human present, making the tool meaningless).
pub const ASK_DIRECTOR_TOOL: &str = "ask_director";

fn ask_director_tool() -> LlmTool {
    LlmTool {
        name: ASK_DIRECTOR_TOOL.to_string(),
        description: "Stop and ask the director a blocking question ONLY when you cannot proceed \
            without a decision that only they can make — a genuine ambiguity, a missing spec or \
            credential, or contradictory requirements. Give your recommended default for each \
            question so they can accept quickly. Do NOT use it for choices you can reasonably make \
            yourself. Calling this ends your work on this stage until the director answers; prefer \
            to ask before making expensive or irreversible changes."
            .to_string(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": "One sentence: what you are blocked on."
                },
                "questions": {
                    "type": "array",
                    "description": "The specific decisions you need from the director.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string", "description": "The decision you need." },
                            "whyBlocked": { "type": "string", "description": "Why you cannot proceed without it." },
                            "recommendedDefault": { "type": "string", "description": "Your best answer if the director does not specify." }
                        },
                        "required": ["question", "recommendedDefault"]
                    }
                }
            },
            "required": ["summary", "questions"]
        }),
    }
}

/// The structured verdict channel for auto-loop review stages (API substrate).
/// A tool call parses identically across providers, where the `VERDICT:` text
/// sentinel depended on model compliance and silently gated the run when a
/// model phrased it differently.
pub const SUBMIT_VERDICT_TOOL: &str = "submit_verdict";

fn submit_verdict_tool() -> LlmTool {
    LlmTool {
        name: SUBMIT_VERDICT_TOOL.to_string(),
        description: "Deliver your review verdict. Call this EXACTLY ONCE, when your findings are \
            complete: verdict `pass` if the work is acceptable, `changes_requested` if it must be \
            revised. Put your full findings in `findings` — that text is handed to the next stage \
            (and, on `changes_requested`, to the stage being sent back), so include every finding \
            with its severity, location, and the concrete fix."
            .to_string(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "verdict": {
                    "type": "string",
                    "enum": ["pass", "changes_requested"],
                    "description": "The review outcome."
                },
                "findings": {
                    "type": "string",
                    "description": "The complete findings backing the verdict."
                }
            },
            "required": ["verdict", "findings"]
        }),
    }
}

/// Parse a `submit_verdict` tool input. Tolerant on the verdict token (case,
/// hyphens); `None` for an unrecognized value — the caller falls back to the
/// text sentinel and, failing that, the human gate.
fn parse_submit_verdict(u: &LlmToolUse) -> (Option<crate::orchestrator::types::ReviewVerdict>, String) {
    use crate::orchestrator::types::ReviewVerdict;
    let verdict = u
        .input
        .get("verdict")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase().replace('-', "_"))
        .and_then(|s| match s.as_str() {
            "pass" => Some(ReviewVerdict::Pass),
            "changes_requested" => Some(ReviewVerdict::ChangesRequested),
            _ => None,
        });
    let findings = u
        .input
        .get("findings")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    (verdict, findings)
}

/// One plain user message — the seed conversation for a fresh stage.
pub fn user_messages(text: &str) -> Vec<LlmMessage> {
    vec![LlmMessage { role: LlmRole::User, content: LlmContent::Text(text.to_string()) }]
}

/// A completed earlier stage a running stage may consult via `ask_stage`:
/// its archived artifact + journal narration, and the model that produced
/// them (the answer comes from THAT model — the point is to ask the mind
/// that did the work, not to re-read its paper).
#[derive(Clone, Debug)]
pub struct PeerStage {
    /// 0-based pipeline position (surfaced to the model as 1-based `step`).
    pub position: i64,
    pub role: String,
    pub model: String,
    /// The stage's artifact text, pre-capped by the builder.
    pub artifact_text: String,
    /// Digest of the stage's journal narration, pre-capped by the builder.
    pub journal_digest: String,
}

/// The inter-stage query channel: lets a stage ask a completed earlier stage
/// a question instead of guessing at its intent. Only offered when peers
/// exist.
pub const ASK_STAGE_TOOL: &str = "ask_stage";

fn ask_stage_tool(peers: &[PeerStage]) -> LlmTool {
    let roster = peers
        .iter()
        .map(|p| format!("step {}: {} ({})", p.position + 1, p.role.replace('_', " "), p.model))
        .collect::<Vec<_>>()
        .join("; ");
    LlmTool {
        name: ASK_STAGE_TOOL.to_string(),
        description: format!(
            "Ask a completed earlier pipeline stage a SPECIFIC question about its work — its \
             intent, a decision it made, or a detail its summary omits. The answer comes from \
             that stage's own model with its archived work as context. Available stages: {roster}. \
             Use sparingly (each question costs a model call); prefer reading the workspace for \
             anything a file can answer."
        ),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "step": {
                    "type": "integer",
                    "description": "The 1-based step number of the stage to ask."
                },
                "question": {
                    "type": "string",
                    "description": "The specific question."
                }
            },
            "required": ["step", "question"]
        }),
    }
}

/// The 1-based `step` an `ask_stage` call names (0 when missing).
fn ask_stage_step(u: &LlmToolUse) -> i64 {
    u.input.get("step").and_then(|v| v.as_i64()).unwrap_or(0)
}

/// The peer an `ask_stage` call asks, if its `step` names one.
fn peer_at<'a>(peers: &'a [PeerStage], u: &LlmToolUse) -> Option<&'a PeerStage> {
    let step = ask_stage_step(u);
    peers.iter().find(|p| p.position + 1 == step)
}

/// Answer an `ask_stage` call: a one-shot, tool-less completion against the
/// PEER's model, seeded with the peer's archived artifact + journal. Returns
/// `(answer_text, cost_usd, input_tokens, output_tokens)`; errors come back
/// as tool-result error strings so the asking stage can carry on without the
/// answer.
async fn answer_ask_stage(
    peers: &[PeerStage],
    u: &LlmToolUse,
    client: &reqwest::Client,
    cancel: &AtomicBool,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
) -> (String, bool, Option<f64>, u64, u64, Option<String>) {
    let step = ask_stage_step(u);
    let question = u.input.get("question").and_then(|v| v.as_str()).unwrap_or("").trim();
    let Some(peer) = peer_at(peers, u) else {
        let roster = peers.iter().map(|p| (p.position + 1).to_string()).collect::<Vec<_>>().join(", ");
        return (
            format!("ERROR: no completed stage at step {step} — available steps: {roster}"),
            false,
            Some(0.0),
            0,
            0,
            None,
        );
    };
    if question.is_empty() {
        return ("ERROR: ask_stage needs a non-empty question".into(), false, Some(0.0), 0, 0, None);
    }
    let (provider, api_base, api_key) = match crate::chat_engine::resolve_provider(&peer.model) {
        Ok(t) => t,
        Err(e) => return (format!("ERROR: could not reach that stage's model: {e}"), false, Some(0.0), 0, 0, None),
    };
    let system = format!(
        "You are the {} stage of an automated development pipeline. You already completed your \
         work; below is your archived output. A later stage is asking you a question about it. \
         Answer concisely and concretely, grounded in your archived work — say so plainly if the \
         archive doesn't contain the answer.",
        peer.role.replace('_', " "),
    );
    let mut context = String::new();
    if !peer.artifact_text.trim().is_empty() {
        context.push_str(&format!("Your final output was:\n{}\n\n", peer.artifact_text));
    }
    if !peer.journal_digest.trim().is_empty() {
        context.push_str(&format!("Your working notes were:\n{}\n\n", peer.journal_digest));
    }
    context.push_str(&format!("The question from the later stage:\n{question}"));
    let req = LlmRequest {
        model: peer.model.clone(),
        max_tokens: 2048,
        system,
        messages: user_messages(&context),
        tools: vec![],
        tool_choice: None,
        effort: None,
        cache: false,
        cache_key: None,
    };
    let mut on_retry = |attempt: u32, of: u32, delay: u64, kind: crate::error::ProviderErrorKind| {
        emitter.notice(&retry_notice(attempt, of, delay, kind));
    };
    match complete_with_retry(
        provider.as_ref(),
        &api_base,
        api_key.as_deref(),
        &req,
        client,
        cancel,
        DEFAULT_MAX_RETRIES,
        &mut on_retry,
    )
    .await
    {
        Ok(resp) => {
            // `None`: the peer's answer came back with no price (its geo).
            let cost = crate::token_engine::request_cost_for_geo(
                &peer.model,
                resp.inference_geo.as_deref(),
                resp.input_tokens,
                resp.output_tokens,
                resp.cache_read_tokens,
                resp.cache_creation_tokens,
            );
            let text = resp.text.trim().to_string();
            let answer = if text.is_empty() { "(the stage had no answer)".to_string() } else { text };
            (answer, true, cost, resp.input_tokens, resp.output_tokens, resp.inference_geo)
        }
        Err(e) => (format!("ERROR: the stage could not answer: {e}"), false, Some(0.0), 0, 0, None),
    }
}

/// Fraction of the model's context window the request may fill before old
/// tool results start being compacted.
pub(crate) const CONTEXT_FILL_RATIO_PCT: usize = 70;
/// Where compaction stops, well under the trigger: each one rewrites the
/// cached prompt prefix, and on a model with preserved thinking drops the
/// loop's thinking, so it should buy several rounds, not one.
pub(crate) const CONTEXT_TARGET_PCT: usize = 50;
/// Context-window guess (tokens) for models the catalog doesn't know. Small
/// local models are exactly the ones that die on an overgrown history, so the
/// guess is deliberately conservative.
pub(crate) const DEFAULT_CONTEXT_TOKENS: usize = 100_000;
/// What a compacted tool result is truncated to.
const COMPACTED_RESULT_CHARS: usize = 500;
/// The newest messages are never compacted — the model needs its recent
/// working set intact.
const COMPACTION_KEEP_TAIL: usize = 4;

/// Rough size (chars) of one message's model-visible content (the
/// director's context budget measures with it too).
pub(crate) fn message_chars(m: &LlmMessage) -> usize {
    match &m.content {
        LlmContent::Text(t) => t.len(),
        LlmContent::Multimodal(blocks) => blocks
            .iter()
            .map(|b| match b {
                crate::providers::LlmBlock::Text(t) => t.len(),
                crate::providers::LlmBlock::Image { data, .. } => data.len() / 2,
            })
            .sum(),
        LlmContent::AssistantWithTools { raw, text, tool_uses } => {
            // With thinking enabled, `raw` (replayed verbatim, thinking blocks
            // included) is what actually rides the wire and can dwarf the
            // visible text — counting only text+tools undercounts exactly
            // when the guard matters most.
            if raw.is_empty() {
                text.len() + tool_uses.iter().map(|u| u.input.to_string().len()).sum::<usize>()
            } else if crate::providers::openai_compat::is_responses_raw(raw) {
                crate::providers::openai_compat::responses_raw_chars(raw)
            } else {
                raw.iter().map(|v| v.to_string().len()).sum()
            }
        }
        LlmContent::ToolResults(rs) => rs.iter().map(|r| r.content.len()).sum(),
    }
}

/// Once the history estimate passes `trigger_chars`, compact the OLDEST tool
/// results (never the last [`COMPACTION_KEEP_TAIL`] messages) until it fits
/// `target_chars`. Returns how many results were compacted. Old tool output is
/// the safest thing to shrink: the model has already acted on it, and the
/// marker says how to get it back.
fn compact_history(messages: &mut [LlmMessage], system_chars: usize, trigger_chars: usize, target_chars: usize) -> usize {
    let mut total: usize = system_chars + messages.iter().map(message_chars).sum::<usize>();
    if total <= trigger_chars {
        return 0;
    }
    let mut compacted = 0usize;
    let end = messages.len().saturating_sub(COMPACTION_KEEP_TAIL);
    for m in messages[..end].iter_mut() {
        if total <= target_chars {
            break;
        }
        if let LlmContent::ToolResults(results) = &mut m.content {
            for r in results.iter_mut() {
                if r.content.len() > COMPACTED_RESULT_CHARS + 200 {
                    let keep = crate::chat_engine::truncate_char_safe(&r.content, COMPACTED_RESULT_CHARS);
                    let new = format!(
                        "{keep}\n… [older tool output compacted to keep the conversation inside the model's context window — re-run the tool if you need it again]"
                    );
                    total -= r.content.len().saturating_sub(new.len());
                    r.content = new;
                    compacted += 1;
                    if total <= target_chars {
                        break;
                    }
                }
            }
        }
    }
    compacted
}

#[cfg(test)]
mod untrusted_tests {
    #[test]
    fn a_sub_agent_reads_tool_output_marked_and_a_denial_unmarked() {
        let out = super::model_copy("mcp__jira__get_issue", "body", false);
        assert_eq!(out, "[untrusted output from mcp:jira]\nbody");
        assert_eq!(super::model_copy("run_command", "Command not run", true), "Command not run");
        let big = "x".repeat(super::TOOL_RESULT_CAP_BYTES * 2);
        assert!(super::model_copy("read_file", &big, false).len() < super::TOOL_RESULT_CAP_BYTES + 300, "capped, then marked");
    }
}

/// Test-only re-export of [`compact_history`] (the fn itself stays private),
/// with one size as both its trigger and its target.
#[cfg(test)]
pub fn compact_history_for_tests(
    messages: &mut [LlmMessage],
    system_chars: usize,
    target_chars: usize,
) -> usize {
    compact_history(messages, system_chars, target_chars, target_chars)
}

/// The model's context window (tokens) from the provider catalog, or the
/// conservative default when unknown.
fn model_context_tokens(model: &str) -> usize {
    crate::provider_router::ProviderRouter::load()
        .ok()
        .and_then(|r| r.find_model(model).map(|(_, mi)| mi.max_context as usize))
        .filter(|c| *c > 0)
        .unwrap_or(DEFAULT_CONTEXT_TOKENS)
}

/// The last-resort question text when a block carries no usable summary either.
const BLOCK_FALLBACK_QUESTION: &str = "The stage needs a decision to proceed.";

/// Normalize a parsed/salvaged [`BlockedAsk`] so the director ALWAYS sees usable
/// context — never a blank question label. For each question: an empty/whitespace
/// `question` is backfilled (from its `why_blocked`, else the ask's `summary`,
/// else the fallback); a question with NO text at all (no question/why/default)
/// is dropped. If that leaves no questions, one is synthesized from the summary.
/// The summary itself is backfilled to the fallback when blank so the UI header
/// is never empty either.
fn normalize_blocked_ask(ask: BlockedAsk) -> BlockedAsk {
    let summary_text = |s: &str| -> String {
        if s.trim().is_empty() {
            BLOCK_FALLBACK_QUESTION.to_string()
        } else {
            s.trim().to_string()
        }
    };
    let mut out: Vec<BlockedQuestion> = Vec::new();
    for mut q in ask.questions {
        let has_q = !q.question.trim().is_empty();
        let has_why = !q.why_blocked.trim().is_empty();
        let has_def = !q.recommended_default.trim().is_empty();
        if !has_q && !has_why && !has_def {
            continue; // entirely empty — nothing to show; drop it.
        }
        if !has_q {
            q.question = if has_why {
                q.why_blocked.trim().to_string()
            } else {
                summary_text(&ask.summary)
            };
        }
        out.push(q);
    }
    if out.is_empty() {
        out.push(BlockedQuestion {
            question: summary_text(&ask.summary),
            why_blocked: String::new(),
            recommended_default: String::new(),
        });
    }
    BlockedAsk { summary: summary_text(&ask.summary), questions: out }
}

/// Parse an `ask_director` tool call's input into a [`BlockedAsk`]. With
/// [`BlockedAsk`]/[`BlockedQuestion`] tolerant of missing/aliased fields, the
/// strict parse succeeds for ANY array-of-objects payload — so a well-formed
/// multi-question ask keeps every question. The result is [`normalize_blocked_ask`]d
/// so no question ever renders blank; a strict parse is accepted only if that
/// leaves at least one question with real text, otherwise (or on a hard parse
/// failure) we salvage from the raw JSON — mapping over ALL elements (bare-string
/// or object, either field casing), then normalizing the same way. Never crashes.
pub(crate) fn parse_ask_director(u: &LlmToolUse) -> BlockedAsk {
    if let Ok(ask) = serde_json::from_value::<BlockedAsk>(u.input.clone()) {
        let normalized = normalize_blocked_ask(ask);
        if normalized.questions.iter().any(|q| !q.question.trim().is_empty()) {
            return normalized;
        }
    }
    // Salvage path: pull whatever is present out of the raw JSON, tolerating a
    // bare-string question, either field casing, and any number of questions.
    let summary = u
        .input
        .get("summary")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_default();
    let field = |q: &serde_json::Value, camel: &str, snake: &str| -> String {
        q.get(camel)
            .or_else(|| q.get(snake))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_default()
    };
    let questions: Vec<BlockedQuestion> = u
        .input
        .get("questions")
        .and_then(|q| q.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|q| {
                    if let Some(s) = q.as_str() {
                        return Some(BlockedQuestion {
                            question: s.to_string(),
                            why_blocked: String::new(),
                            recommended_default: String::new(),
                        });
                    }
                    if q.is_object() {
                        return Some(BlockedQuestion {
                            question: field(q, "question", "question"),
                            why_blocked: field(q, "whyBlocked", "why_blocked"),
                            recommended_default: field(q, "recommendedDefault", "recommended_default"),
                        });
                    }
                    None
                })
                .collect()
        })
        .unwrap_or_default();
    // Normalization backfills blank question text and synthesizes one from the
    // summary when the array yields nothing usable — so both paths guarantee it.
    normalize_blocked_ask(BlockedAsk { summary, questions })
}

/// Pre-execution hook for a tool call. `Some(denial)` skips the tool and
/// feeds `denial` back to the model as an error tool_result; `None` lets it
/// run. TALK sub-agents use it to route a dangerous `run_command` through
/// the user's approval card; DIRECT stages (unattended by design) pass no
/// gate.
#[async_trait::async_trait]
pub trait ToolGate: Send + Sync {
    async fn check(&self, name: &str, input: &serde_json::Value) -> Option<String>;

    /// What a write `check` just let through must still be as it lands
    /// (#1229, Talk's sub-agents): checked again on the path the write
    /// resolves to. `None`: nothing more.
    fn write_check(&self, _name: &str, _input: &serde_json::Value) -> Option<crate::talk_guard::WriteCheck> {
        None
    }

    /// A call Talk's Ask first holds (#1231): ask the user on its card, and
    /// `Some(denial)` when they decline. A gate with nobody to ask refuses.
    async fn ask_first(&self, _name: &str, _input: &serde_json::Value) -> Option<String> {
        Some(crate::permissions::CANNOT_ASK.to_string())
    }

    /// Whether the workspace's mission ships nothing (#1238): the commands
    /// the loop runs then start behind the process barrier
    /// (`ship_barrier`).
    fn ships_nothing(&self) -> bool {
        false
    }

    /// A First build's stage tools (#1318): when `Some`, every workspace
    /// tool call this gate lets through runs on them (confined reads,
    /// writes and edits, commands under the proven profile) instead of
    /// `execute_tool_with_env`, and the loop journals what the boundary
    /// refused.
    fn first_build(&self) -> Option<std::sync::Arc<crate::orchestrator::first_build::StageTools>> {
        None
    }
}

/// Tools the loop offers and executes on the caller's behalf, beyond the
/// workspace set — TALK sub-agents use it for the workspace's MCP servers
/// (`mcp__server__tool`). The caller decides which tools to offer (its own
/// allowlist); the loop only asks `owns` to route a call and `call` to run
/// it. An `Err` comes back to the model as an error tool_result.
#[async_trait::async_trait]
pub trait ExternalTools: Send + Sync {
    fn definitions(&self) -> Vec<LlmTool>;
    fn owns(&self, name: &str) -> bool;
    async fn call(&self, name: &str, input: &serde_json::Value) -> Result<String, String>;
}

/// Run the tool-use loop against `provider` until it returns a final answer
/// (or `max_iterations` is hit, or `cancel` is set). Tools execute in
/// `workspace_path`. The cancel flag is checked at the top of each iteration:
/// when set, the loop stops before the next model turn, closes the journal
/// with a notice, and returns an UNFINISHED result (the caller maps it to a
/// failed stage that lands in the normal halt-recovery flow).
///
/// An error drops the rounds already spent; a caller that bills them uses
/// [`run_agentic_loop_billed`].
#[allow(clippy::too_many_arguments)]
pub async fn run_agentic_loop(
    provider: &dyn LlmProvider,
    api_base: &str,
    api_key: Option<&str>,
    client: &reqwest::Client,
    model: &str,
    system: &str,
    initial_messages: Vec<LlmMessage>,
    workspace_path: &Path,
    max_iterations: usize,
    cancel: &std::sync::Arc<AtomicBool>,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
    allowed_tools: Option<&[String]>,
    effort: Option<Effort>,
    sandbox_roots: Option<&[String]>,
    verdict_tool: bool,
    spend_limit: Option<f64>,
    peers: &[PeerStage],
    gate: Option<&dyn ToolGate>,
    external: Option<&dyn ExternalTools>,
) -> AppResult<AgenticResult> {
    run_agentic_loop_billed(
        provider, api_base, api_key, client, model, system, initial_messages, workspace_path,
        max_iterations, cancel, emitter, allowed_tools, effort, sandbox_roots, verdict_tool,
        spend_limit, peers, gate, external, &[],
    )
    .await
    .map_err(|f| f.error)
}

/// [`run_agentic_loop`], keeping what a failed loop already spent: an error
/// after N rounds (retries exhausted, a context 400, a body that could not be
/// read) comes back as a [`LoopFailure`] carrying those rounds' usage, cost
/// and transcript, so the caller bills them and can continue the run.
#[allow(clippy::too_many_arguments)]
pub async fn run_agentic_loop_billed(
    provider: &dyn LlmProvider,
    api_base: &str,
    api_key: Option<&str>,
    client: &reqwest::Client,
    model: &str,
    system: &str,
    // The seed conversation: a fresh stage passes one user message
    // (`initial_user_messages`); an answered `ask_director` block passes its
    // saved transcript + the answer turn (see `resume_messages_for_answered_block`).
    initial_messages: Vec<LlmMessage>,
    workspace_path: &Path,
    max_iterations: usize,
    cancel: &std::sync::Arc<AtomicBool>,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
    // Per-stage tool allowlist. `None` grants the full workspace tool set;
    // `Some(list)` restricts the agent to exactly those tools (a review stage
    // runs read-only, an implementer gets write/run, etc.).
    allowed_tools: Option<&[String]>,
    // How hard the model thinks per turn. `None` ⇒ no thinking (today's
    // behavior). Also raises the `max_tokens` floor so deep thinking doesn't
    // truncate the answer.
    effort: Option<Effort>,
    // Sandbox write roots when the mission is sandboxed (`Some` ⇒ in-process
    // `run_command` runs under seatbelt and `write_file` is confined).
    sandbox_roots: Option<&[String]>,
    // Auto-loop review stage: expose `submit_verdict` so the verdict arrives
    // as a structured tool call instead of a fragile text sentinel.
    verdict_tool: bool,
    // Remaining run-budget headroom (USD) when the stage started. The old
    // budget gate only checked BETWEEN stages, so one 100-turn stage could
    // blow through the whole budget unchecked; with a limit set, the loop
    // stops opening new tool turns once the stage's own spend crosses it and
    // closes with what it has (same forced-close path as the iteration cap).
    spend_limit: Option<f64>,
    // Completed earlier stages this stage may consult via `ask_stage`.
    // Empty ⇒ the tool is not offered.
    peers: &[PeerStage],
    // Optional pre-execution gate (see [`ToolGate`]); `None` runs every tool.
    gate: Option<&dyn ToolGate>,
    // Optional caller-owned tools (see [`ExternalTools`]) — offered as given,
    // outside the workspace allowlist, executed by the caller.
    external: Option<&dyn ExternalTools>,
    // Variables every `run_command` starts with: a crew stage's workspace
    // port block (#1303). Empty for everyone else.
    command_env: &[(String, String)],
) -> Result<AgenticResult, Box<LoopFailure>> {
    let mut tools = build_llm_tools();
    if let Some(allowed) = allowed_tools {
        // Implied grants keep allowlists saved before a tool existed working:
        // read access (read_file/list_files) implies the read-only search
        // tools (grep/glob), and write_file implies the safer edit_file. An
        // explicit grant of the new names works too.
        let has = |name: &str| allowed.iter().any(|a| a == name);
        tools.retain(|t| match t.name.as_str() {
            "grep" | "glob" => {
                has(&t.name) || has("read_file") || has("list_files")
            }
            "edit_file" => has(&t.name) || has("write_file"),
            other => has(other),
        });
    }
    // The escape valve is appended AFTER the allowlist filter so it is always
    // available to a DIRECT stage — even a review stage whose allowlist is
    // read-only. It is deliberately NOT part of `build_llm_tools` (shared with
    // TALK), which has a human present and no use for a director-ask tool.
    tools.push(ask_director_tool());
    // Same placement rationale for the auto-loop verdict channel: it must
    // survive a review stage's read-only allowlist.
    if verdict_tool {
        tools.push(submit_verdict_tool());
    }
    // Inter-stage query channel — also allowlist-independent (asking an
    // earlier stage is not a workspace mutation).
    if !peers.is_empty() {
        tools.push(ask_stage_tool(peers));
    }
    if let Some(ext) = external {
        tools.extend(ext.definitions());
    }
    let mut messages: Vec<LlmMessage> = initial_messages;
    // A model with preserved thinking can refuse a thinking block whose
    // system prompt, tools or earlier messages changed since. A saved
    // conversation (an answered question, a Resume, a continued sub-agent) may
    // meet another prompt or tool list now, so it goes on without its
    // thinking; its text, tool calls and results stay.
    let preserved = preserves_thinking(model);
    if preserved {
        forget_thinking(&mut messages);
    }
    let mut out = AgenticResult::default();
    // What its commands are read against for the stage's evidence (#1483).
    let evidence_scope = crate::orchestrator::evidence::stage_scope(workspace_path);
    // A call's journal entry: with its id, so its result pairs with it, and
    // for a command what its exit status can prove.
    let call_entry = |u: &crate::providers::LlmToolUse| {
        let mut entry = serde_json::json!({
            "kind": "tool", "tool": u.name, "hint": crate::orchestrator::live::tool_hint(&u.input), "callId": u.id,
        });
        crate::orchestrator::evidence::note_call(&mut entry, Some(&u.input), &evidence_scope);
        entry
    };
    // The files this loop's tools read or wrote, as they saw them, so a
    // `write_file` never overwrites a file blind (`file_seen`).
    let file_seen = std::sync::Arc::new(parking_lot::Mutex::new(crate::file_seen::FileSeen::default()));
    // Why the loop left its turn budget: the iteration cap (default) or a
    // mid-stage budget stop. Drives the forced-close notice below.
    let mut budget_stopped = false;
    // Context-window guard: chars ≈ 4×tokens; compaction starts at 70% fill
    // and stops at 50%. Small-window models (locals, some OpenAI-compat) used
    // to die mid-stage with a context 400 the retry could never fix.
    let window_chars = model_context_tokens(model) * 4;
    let compact_past = window_chars * CONTEXT_FILL_RATIO_PCT / 100;
    let compact_to = window_chars * CONTEXT_TARGET_PCT / 100;
    // How long to pace before the next call, set from the previous response's
    // reported rate-limit headroom (see `compute_throttle`). Applied at the top
    // of the loop so it covers every path that issues another call.
    let mut pending_throttle: Option<u64> = None;

    for round in 0..max_iterations {
        if cancel.load(Ordering::Relaxed) {
            emitter.notice("stopped by the director");
            out.text = "(stopped by the director)".to_string();
            // Keep the conversation so a Resume CONTINUES instead of re-paying
            // the whole exploration (same mechanism as an answered block).
            out.transcript = messages.clone();
            out.blocked_transcript =
                Some(BlockedTranscript { messages, ask_tool_use_id: String::new() });
            return Ok(out);
        }

        // Proactive throttle: ride out a nearly-spent input-token window instead
        // of charging into a guaranteed 429. Interruptible by a director stop.
        if let Some(wait) = pending_throttle.take() {
            emitter.notice(&throttle_notice(wait));
            if !interruptible_sleep(wait, cancel).await {
                emitter.notice("stopped by the director");
                out.text = "(stopped by the director)".to_string();
                out.transcript = messages.clone();
                out.blocked_transcript =
                    Some(BlockedTranscript { messages, ask_tool_use_id: String::new() });
                return Ok(out);
            }
        }

        // Keep the request inside the model's window: compact the oldest tool
        // results once the estimate crosses the fill threshold. (This breaks
        // the prompt-cache prefix for the turn it fires on — acceptable, it
        // only happens when the alternative is a hard context 400.)
        let n = compact_history(&mut messages, system.len(), compact_past, compact_to);
        if n > 0 {
            if preserved {
                // The thinking after a shortened result no longer matches it.
                forget_thinking(&mut messages);
            }
            emitter.notice(&format!(
                "context window filling — compacted {n} older tool result(s) to stay under the model's limit"
            ));
        }

        let req = LlmRequest {
            model: model.to_string(),
            // Within the model's output cap, which a model like GPT-4o
            // (16,384) enforces with a 400.
            max_tokens: crate::provider_router::clamp_to_model_output(model, max_tokens_for(effort)),
            system: system.to_string(),
            messages: messages.clone(),
            tools: tools.clone(),
            tool_choice: None,
            effort,
            // Agentic stage loop: system prompt, tool schemas and accumulated
            // history are re-sent every iteration — cache the stable prefix.
            cache: true,
            cache_key: None,
        };
        // Transient failures (rate limit, overload, 5xx, a connection that never opened) are
        // retried in place with backoff — the accumulated message history is
        // preserved, so a momentary blip never costs the stage its work or forces
        // a halt. Each wait is narrated into the journal.
        let mut on_retry = |attempt: u32, of: u32, delay: u64, kind: ProviderErrorKind| {
            emitter.notice(&retry_notice(attempt, of, delay, kind));
        };
        let resp = complete_with_retry(
            provider,
            api_base,
            api_key,
            &req,
            client,
            cancel,
            DEFAULT_MAX_RETRIES,
            &mut on_retry,
        )
        .await;
        let resp = match resp {
            Ok(resp) => resp,
            Err(error) => {
                // The rounds before this one were billed: hand them back with
                // the error. Their conversation (it ends on a complete round)
                // is the resume point; with no round of this call done there
                // is nothing new to continue from. Counted in rounds, not
                // tokens: a gateway that reports no usage still did them.
                if round > 0 {
                    out.transcript = messages.clone();
                    out.blocked_transcript =
                        Some(BlockedTranscript { messages, ask_tool_use_id: String::new() });
                }
                out.text = format!("(agentic loop failed: {error})");
                return Err(Box::new(LoopFailure { error, partial: out }));
            }
        };
        add_request_usage(&mut out, model, &resp);
        // Pace the next call if this response says the window is nearly spent.
        pending_throttle = compute_throttle(&resp);

        // Escape valve: if the model called `ask_director`, asking supersedes
        // acting. Stop the loop immediately — do NOT execute this turn's tools
        // (including any other tool_uses, which are discarded), do NOT push more
        // messages, and do NOT continue. The result is unfinished (it's a block,
        // not a completed answer); the caller parks the stage and re-runs it
        // once the director answers.
        // A question whose arguments aren't valid JSON is not one: it gets
        // its error result in the execution loop, and the model asks again.
        if let Some(u) = resp.tool_uses.iter().find(|u| u.name == ASK_DIRECTOR_TOOL && u.input_error.is_none()) {
            let ask = parse_ask_director(u);
            emitter.notice(&format!("paused to ask the director: {}", ask.summary));
            // Persist the conversation INCLUDING the asking turn, so the
            // answered stage continues right here instead of re-running (and
            // re-paying for) everything that led to the question.
            let mut tmsgs = messages.clone();
            tmsgs.push(LlmMessage {
                role: LlmRole::Assistant,
                content: LlmContent::AssistantWithTools {
                    raw: resp.raw_content.clone(),
                    text: resp.text.clone(),
                    tool_uses: resp.tool_uses.clone(),
                },
            });
            out.blocked_transcript =
                Some(BlockedTranscript { messages: tmsgs, ask_tool_use_id: u.id.clone() });
            out.blocked = Some(ask);
            out.transcript = messages.clone();
            return Ok(out);
        }

        // Structured verdict: a well-formed `submit_verdict` call ends the
        // stage — the findings ARE the artifact. Sibling tool calls in the
        // same turn are discarded (the verdict supersedes further acting). A
        // malformed verdict value falls through to the execution loop, which
        // feeds an error result back so the model retries with a valid token.
        if let Some(u) = resp.tool_uses.iter().find(|u| u.name == SUBMIT_VERDICT_TOOL) {
            let (verdict, findings) = parse_submit_verdict(u);
            if let Some(v) = verdict {
                out.verdict = Some(v);
                out.text = if findings.is_empty() { resp.text.trim().to_string() } else { findings };
                out.finished = true;
                out.transcript = messages.clone();
                return Ok(out);
            }
        }

        let is_final =
            resp.stop_reason != LlmStopReason::ToolUse || resp.tool_uses.is_empty();

        // Truncation during tool use: feed back errors and retry (mirrors send_agentic).
        if matches!(resp.stop_reason, LlmStopReason::MaxTokens) && !resp.tool_uses.is_empty() {
            // Truncation path: do NOT replay raw_content verbatim. A turn cut off
            // at max_tokens can carry an unsigned/partial trailing thinking block,
            // and replaying it 400s the next request. The turn is rebuilt from
            // text + tool_uses, its leading signed thinking kept in front (a
            // budget-thinking model 400s an assistant turn without it).
            messages.push(truncated_round_turn(&resp));
            let errs: Vec<LlmToolResult> = resp
                .tool_uses
                .iter()
                .map(|u| LlmToolResult {
                    tool_use_id: u.id.clone(),
                    content: "ERROR: response truncated at max_tokens; retry with smaller output."
                        .into(),
                    is_error: true,
                })
                .collect();
            messages.push(LlmMessage {
                role: LlmRole::User,
                content: LlmContent::ToolResults(errs),
            });
            continue;
        }

        if is_final {
            out.text = resp.text.trim().to_string();
            out.finished = true;
            // The conversation INCLUDING the answer, so a continuation ("also
            // check X") reads as a reply to what the model already reported.
            out.transcript = with_final_answer(&messages, &out.text);
            return Ok(out);
        }

        // Emit narration text before processing tool calls.
        emitter.text(&resp.text);

        // Record the assistant tool-use turn — the full content array verbatim,
        // so the next turn's replay preserves signed thinking and the exact
        // block order (required when thinking is on).
        messages.push(LlmMessage {
            role: LlmRole::Assistant,
            content: LlmContent::AssistantWithTools {
                raw: resp.raw_content.clone(),
                text: resp.text.clone(),
                tool_uses: resp.tool_uses.clone(),
            },
        });

        // Mid-stage budget stop: the stage's own spend crossed the remaining
        // run-budget headroom. Void this turn's tool calls (a result per
        // tool_use is required) and fall through to the forced close — the
        // stage ends with a real summary instead of ploughing further past
        // the cap. Final answers and blocks above are never disturbed.
        if let Some(limit) = spend_limit {
            let spent = out.cost_usd + out.peer_cost_usd;
            if spent >= limit {
                emitter.notice(&format!(
                    "run budget reached mid-stage ({} spent by this stage) — closing with what it has",
                    crate::token_engine::format_usd(spent)
                ));
                let voided: Vec<LlmToolResult> = resp
                    .tool_uses
                    .iter()
                    .map(|u| LlmToolResult {
                        tool_use_id: u.id.clone(),
                        content: "not executed — the run's budget was reached; write your final answer now"
                            .into(),
                        is_error: true,
                    })
                    .collect();
                messages.push(LlmMessage { role: LlmRole::User, content: LlmContent::ToolResults(voided) });
                budget_stopped = true;
                out.spend_stopped = true;
                break;
            }
        }

        // Execute each tool, collect results + log.
        let mut results: Vec<LlmToolResult> = Vec::new();
        for u in &resp.tool_uses {
            // Stopped since the model asked: no further call of this turn
            // starts. The next round's check ends the loop, and a Resume
            // reads what didn't run.
            if cancel.load(Ordering::Relaxed) {
                results.push(LlmToolResult {
                    tool_use_id: u.id.clone(),
                    content: "not executed — stopped by the director".into(),
                    is_error: true,
                });
                continue;
            }
            // Arguments that weren't valid JSON never run (they would run on
            // `{}`): the model reads the parse error and calls again.
            if let Some(error) = &u.input_error {
                emitter.emit_raw_entry(call_entry(u));
                emitter.emit_raw_entry(serde_json::json!({
                    "kind": "tool_result", "ok": false, "detail": crate::orchestrator::live::summarize(error), "callId": u.id, "refused": true,
                }));
                out.tool_calls.push(ToolCallLog { name: u.name.clone(), input: u.input.clone(), result: error.clone() });
                results.push(LlmToolResult { tool_use_id: u.id.clone(), content: error.clone(), is_error: true });
                continue;
            }
            // Inter-stage consultation: answered by the PEER stage's model in
            // a one-shot completion (async — handled here, not in
            // execute_tool). Errors come back as error results so the asking
            // stage carries on.
            if u.name == ASK_STAGE_TOOL {
                emitter.tool(&u.name, &crate::orchestrator::live::tool_hint(&u.input));
                let (answer, ok, cost, itok, otok, peer_geo) =
                    answer_ask_stage(peers, u, client, cancel, emitter).await;
                emitter.tool_result(ok, &crate::orchestrator::live::summarize(&answer));
                let peer_model = peer_at(peers, u).map(|p| p.model.as_str());
                add_peer_consultation(&mut out, peer_model, cost, itok, otok, peer_geo.as_deref());
                out.tool_calls.push(ToolCallLog {
                    name: u.name.clone(),
                    input: u.input.clone(),
                    result: answer.clone(),
                });
                results.push(LlmToolResult {
                    tool_use_id: u.id.clone(),
                    content: cap_tool_result(&answer),
                    is_error: !ok,
                });
                continue;
            }
            // A malformed `submit_verdict` (unrecognized verdict token) gets an
            // error result instead of executing — the model retries with a
            // valid value; sibling tools in the turn still run normally.
            if u.name == SUBMIT_VERDICT_TOOL {
                results.push(LlmToolResult {
                    tool_use_id: u.id.clone(),
                    content: "ERROR: unrecognized verdict — call submit_verdict again with verdict \
                              set to exactly `pass` or `changes_requested`."
                        .into(),
                    is_error: true,
                });
                continue;
            }
            // Caller-owned tools (MCP servers): executed by the caller, never
            // by the workspace executor; an error is an error tool_result.
            if let Some(ext) = external.filter(|e| e.owns(&u.name)) {
                emitter.tool(&u.name, &crate::orchestrator::live::tool_hint(&u.input));
                // Same gate as a workspace tool: a denial never reaches the server.
                let denial = match gate {
                    Some(g) => g.check(&u.name, &u.input).await,
                    None => None,
                };
                let denied = denial.is_some();
                let (text, ok) = match denial {
                    Some(msg) => (msg, false),
                    None => match ext.call(&u.name, &u.input).await {
                        Ok(t) => (t, true),
                        Err(e) => (e, false),
                    },
                };
                emitter.tool_result(ok, &crate::orchestrator::live::summarize(&text));
                out.tool_calls.push(ToolCallLog { name: u.name.clone(), input: u.input.clone(), result: text.clone() });
                let content = model_copy(&u.name, &text, denied);
                results.push(LlmToolResult { tool_use_id: u.id.clone(), content, is_error: !ok });
                continue;
            }
            emitter.emit_raw_entry(call_entry(u));
            // The chat engine consumes execute_tool's structural `ok`; the
            // orchestrator keeps its own text-based classifier for journal
            // continuity, so it deliberately ignores the bool here.
            //
            // Off-thread (`spawn_blocking`): tool execution is synchronous
            // (process spawns, filesystem) and would otherwise pin a tokio
            // worker for its whole duration — one hung stage could starve
            // every other run in the process. The cancel flag rides along so
            // a director stop interrupts a long `run_command` mid-flight.
            // The gate (when present) may park here on a human decision; a
            // denial never touches the workspace and reads as an error result.
            // A blind overwrite (#1165) inside the workspace is refused before
            // the gate sees it, so no card asks about a write that won't run
            // (#1231); one the gate lets through is checked again as it runs.
            // Outside, the gate's card comes first: the refusal would tell
            // the model whether a file exists there.
            let inside = || crate::talk_guard::Reach::of_workspace(workspace_path, None).outside_card(None, &u.name, &u.input, false, &[]).is_none();
            // A First build's tools check where a write lands before they
            // look at what is there (#1318), so its overwrite check runs
            // inside them, after the boundary's.
            let first_build = gate.and_then(|g| g.first_build());
            let blind = if first_build.is_none() && crate::file_seen::guards(&u.name) && inside() {
                crate::file_seen::refusal_off_thread(std::sync::Arc::clone(&file_seen), workspace_path, &u.name, &u.input).await
            } else {
                None
            };
            let denial = match (&blind, gate) {
                (None, Some(g)) => g.check(&u.name, &u.input).await,
                _ => None,
            };
            let denied = denial.is_some();
            let stopped_before = denied || blind.is_some();
            let (result, exit, refused) = if let Some(msg) = denial {
                (msg, None, None)
            } else if let Some(refusal) = blind {
                (refusal, None, None)
            } else {
                let wp = workspace_path.to_path_buf();
                let name = u.name.clone();
                let input = u.input.clone();
                let roots = sandbox_roots.map(|r| r.to_vec());
                let cancel_flag = std::sync::Arc::clone(cancel);
                let check = gate.and_then(|g| g.write_check(&u.name, &u.input));
                // A command in a mission that ships nothing starts behind
                // the process barrier (#1238).
                let ships_nothing = gate.is_some_and(|g| g.ships_nothing());
                let seen = std::sync::Arc::clone(&file_seen);
                let env = command_env.to_vec();
                tokio::task::spawn_blocking(move || {
                    if let Some(tools) = &first_build {
                        let done = tools.execute(&wp, &name, &input, &cancel_flag, &seen);
                        return (done.text, done.exit, done.refused);
                    }
                    // A write over a file this loop hasn't read, or that
                    // changed since, is refused (#1165).
                    if let Some(refusal) = crate::file_seen::refusal(&seen, &wp, &name, &input) {
                        return (refusal, None, None);
                    }
                    let (result, ok, exit) =
                        execute_tool_with_env(&wp, &name, &input, roots.as_deref(), Some(&cancel_flag), check.as_ref(), ships_nothing, &env);
                    crate::file_seen::note(&seen, &wp, &name, &input, ok);
                    (result, exit, None)
                })
                .await
                .unwrap_or_else(|e| (format!("tool execution task failed: {e}"), None, None))
            };
            // What the first-build boundary refused goes into the journal,
            // counted for the build's receipt (#1318).
            // A command that ran and met the boundary on the way did run.
            let met_boundary = refused.is_some() && crate::orchestrator::first_build::ran_in_sandbox(&result);
            let never_ran = stopped_before || (refused.is_some() && !met_boundary);
            if let Some(action) = refused {
                emitter.emit_raw_entry(crate::orchestrator::first_build::refused_entry(&action));
            }
            let ok = !denied && !crate::orchestrator::live::looks_like_error(&result);
            let mut entry = if u.name == "run_command" {
                // The exit code too, for the stage's evidence (#1483), and
                // whether it was refused before it ran: that is no failed run.
                crate::orchestrator::evidence::api_result(ok, &result, exit, never_ran)
            } else {
                serde_json::json!({ "kind": "tool_result", "ok": ok, "detail": crate::orchestrator::live::summarize(&result) })
            };
            entry["callId"] = serde_json::json!(u.id);
            emitter.emit_raw_entry(entry);
            // The journal keeps the FULL result as evidence; only the copy fed
            // back to the model is capped, to bound input-token growth.
            out.tool_calls.push(ToolCallLog {
                name: u.name.clone(),
                input: u.input.clone(),
                result: result.clone(),
            });
            results.push(LlmToolResult {
                tool_use_id: u.id.clone(),
                content: model_copy(&u.name, &result, denied),
                is_error: denied,
            });
        }
        messages.push(LlmMessage {
            role: LlmRole::User,
            content: LlmContent::ToolResults(results),
        });
    }

    // Exhaustion (or a mid-stage budget stop): the limit landed mid-work.
    // Before declaring the stage lost, force a close — ONE more request with
    // NO tools ("write your final answer with what you have"). 24 turns of
    // good work used to be thrown away because the model never got to write
    // its closing summary; a possibly-incomplete but real handoff beats an
    // empty failure, and the caller annotates it so a downstream review
    // judges it accordingly.
    if !budget_stopped {
        emitter.notice(&format!(
            "iteration cap reached — {max_iterations} of {max_iterations} tool turns used; asking the model to close with what it has"
        ));
    }
    // What a continuation resumes from: the conversation up to the last
    // tool results, WITHOUT the close instruction — a resumed run must not
    // be told it cannot call tools in the same breath as it is given more
    // turns.
    let resume_point = messages.clone();
    if !cancel.load(Ordering::Relaxed) {
        // The budget-stop path already closed with a user turn (the voided
        // tool results carry the close instruction). For the cap path, the
        // instruction is APPENDED to the last tool-result message — the loop
        // always ends one after executing tools — because a separate
        // consecutive user turn breaks role alternation on strict providers.
        // Defensive fallback: a tail that isn't tool results (shouldn't
        // happen) takes the instruction as its own user turn.
        const CLOSE_INSTRUCTION: &str =
            "Your tool budget for this stage is exhausted — you cannot call any more tools. \
             Write your final answer NOW with what you already know: what you accomplished, \
             what remains undone, and anything the next stage must know to continue. \
             If you were reviewing, state your findings so far.";
        if !budget_stopped {
            match messages.last_mut() {
                Some(LlmMessage { content: LlmContent::ToolResults(results), .. })
                    if !results.is_empty() =>
                {
                    if let Some(last) = results.last_mut() {
                        last.content.push_str("\n\n[system] ");
                        last.content.push_str(CLOSE_INSTRUCTION);
                    }
                }
                _ => messages.push(LlmMessage {
                    role: LlmRole::User,
                    content: LlmContent::Text(CLOSE_INSTRUCTION.to_string()),
                }),
            }
        }
        // The SAME tool list rides along: a history containing tool_use /
        // tool_result blocks with an empty `tools` array is a hard 400 on
        // Anthropic ("requests which include tool_use … must define tools"),
        // and keeping the list intact preserves the prompt-cache prefix. The
        // instruction (not a schema change) is what forbids more tool calls;
        // a response that calls tools anyway still yields its text below.
        let req = LlmRequest {
            model: model.to_string(),
            max_tokens: crate::provider_router::clamp_to_model_output(model, max_tokens_for(effort)),
            system: system.to_string(),
            messages: messages.clone(),
            tools: tools.clone(),
            tool_choice: None,
            effort,
            cache: true,
            cache_key: None,
        };
        let mut on_retry = |attempt: u32, of: u32, delay: u64, kind: ProviderErrorKind| {
            emitter.notice(&retry_notice(attempt, of, delay, kind));
        };
        match complete_with_retry(
            provider,
            api_base,
            api_key,
            &req,
            client,
            cancel,
            DEFAULT_MAX_RETRIES,
            &mut on_retry,
        )
        .await
        {
            Ok(resp) => {
                add_request_usage(&mut out, model, &resp);
                let text = resp.text.trim().to_string();
                if !text.is_empty() {
                    out.text = text;
                    out.finished = true;
                    out.closed_at_cap = true;
                    out.transcript = with_final_answer(&resume_point, &out.text);
                    return Ok(out);
                }
            }
            Err(e) => {
                emitter.notice(&format!("forced close failed — {e}"));
            }
        }
    }
    out.text = format!("(agentic loop hit {max_iterations} iterations without finishing)");
    // The turns are spent but the conversation is real work — persist it so a
    // Resume with a fresh turn budget CONTINUES here instead of starting over
    // (from the clean resume point, never from the close instruction).
    out.transcript = resume_point.clone();
    out.blocked_transcript = Some(BlockedTranscript { messages: resume_point, ask_tool_use_id: String::new() });
    Ok(out)
}

/// Add one provider response's usage to `out`, and its cost at `model`'s
/// rate priced as ONE request (its own prompt size picks the tier, its
/// inference geo the multiplier). A request with no price (a model with
/// none, or a geo Octopush can't price) goes to `out.unpriced` instead, with
/// its geo, never at the standard rate.
pub(crate) fn add_request_usage(out: &mut AgenticResult, model: &str, resp: &LlmResponse) {
    if out.requests == 0 {
        out.inference_geo = resp.inference_geo.clone();
    } else if out.inference_geo != resp.inference_geo {
        out.mixed_geo = true;
    }
    out.requests += 1;
    out.input_tokens += resp.input_tokens;
    out.output_tokens += resp.output_tokens;
    out.cache_read_tokens += resp.cache_read_tokens;
    out.cache_creation_tokens += resp.cache_creation_tokens;
    let geo = resp.inference_geo.as_deref();
    let (i, o, cr, cc) = (resp.input_tokens, resp.output_tokens, resp.cache_read_tokens, resp.cache_creation_tokens);
    match crate::token_engine::request_cost_for_geo(model, geo, i, o, cr, cc) {
        Some(cost) => out.cost_usd += cost,
        None => out.unpriced.add(i, o, cr, cc, geo),
    }
}

/// Add one `ask_stage` consultation to `out`: its tokens, and its cost at the
/// PEER model's rate (`None`: the answer, which ran at `geo`, came back with
/// no price, counted in `peer_unpriced` instead of at the standard rate).
pub(crate) fn add_peer_usage(out: &mut AgenticResult, cost: Option<f64>, input: u64, output: u64, geo: Option<&str>) {
    match cost {
        Some(cost) => out.peer_cost_usd += cost,
        None => out.peer_unpriced.add(input, output, 0, 0, geo),
    }
    out.peer_input_tokens += input;
    out.peer_output_tokens += output;
}

/// [`add_peer_usage`] for a consultation of the peer on `model`, also kept
/// per peer model and geo, so the ledger books it at the peer's model: in
/// `peer_spend` when priced, else also in `peer_unpriced_by_model`
/// (`runner::api_stage_booking` books it unpriced on the peer's model).
pub(crate) fn add_peer_consultation(
    out: &mut AgenticResult,
    model: Option<&str>,
    cost: Option<f64>,
    input: u64,
    output: u64,
    geo: Option<&str>,
) {
    add_peer_usage(out, cost, input, output, geo);
    match (model, cost) {
        (Some(model), Some(cost)) => {
            crate::orchestrator::types::PeerSpend::add(&mut out.peer_spend, model, geo, input, output, cost)
        }
        (Some(model), None) => {
            crate::orchestrator::types::PeerUnpriced::add(&mut out.peer_unpriced_by_model, model, geo, input, output)
        }
        (None, _) => {}
    }
}

/// The conversation plus the model's final answer as an assistant turn, so
/// a continuation's note lands as a fresh user turn after it (strict role
/// alternation) and the model sees what it already reported. An empty
/// answer adds nothing.
fn with_final_answer(messages: &[LlmMessage], answer: &str) -> Vec<LlmMessage> {
    let mut t = messages.to_vec();
    if !answer.trim().is_empty() {
        t.push(LlmMessage { role: LlmRole::Assistant, content: LlmContent::Text(answer.to_string()) });
    }
    t
}
