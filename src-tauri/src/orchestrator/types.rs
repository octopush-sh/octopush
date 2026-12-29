//! Domain types shared across the orchestrator.

use serde::{Deserialize, Serialize};

/// What a stage produced. Tagged so the focus pane / "edit by hand" know the shape.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ArtifactKind {
    Plan,
    Review,
    Tests,
    Diff,
    Note,
}

impl ArtifactKind {
    pub fn as_db(&self) -> &'static str {
        match self { Self::Plan => "plan", Self::Review => "review", Self::Tests => "tests", Self::Diff => "diff", Self::Note => "note" }
    }
    pub fn from_db(s: &str) -> Option<Self> {
        match s { "plan" => Some(Self::Plan), "review" => Some(Self::Review), "tests" => Some(Self::Tests), "diff" => Some(Self::Diff), "note" => Some(Self::Note), _ => None }
    }
}

/// Whether a role leaves the worktree dirty for the next stage (the default) or
/// is allowed to perform git/external side-effects (commit/push/release).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum RoleEnvironment { Worktree, Action }
impl RoleEnvironment {
    pub fn as_db(&self) -> &'static str { match self { Self::Worktree => "worktree", Self::Action => "action" } }
    pub fn from_db(s: &str) -> Option<Self> { match s { "worktree" => Some(Self::Worktree), "action" => Some(Self::Action), _ => None } }
}

/// The structured output one stage hands to the next.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StageArtifact {
    pub kind: ArtifactKind,
    /// Human-readable body (the plan, the findings, a summary for code stages).
    pub text: String,
    /// Optional structured detail (e.g. review findings as a list).
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
    /// True for code stages whose real output is the worktree diff (read on demand).
    #[serde(default)]
    pub refs_worktree: bool,
}

/// How a stage executes.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum AgentSubstrate {
    /// In-app via the LLM provider (chat tool-loop helpers).
    Api,
    /// Headless external CLI agent. Not implemented in Phase A.
    Cli,
}

impl AgentSubstrate {
    pub fn as_db(&self) -> &'static str {
        match self {
            AgentSubstrate::Api => "api",
            AgentSubstrate::Cli => "cli",
        }
    }
    pub fn from_db(s: &str) -> Option<Self> {
        match s {
            "api" => Some(AgentSubstrate::Api),
            "cli" => Some(AgentSubstrate::Cli),
            _ => None,
        }
    }
}

/// A review stage's structured pass/changes-requested signal (auto mode).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ReviewVerdict {
    Pass,
    ChangesRequested,
}

/// One question a blocked stage asks the director via the `ask_director` escape
/// valve — the thing it cannot proceed without, paired with the agent's own best
/// guess so the director can accept it in one click.
///
/// Deserialization is deliberately tolerant so a well-formed multi-question ask
/// never collapses to one: EVERY field defaults (a missing one is empty, never a
/// hard parse error), and the underscore fields accept BOTH the schema's
/// camelCase (`whyBlocked`/`recommendedDefault`) and any snake_case drift the
/// model emits (`why_blocked`/`recommended_default`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlockedQuestion {
    #[serde(default)]
    pub question: String,
    #[serde(default, alias = "why_blocked")]
    pub why_blocked: String,
    #[serde(default, alias = "recommended_default")]
    pub recommended_default: String,
}

/// The structured payload of an `ask_director` tool call: a one-line summary of
/// what the stage is blocked on plus the specific questions (each with a
/// recommended default). Persisted as JSON in `run_stages.blocked_questions`
/// while the stage is parked, and surfaced to the director's answer form.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlockedAsk {
    #[serde(default)]
    pub summary: String,
    pub questions: Vec<BlockedQuestion>,
}

/// How a review stage's loop-back behaves. Persisted as text in
/// `*_stages.loop_mode`; absent/unknown ⇒ no loop (linear).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum LoopMode {
    Gated,
    Auto,
}

impl LoopMode {
    pub fn as_db(&self) -> &'static str {
        match self {
            LoopMode::Gated => "gated",
            LoopMode::Auto => "auto",
        }
    }
    pub fn from_db(s: &str) -> Option<Self> {
        match s {
            "gated" => Some(LoopMode::Gated),
            "auto" => Some(LoopMode::Auto),
            _ => None,
        }
    }
}

/// Per-stage lifecycle status (persisted as text in `run_stages.status`).
#[derive(Clone, Debug, PartialEq)]
pub enum StageStatus {
    Pending,
    Running,
    AwaitingCheckpoint,
    Done,
    Failed,
}

impl StageStatus {
    pub fn as_db(&self) -> &'static str {
        match self {
            StageStatus::Pending => "pending",
            StageStatus::Running => "running",
            StageStatus::AwaitingCheckpoint => "awaiting_checkpoint",
            StageStatus::Done => "done",
            StageStatus::Failed => "failed",
        }
    }
    pub fn from_db(s: &str) -> Option<Self> {
        match s {
            "pending" => Some(StageStatus::Pending),
            "running" => Some(StageStatus::Running),
            "awaiting_checkpoint" => Some(StageStatus::AwaitingCheckpoint),
            "done" => Some(StageStatus::Done),
            "failed" => Some(StageStatus::Failed),
            _ => None,
        }
    }
}

/// Run-level status (persisted as text in `runs.status`).
#[derive(Clone, Debug, PartialEq)]
pub enum RunStatus {
    Draft,
    Running,
    Paused,
    Completed,
    Aborted,
    Failed,
}

impl RunStatus {
    pub fn as_db(&self) -> &'static str {
        match self {
            RunStatus::Draft => "draft",
            RunStatus::Running => "running",
            RunStatus::Paused => "paused",
            RunStatus::Completed => "completed",
            RunStatus::Aborted => "aborted",
            RunStatus::Failed => "failed",
        }
    }
    pub fn from_db(s: &str) -> Option<Self> {
        match s {
            "draft" => Some(RunStatus::Draft),
            "running" => Some(RunStatus::Running),
            "paused" => Some(RunStatus::Paused),
            "completed" => Some(RunStatus::Completed),
            "aborted" => Some(RunStatus::Aborted),
            "failed" => Some(RunStatus::Failed),
            _ => None,
        }
    }
}

/// One labeled section of a stage's input dossier: an earlier stage's
/// artifact, tagged with where it came from so the prompt can attribute it.
#[derive(Clone, Debug, PartialEq)]
pub struct InputSection {
    pub kind: ArtifactKind,
    /// Role of the stage that produced this artifact (e.g. "plan").
    pub role: String,
    /// Pipeline position of the producing stage (0-based).
    pub position: i64,
    pub text: String,
    /// True when the producing artifact's real output lives in the worktree.
    pub refs_worktree: bool,
    /// True for the FRESHEST section of its kind — rendered at the full
    /// section cap. Older same-kind sections render compact (a smaller cap,
    /// labeled as earlier context) instead of being silently evicted: two
    /// reviews from different stages both survive into the dossier now.
    pub full_detail: bool,
}

/// The assembled input for a stage. Instead of only the immediately-previous
/// artifact (which let a review's findings SHADOW the plan it reviewed), a
/// stage receives the freshest artifact of EACH kind produced before it —
/// so Implement sees both the refined plan and the review's verdict, and
/// Code review can check the changes against the plan. Token cost stays
/// bounded: at most one section per artifact kind, each capped, and
/// superseded artifacts (older attempts, looped-over stages) never ride along.
#[derive(Clone, Debug, Default)]
pub struct StageInput {
    /// One-line map of the whole pipeline with statuses — cheap orientation
    /// so the agent knows where it stands and what comes after it.
    pub breadcrumb: String,
    /// Freshest artifact per kind, in pipeline (position) order.
    pub sections: Vec<InputSection>,
    /// True when any included artifact's real output is the worktree diff.
    pub refs_worktree: bool,
    /// The LIVE worktree diff, captured when `refs_worktree` is set — so a
    /// reviewer certifies the actual code, not the implementer's prose summary
    /// of it. Best-effort (`None` on capture failure or an empty diff; the
    /// prompt then falls back to "inspect with your tools"). Capped at render.
    pub worktree_diff: Option<String>,
    /// Compact digest of THIS stage's archived attempts (loop-backs, rejects,
    /// escalations — from `stage_iterations`). Without it, iteration N ran
    /// blind to what iterations 1..N-1 tried and why they were closed — the
    /// setup for the classic review-loop oscillation between two answers.
    pub history: Option<String>,
    /// Collision radar, phase 2 (#732): for a code-writing stage whose
    /// workspace changes the same files as another live workspace of the
    /// project, one line per peer naming it and the shared files
    /// (`collisions::concurrent_work_note`). `None` when nothing overlaps.
    pub concurrent_work: Option<String>,
    /// The stages of this run writing in the same worktree while this one
    /// works, and what to keep off for them (#1944, `parallel::prompt_note`).
    /// `None` when it writes alone. The one part of the input that a
    /// continued conversation is given too ([`Self::continued`]).
    pub side_by_side: Option<String>,
    /// A `code_review` / `security_review` stage's repository review rules
    /// (#1361): REVIEW.md from the default branch, rendered as a fenced data
    /// section (`review_rubric::ReviewRubric::prompt_section`). `None` for
    /// other roles, without the file, or when the project turned it off.
    pub review_rubric: Option<String>,
}

impl StageInput {
    /// What a stage that continues its own conversation is told: `prompt`,
    /// and who writes beside it now.
    pub fn continued(&self, prompt: &str) -> String {
        match &self.side_by_side {
            Some(note) => format!("{prompt}\n\n{note}"),
            None => prompt.to_string(),
        }
    }
}

/// A director's hot-edit riding along with a re-run: validated BEFORE any
/// stage is reset (a bad patch must leave the run untouched) and applied once
/// the target stage is back to pending, so the re-driven stage builds its
/// `StageSpec` from the edited row. All-`None` means "re-run as-is".
#[derive(Clone, Debug, Default)]
pub struct StageRerunPatch {
    pub checkpoint: Option<bool>,
    pub instructions: Option<String>,
    pub agent_model: Option<String>,
    pub max_iterations: Option<i64>,
    pub loop_mode: Option<String>,
}

/// The runtime spec a runner needs to execute one stage.
#[derive(Clone, Debug)]
pub struct StageSpec {
    pub position: i64,
    pub role: String,
    pub agent_model: String,
    /// Per-stage reasoning effort, resolved from the stage row. `None` ⇒ no
    /// thinking (today's behavior). Threaded into the agentic loop's request.
    pub effort: Option<crate::providers::Effort>,
    pub substrate: AgentSubstrate,
    pub checkpoint: bool,
    /// Optional human feedback from a prior rejection of this stage.
    pub feedback: Option<String>,
    /// Loop config (gated mode in L1): where to return to, the cap, the mode,
    /// and how many loop-backs have already happened.
    pub loop_target: Option<i64>,
    pub loop_max: i64,
    pub loop_mode: Option<LoopMode>,
    pub loop_iterations: i64,
    /// Per-stage tool-turn budget: the agentic loop's iteration cap (API) and
    /// `--max-turns` (CLI). Validated 1..=100 at save time; default 25.
    pub max_iterations: i64,
    /// Tool allowlist over the workspace tools. `None` ⇒ the full set; `Some`
    /// restricts the agent (e.g. a review stage to read-only). API substrate
    /// only — the CLI substrate owns its own tools.
    pub tools: Option<Vec<String>>,
    /// Free-form instructions appended to the archetype's system prompt — the
    /// pipeline author's per-stage shaping.
    pub instructions: Option<String>,
    /// CLI session to `--resume` on this run (set only by a Resume action).
    pub resume_session: Option<String>,
    /// The director chose to drop the session's deferred call whose tool is
    /// gone (set only by a Drop-the-call action): the `--resume` runs with
    /// `cli_runner::DROP_DEFERRED_TOOL_ENV` and `cli_runner::DROP_DEFERRED_PROMPT`.
    pub drop_deferred_call: bool,
    /// The director chose to continue a session that began on another Claude
    /// account or API key (set only by Continue on this account): the
    /// `--resume` runs with `cli_runner::ALLOW_ACCOUNT_SWITCH_FLAG`.
    pub allow_account_switch: bool,
    /// What the session being resumed had already reported spending (its last
    /// archived attempt's cost; `0.0` for a fresh run). A resumed Claude run
    /// reports the conversation's whole total, so its `--max-budget-usd` cap
    /// adds this on top of the remaining headroom.
    pub resume_prior_cost_usd: f64,
    /// For a resumed Claude session: the context its last reply read (the
    /// stage's context reading when the Resume or answer set `resume_pending`;
    /// `None` when none was recorded, and on a fresh run). A resume whose
    /// first reply reads far less came back on an empty conversation
    /// (`cli_runner::ResumeWatch`).
    pub resume_context_tokens: Option<u64>,
    /// For a resumed Codex session: the token totals the session had reported
    /// at the end of its last run. `codex exec resume` reports the THREAD's
    /// running total on `turn.completed` (the earlier runs' tokens included),
    /// so the runner subtracts this to count only the resumed run's own
    /// tokens. `None` on a fresh run and on Claude.
    pub resume_baseline: Option<SessionUsage>,
    /// Serialized [`BlockedTranscript`](crate::orchestrator::agentic::BlockedTranscript)
    /// of an answered `ask_director` block: the API runner continues that
    /// conversation (answer as tool_result) instead of re-running the stage
    /// from scratch. Consumed once — cleared when the stage starts.
    pub blocked_transcript: Option<String>,
    /// The stage id, so the runner can clear `resume_pending` once it starts.
    pub stage_id: String,
    /// Resolved from the role's definition at spec-build time.
    pub role_prompt: String,
    pub role_environment: crate::orchestrator::types::RoleEnvironment,
    pub artifact_kind: crate::orchestrator::types::ArtifactKind,
}

/// A single tool invocation, captured for the run-event log.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallLog {
    pub name: String,
    pub input: serde_json::Value,
    pub result: String,
}

/// Token totals a CLI session has reported, as stored on the stage row
/// (`run_stages.session_usage`) and used as a resume baseline. The same split
/// as [`StageOutcome`]: `input_tokens` excludes the cache reads and writes.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SessionUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
}

impl SessionUsage {
    /// `self` minus `earlier`, field by field — `None` when any field of
    /// `self` is below `earlier`'s. A running total never shrinks, so a lower
    /// field means `self` is not a continuation of `earlier` (another thread,
    /// a reset or a changed report): subtracting would clamp to ~0 and
    /// undercount, so the caller counts the raw usage instead.
    pub fn since(&self, earlier: &SessionUsage) -> Option<SessionUsage> {
        Some(SessionUsage {
            input_tokens: self.input_tokens.checked_sub(earlier.input_tokens)?,
            output_tokens: self.output_tokens.checked_sub(earlier.output_tokens)?,
            cache_read_tokens: self.cache_read_tokens.checked_sub(earlier.cache_read_tokens)?,
            cache_creation_tokens: self.cache_creation_tokens.checked_sub(earlier.cache_creation_tokens)?,
        })
    }
}

/// CLI-only facts about a stage attempt that the drive persists.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CliOutcomeMeta {
    /// Part of this stage's spend is unknown (a Codex turn ended without its
    /// `turn.completed`), even when the outcome itself is `Done` — e.g. a
    /// failed `codex exec resume` followed by a fresh run that finished. The
    /// drive flags the row `usage_unreported` (as it does for an error that
    /// carries `cli_runner::USAGE_UNREPORTED`).
    pub usage_unreported: bool,
    /// Every cause of `usage_unreported` is already in the journal (a
    /// `cli_runner::usage_drift_notice`), so the drive flags the row without
    /// adding the generic `cli_runner::USAGE_UNREPORTED` line.
    pub usage_unreported_journaled: bool,
    /// The session's reported running total at the end of this attempt
    /// (Codex), kept as the next resume's baseline. `None` when the last turn
    /// never completed, so the total is unknown and the session isn't resumed.
    pub session_usage: Option<SessionUsage>,
    /// A Claude plan window stopped this attempt (`cli_runner::apply_plan_limit`):
    /// the drive parks the run until the window resets.
    pub plan_limit: Option<crate::orchestrator::cli_runner::PlanLimit>,
    /// The model a Claude stage ran on when its `system/init` named another
    /// than the one it asked for (`cli_runner::substituted_model`); `None`
    /// when they match or the init didn't say. The drive records it on the
    /// stage, so its spend is attributed and priced to what ran.
    pub ran_model: Option<String>,
    /// The tool calls Claude Code refused in this attempt, from its result
    /// event's `permission_denials` (`cli_runner::refused_calls`), repeats
    /// collapsed. The runner journals each; the drive records the total so
    /// the stage reads "N tool calls refused".
    pub refused_calls: Vec<crate::orchestrator::cli_runner::RefusedCall>,
    /// The turns this attempt used, as its substrate reports them: an API
    /// stage's rounds (its own provider responses), a Claude stage's
    /// `num_turns`. `None` when nothing reported a count (Codex, a Claude run
    /// with no `result` event), never `Some(0)` in its place. The drive
    /// records it on the stage (`run_stages.turns`); evals read it later.
    pub turns: Option<u32>,
    /// An API stage's inference geography, for its ledger row
    /// (`runner::api_stage_booking`): the geo every request reported, so the
    /// re-pricer applies its multiplier once a model with no price gets one,
    /// or a geo it can't price, so a row whose cost can't be known stays
    /// unpriced. `None` for CLI stages and when no geo was reported.
    pub inference_geo: Option<String>,
    /// A Codex stage's service tier from the user's Codex config when it
    /// isn't the standard one (`fast`, or `token_engine::SERVICE_TIER_UNREADABLE`
    /// when the config can't be read; `cli_runner::apply_service_tier`). The
    /// drive records it on the stage and its DIRECT row, which stays unpriced
    /// while the tier has no price. `None` for the standard tier and every
    /// other stage.
    pub service_tier: Option<String>,
    /// An API stage's requests with no price that its own figures leave out
    /// (`runner::api_stage_booking`): the drive records each as its own $0
    /// unpriced DIRECT row carrying its geo (`Db::record_direct_unpriced`),
    /// so a later price re-prices it at that geo, or an unknown geo keeps it
    /// unpriced.
    pub unpriced_rows: Vec<crate::token_engine::UnpricedRequests>,
    /// An API stage's `ask_stage` answers with no price, per peer model and
    /// geo, that its own figures leave out: the drive records each as its own
    /// $0 unpriced DIRECT row on the PEER's model with its geo
    /// (`Db::record_direct_peer_unpriced`), so a later price re-prices it at
    /// that model's rate, never the stage model's.
    pub peer_unpriced_rows: Vec<PeerUnpriced>,
    /// Claude Code warned it couldn't save this attempt's transcript, so its
    /// session was dropped (`cli_runner::drop_unsaved_transcript`): the drive
    /// journals `cli_runner::TRANSCRIPT_NOT_SAVED_LINE`.
    pub transcript_not_saved: bool,
    /// The stage failed, but its artifact is an answer it gave before the
    /// director stopped it or a later turn broke (`cli_runner::keeping_answer`):
    /// the drive keeps it on the row, for Review and Approve.
    pub keeps_answer: bool,
}

/// `ask_stage` answers from one PEER model at one inference geo that came
/// back with no price (the peer's model has none, or the geo can't be
/// priced). Their tokens are counted; their cost is in no figure.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PeerUnpriced {
    pub model: String,
    pub unpriced: crate::token_engine::UnpricedRequests,
}

impl PeerUnpriced {
    /// Add one answer to `list`, merged into the entry for `model` at `geo`.
    /// One that reported no tokens still counts as a request, as it does in
    /// `AgenticResult::peer_unpriced`, so the journal names the peer's model
    /// for it, never the stage's; the ledger writes no row without tokens.
    pub fn add(list: &mut Vec<PeerUnpriced>, model: &str, geo: Option<&str>, input_tokens: u64, output_tokens: u64) {
        let i = match list.iter().position(|p| p.model == model && p.unpriced.inference_geo.as_deref() == geo) {
            Some(i) => i,
            None => {
                list.push(PeerUnpriced { model: model.to_string(), ..Default::default() });
                list.len() - 1
            }
        };
        list[i].unpriced.add(input_tokens, output_tokens, 0, 0, geo);
    }
}

/// What a stage's `ask_stage` consultations spent on one PEER model at one
/// inference geo (API substrate). Already part of the stage's totals; the
/// ledger books it on its own row at the peer's model and geo, so a later
/// re-price uses that model's rate, not the stage model's. The answers are
/// uncached, so there is no cache split.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PeerSpend {
    pub model: String,
    pub inference_geo: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: f64,
}

impl PeerSpend {
    /// Add one consultation to `list`, merged into the entry for `model` at
    /// `geo`. One that burned nothing adds nothing.
    pub fn add(
        list: &mut Vec<PeerSpend>,
        model: &str,
        geo: Option<&str>,
        input_tokens: u64,
        output_tokens: u64,
        cost_usd: f64,
    ) {
        if input_tokens == 0 && output_tokens == 0 && cost_usd == 0.0 {
            return;
        }
        match list.iter_mut().find(|p| p.model == model && p.inference_geo.as_deref() == geo) {
            Some(p) => {
                p.input_tokens += input_tokens;
                p.output_tokens += output_tokens;
                p.cost_usd += cost_usd;
            }
            None => list.push(PeerSpend {
                model: model.to_string(),
                inference_geo: geo.map(str::to_string),
                input_tokens,
                output_tokens,
                cost_usd,
            }),
        }
    }
}

/// What a runner returns for one stage.
#[derive(Clone, Debug)]
pub struct StageOutcome {
    pub artifact: StageArtifact,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Prompt-cache tokens the stage's calls read back / wrote. Carried so the
    /// spend ledger can tell a cached DIRECT stage from an uncached one — the
    /// row's `cost_usd` already prices them.
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cost_usd: f64,
    /// `Done` or `Failed` in the common case; `AwaitingCheckpoint` when the
    /// stage blocked on `ask_director` (see the `blocked` field below).
    pub status: StageStatus,
    pub tool_calls: Vec<ToolCallLog>,
    /// Present when `status == Failed`.
    pub error: Option<String>,
    /// Parsed `VERDICT:` sentinel from a review stage's output (auto mode only).
    pub verdict: Option<ReviewVerdict>,
    /// The CLI session ID from the `type:"result"` event, when the CLI substrate
    /// was used. `None` for API-substrate stages.
    pub session_id: Option<String>,
    /// Set when the stage called the `ask_director` escape valve: it stopped to
    /// ask the director a blocking question. Neither `Done` nor `Failed` — the
    /// drive parks it as an `awaiting_checkpoint` decision (see `run_stage_once`).
    pub blocked: Option<BlockedAsk>,
    /// Serialized conversation transcript accompanying `blocked` (API substrate
    /// only): persisted on the stage row so the answered re-run continues the
    /// same conversation instead of starting over.
    pub blocked_transcript: Option<String>,
    /// CLI-only bookkeeping (Codex resume baseline, unknown spend).
    pub cli: CliOutcomeMeta,
    /// The part of the totals above that `ask_stage` consultations spent,
    /// per peer model (API substrate; empty otherwise).
    pub peer_spend: Vec<PeerSpend>,
}

/// What the user chose at a checkpoint.
#[derive(Clone, Debug)]
pub enum CheckpointAction {
    Approve,
    Reject {
        feedback: Option<String>,
        model_override: Option<String>,
        max_turns_override: Option<i64>,
    },
    /// Route work back to the review stage's `loop_target` (re-run the target +
    /// intervening stages with the reviewer's findings), bounded by the cap.
    SendBack {
        feedback: Option<String>,
    },
    /// Recover a halted stage. For a CLI stage with a session id, the re-run
    /// `--resume`s that session; otherwise it is a fresh re-run (worktree
    /// preserved). `max_turns_override` raises the tool-turn budget.
    Resume {
        max_turns_override: Option<i64>,
    },
    /// Resume a stage whose resumed session was waiting on a deferred call
    /// whose tool is gone (`cli_runner::is_deferred_tool_unavailable`),
    /// dropping that call: Claude gets an error as its result and carries on.
    /// Refused on any other stage.
    DropDeferredCall {
        max_turns_override: Option<i64>,
    },
    /// Continue a stage whose resume Claude Code refused because the session
    /// began on another account or API key (`cli_runner::is_account_switch_refused`):
    /// that one `--resume` runs with `--allow-account-switch`, with the
    /// feedback the refused resume carried. Refused on any other stage.
    ContinueOnThisAccount {
        max_turns_override: Option<i64>,
    },
    /// Re-run such a stage without its session, which it forgets (worktree
    /// kept, every note the stage was given in the prompt). Refused on any
    /// other stage.
    StartFresh {
        max_turns_override: Option<i64>,
    },
    /// Revert the worktree to the failed stage's baseline (drop only this
    /// stage's changes). The stage stays failed; the checkpoint stays open.
    Discard,
    /// Artifact was edited out-of-band; continue.
    Edit,
    /// Answer a stage that parked itself via the `ask_director` escape valve:
    /// the director's decisions (one per question, in order) become the stage's
    /// re-run feedback and the stage resets to pending. Reuses the reject-resume
    /// path — a blocked stage is just another `awaiting_checkpoint` pause.
    /// `source` names the surface the answer came from (`"mission_control"`)
    /// for the journal; `None` = the Direct answer form.
    AnswerBlocker {
        answers: Vec<String>,
        source: Option<String>,
    },
    Abort,
}
