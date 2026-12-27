//! The `AgentRunner` abstraction and its API-substrate implementation.

use crate::chat_engine::resolve_provider;
use crate::error::AppResult;
use crate::orchestrator::agentic::{run_agentic_loop_billed, LoopFailure};
use crate::orchestrator::events::EventSink;
use crate::orchestrator::types::{
    ArtifactKind, StageArtifact, StageInput, StageOutcome, StageSpec, StageStatus,
};
use std::path::PathBuf;
use std::sync::Arc;

/// Re-export compose_system_prompt from roles so callers can use it without
/// importing the roles module directly.
pub use crate::orchestrator::roles::compose_system_prompt;

/// Everything a runner needs to execute one stage, beyond the `StageSpec`.
pub struct StageContext {
    pub workspace_path: PathBuf,
    /// The original run task (seed for stage 1, context for later stages).
    pub task: String,
    pub client: reqwest::Client,
    /// Sink for live progress events (e.g. the CLI substrate streams its output).
    pub events: Arc<dyn EventSink>,
    pub run_id: String,
    pub stage_id: String,
    /// Director stop signal: set by `stop_current_stage`/`abort_run` while the
    /// stage is in flight. Substrates must check it and halt promptly.
    pub cancel: Arc<std::sync::atomic::AtomicBool>,
    /// The mission's execution isolation (`none` | `sandbox` | …). Re-derived per
    /// stage from the DB, so the detached worker sees it too. Only the CLI
    /// substrate acts on it (it wraps the spawn in a sandbox); `ApiRunner`
    /// ignores it (it never spawns a subprocess).
    pub exec_isolation: String,
    /// The mission's own `exec_isolation` choice. Differs from `exec_isolation`
    /// for a `readonly` (review/probe) mission, whose sandbox is forced on;
    /// the Claude read guard follows this choice, not the forced tier.
    pub exec_choice: String,
    /// Directories a sandbox may write to (the workspace worktree at minimum).
    pub allowed_write_roots: Vec<String>,
    /// Skills the run's brief named (`/slug`), resolved against this worktree
    /// when the stage starts. Both substrates append their instructions to the
    /// stage's system prompt.
    pub skills: Vec<crate::skills::Skill>,
    /// Remaining run-budget headroom (USD) when this stage started, when the
    /// run has a budget. The API substrate stops opening new tool turns once
    /// the stage's own spend crosses it (see `run_agentic_loop`); a Claude CLI
    /// stage passes it as `--max-budget-usd` (see `cli_budget_cap`); Codex
    /// relies on the between-stage gate.
    pub spend_limit: Option<f64>,
    /// Completed upstream stages this stage may consult via the `ask_stage`
    /// tool (API substrate): archived artifact + journal digest + the model
    /// that produced them.
    pub peers: Vec<crate::orchestrator::agentic::PeerStage>,
    /// Settings › Privacy › "Quiet Claude Code in crews and Routines" (#703),
    /// read from `settings.json` when the stage starts — so the detached
    /// worker sees it too. A Claude CLI stage then gets
    /// `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (see
    /// `CliDialect::stage_quiet_env`); Codex and `ApiRunner` ignore it.
    pub quiet_claude_code: bool,
    /// The project's "Don't run skill shell commands in crews" (#1188), read
    /// from the DB when the stage starts (Direct and Routines alike). A Claude
    /// CLI stage then gets `disableSkillShellExecution` in its `--settings`
    /// (see `cli_runner::disable_skill_shell`); Codex and `ApiRunner` ignore it.
    pub skill_shell_off: bool,
    /// What the user's own Claude Code settings had off when the run began
    /// (#1822, `Db::run_pinned_off`): a Claude CLI stage keeps it off in its
    /// own `--settings` (`cli_runner::pin_off`). Codex and `ApiRunner` load
    /// neither.
    pub pinned_off: crate::repo_hooks::UserOff,
    /// The MCP servers an API stage was given (#1134), when the app drives
    /// it. `None`: no server chosen, a CLI stage, or a run where MCP isn't
    /// available yet (the detached worker, a Routine; the drive says so).
    pub mcp: Option<StageMcp>,
    /// The workspace's mission ships nothing (#1238), derived from the DB
    /// when the stage starts: a CLI stage's process then starts behind the
    /// process barrier (`cli_runner::apply_stage_env`, `ship_barrier`).
    pub ships_nothing: bool,
    /// A First build's stage (#1318): its workspace tools, bound to the
    /// boundary proof of this drive segment. An API stage runs every
    /// workspace tool call through them (`first_build::FirstBuildGate`).
    pub first_build: Option<Arc<crate::orchestrator::first_build::StageTools>>,
    /// The run's workspace's port block (#1303), read (or allocated) from the
    /// DB when the stage starts; the block is stored, so a resumed stage gets
    /// the same one. A CLI stage's process and an API stage's `run_command`
    /// get `OCTOPUSH_PORT`, `OCTOPUSH_PORT_COUNT` and `CONDUCTOR_PORT`, and
    /// the stage's prompt names the range. `None` runs without them.
    pub ports: Option<crate::workspace_ports::PortBlock>,
}

/// An API stage's MCP servers, resolved in the app process: the registry
/// Talk uses (its connections, `mcp__server__tool` names, Keychain secrets
/// read at spawn, redacted start errors) over only the servers the stage chose.
pub struct StageMcp {
    pub registry: Arc<crate::mcp::McpRegistry>,
    pub servers: Vec<String>,
    /// The chosen servers' Settings configs, pinned when the run was created
    /// (`Db::pin_run_mcp_servers`). Every start and call uses these, never a
    /// file read later, so nothing a stage writes changes what runs.
    pub pinned: Arc<std::collections::HashMap<String, crate::mcp::McpServerConfig>>,
    /// A read-only role or mission: only tools the server marks
    /// `readOnlyHint: true` are offered.
    pub read_only: bool,
}

/// What a stage is offered of its servers' tools: all of them, or on a
/// read-only stage only those annotated `readOnlyHint: true` (a tool with no
/// annotation counts as writing). Returns the kept tools and how many were
/// left out. Pure.
pub fn stage_mcp_offer(tools: Vec<crate::mcp::McpToolInfo>, read_only: bool) -> (Vec<crate::mcp::McpToolInfo>, usize) {
    let total = tools.len();
    let kept: Vec<_> = tools.into_iter().filter(|t| !read_only || t.read_only).collect();
    let left_out = total - kept.len();
    (kept, left_out)
}

/// The stage notice for a chosen server that gave the stage no tools.
pub fn mcp_unavailable_notice(server: &str, reason: &str) -> String {
    format!("MCP server {server} isn't available to this stage: {reason}")
}

/// Start the stage's chosen servers from their pinned configs (bounded, off
/// the runtime) and build the tools it is offered. A server that fails to
/// start, or wasn't pinned, is a notice in the stage's journal and the stage
/// runs on without it.
pub async fn stage_mcp_tools(
    mcp: &StageMcp,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
) -> Option<crate::chat_agents::McpSubagentTools> {
    let (reg, pinned, servers) = (Arc::clone(&mcp.registry), Arc::clone(&mcp.pinned), mcp.servers.clone());
    let found = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        tokio::task::spawn_blocking(move || reg.list_tools_of(&pinned, &servers)),
    )
    .await;
    let (tools, missing) = match found {
        Ok(Ok(found)) => found,
        Ok(Err(_)) => {
            emitter.notice("Starting the MCP servers stopped with an internal error, so this stage runs without them");
            return None;
        }
        Err(_) => {
            emitter.notice("MCP servers didn't start within 20s, so this stage runs without them");
            return None;
        }
    };
    for (server, reason) in &missing {
        emitter.notice(&mcp_unavailable_notice(server, reason));
    }
    let (kept, left_out) = stage_mcp_offer(tools, mcp.read_only);
    if left_out > 0 {
        emitter.notice(&format!(
            "{left_out} MCP {} left out: a read-only stage gets only tools their server marks read-only",
            if left_out == 1 { "tool" } else { "tools" }
        ));
    }
    if kept.is_empty() {
        return None;
    }
    Some(crate::chat_agents::McpSubagentTools {
        registry: Arc::clone(&mcp.registry),
        configs: crate::mcp::CallConfigs::Pinned(Arc::clone(&mcp.pinned)),
        tools: kept.iter().map(crate::chat_agents::mcp_llm_tool).collect(),
        turnstiles: crate::chat_agents::mcp_turnstiles(&kept),
        stop: None,
    })
}

/// Whether a stage's error is [`unfinished_stage_error`]'s for iteration
/// exhaustion (not a director stop). Pure.
pub fn is_turn_cap_error(error: &str) -> bool {
    error.starts_with("agentic loop hit ") && error.contains(" iterations without finishing")
}

/// The error message for a stage whose agentic work ended without a final
/// answer: a director stop, or iteration exhaustion.
pub fn unfinished_stage_error(cancelled: bool, max_iterations: usize) -> String {
    if cancelled {
        "stopped by the director — review the work journal, then accept, re-run, or abort".to_string()
    } else {
        format!(
            "agentic loop hit {max_iterations} iterations without finishing — review the work journal, then re-run or abort"
        )
    }
}

/// Uniform execution contract — both API and (future) CLI substrates implement it.
#[async_trait::async_trait]
pub trait AgentRunner: Send + Sync {
    async fn run(
        &self,
        stage: &StageSpec,
        input: &StageInput,
        ctx: &StageContext,
    ) -> AppResult<StageOutcome>;
}


/// Cap (chars) on a single full-detail dossier section fed to a stage.
/// Generous enough for a full plan or review (~4k tokens), tight enough that
/// a runaway artifact can't blow up every later stage's prompt. Truncation
/// keeps head + tail — intent and conclusions survive; boilerplate middles
/// are what get dropped.
pub(crate) const SECTION_CAP_CHARS: usize = 16_000;

/// Cap for an older same-kind section (kept for context, not the primary
/// input — see `InputSection::full_detail`).
pub(crate) const COMPACT_SECTION_CAP_CHARS: usize = 4_000;

/// Middle-truncate `s` to `cap` chars on char boundaries.
pub(crate) fn cap_to(s: &str, cap: usize) -> String {
    if s.len() <= cap {
        return s.to_string();
    }
    let head_budget = cap * 3 / 4;
    let tail_budget = cap - head_budget;
    let mut head_end = head_budget.min(s.len());
    while !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len() - tail_budget;
    while !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!(
        "{}\n… [section truncated for length — the beginning and end are preserved] …\n{}",
        &s[..head_end],
        &s[tail_start..],
    )
}

/// Middle-truncate `s` to [`SECTION_CAP_CHARS`] on char boundaries.
pub(crate) fn cap_section(s: &str) -> String {
    cap_to(s, SECTION_CAP_CHARS)
}

/// Human-readable role for prompt attribution ("plan_review" → "plan review").
fn role_words(role: &str) -> String {
    role.replace('_', " ")
}

/// Repo agent-convention files surfaced to API-substrate stages, in priority
/// order. The Claude CLI reads these itself; an API-substrate agent (any
/// OpenAI-compat model) never saw them — so it wrote code ignoring the
/// project's own rules and the next reviewer bounced it for that. Mirrored
/// files (CLAUDE.md and AGENTS.md are often identical) dedupe by content.
const CONVENTION_FILES: &[&str] = &["CLAUDE.md", "AGENTS.md", "CONVENTIONS.md"];

/// The project-conventions section appended to an API-substrate stage's system
/// prompt: each convention file found at the workspace root, capped, deduped.
/// Empty string when none exist. Read the way Talk reads them
/// (`request_context::read_memory_file`): a file that resolves outside the
/// workspace (a symlink out of it) or is over 4 MiB is skipped.
pub(crate) fn repo_conventions_section(workspace_path: &std::path::Path) -> String {
    let mut out = String::new();
    let mut seen: Vec<String> = Vec::new();
    let Ok(root) = std::fs::canonicalize(workspace_path) else {
        return out;
    };
    for name in CONVENTION_FILES {
        let Ok(Some((_, raw))) = crate::request_context::read_memory_file(&workspace_path.join(name), Some(&root)) else {
            continue;
        };
        let content = String::from_utf8_lossy(&raw);
        let trimmed = content.trim();
        if trimmed.is_empty() || seen.iter().any(|s| s == trimmed) {
            continue;
        }
        seen.push(trimmed.to_string());
        out.push_str(&format!(
            "\n\nProject conventions from {name} — follow these while working in this repository:\n{}",
            cap_section(trimmed),
        ));
    }
    out
}

/// The dossier label for a section of the given kind.
fn section_label(kind: &ArtifactKind) -> &'static str {
    match kind {
        ArtifactKind::Plan => "The plan to follow",
        ArtifactKind::Review => "Review findings",
        ArtifactKind::Tests => "Tests from an earlier stage",
        ArtifactKind::Diff => "Summary of code changes so far",
        ArtifactKind::Note => "Context",
    }
}

/// Build the user message that seeds a stage: the task, a one-line pipeline
/// map, then the freshest artifact of each kind from earlier stages — each
/// attributed to its producing stage and capped — and finally any reviewer
/// feedback for a re-run. This is the stage's full working context; nothing
/// the pipeline has refined gets shadowed by whatever ran last.
pub fn user_input_for(
    role: &str,
    task: &str,
    input: &StageInput,
    feedback: Option<&str>,
) -> String {
    let mut s = format!("Task: {task}\n\n");
    if !input.breadcrumb.trim().is_empty() {
        s.push_str(&format!("Pipeline: {}\n\n", input.breadcrumb));
    }
    for sec in &input.sections {
        if sec.text.trim().is_empty() {
            continue;
        }
        if sec.full_detail {
            s.push_str(&format!(
                "{} (from the {} stage):\n{}\n\n",
                section_label(&sec.kind),
                role_words(&sec.role),
                cap_section(&sec.text),
            ));
        } else {
            // An earlier same-kind section: kept (compact) instead of being
            // silently evicted — the freshest section of this kind above/below
            // is the primary input.
            s.push_str(&format!(
                "{} (from the {} stage, step {} — earlier context; a fresher section of this kind follows the pipeline order):\n{}\n\n",
                section_label(&sec.kind),
                role_words(&sec.role),
                sec.position + 1,
                cap_to(&sec.text, COMPACT_SECTION_CAP_CHARS),
            ));
        }
    }
    // A reviewer/tester must judge the ACTUAL code: include the live worktree
    // diff when it was captured; otherwise fall back to the tools hint. This
    // is the single owner of the emptiness decision (the producer only maps
    // capture failures to None). BEGIN/END markers instead of a ``` fence —
    // a diff of a markdown file legitimately contains fence lines, which
    // would terminate a fenced block early and spill the rest into the prompt.
    if let Some(diff) = input.worktree_diff.as_deref().filter(|d| !d.trim().is_empty()) {
        let truncated = diff.len() > SECTION_CAP_CHARS;
        s.push_str(
            "The actual code changes in the workspace (git diff, staged + unstaged), between the markers:\n===== BEGIN GIT DIFF =====\n",
        );
        s.push_str(&cap_section(diff));
        s.push_str("\n===== END GIT DIFF =====\n");
        if truncated {
            s.push_str(
                "Note: the diff was too large to include in full (middle omitted) — run `git diff --stat` for the complete file list before judging coverage.\n",
            );
        }
        s.push_str(
            "The workspace is shared by the whole run, so the diff may include work from other stages or branches; weigh what is relevant to your task. Read any changed file with your tools when you need more context than the diff shows.\n\n",
        );
    } else if input.refs_worktree {
        s.push_str("The current code changes are present in the workspace; inspect them with your tools.\n\n");
    }
    // Collision radar (#732): other live workspaces changing the same files.
    if let Some(note) = input.concurrent_work.as_deref().filter(|n| !n.trim().is_empty()) {
        s.push_str(note);
        s.push_str("\n\n");
    }
    // The stages of this run writing in the same worktree now (#1944).
    if let Some(note) = &input.side_by_side {
        s.push_str(note);
        s.push_str("\n\n");
    }
    // The repository's review rules (#1361), fenced as data.
    if let Some(rubric) = input.review_rubric.as_deref().filter(|r| !r.trim().is_empty()) {
        s.push_str(rubric);
        s.push_str("\n\n");
    }
    // Attempt history BEFORE the current feedback: the history is context,
    // the feedback below is the binding directive for THIS attempt.
    if let Some(h) = input.history.as_deref().filter(|h| !h.trim().is_empty()) {
        s.push_str(&format!(
            "This stage has run before in this run. History of its previous attempts:\n{h}\n"
        ));
        s.push_str(
            "Do not repeat an approach that was already rejected, and do not undo a fix that earlier feedback demanded — that causes the loop to oscillate.\n\n",
        );
    }
    if let Some(fb) = feedback {
        s.push_str(&format!("Reviewer feedback to address this time:\n{fb}\n\n"));
        s.push_str(
            "Your previous attempt's changes may still be present in the workspace — revise them rather than starting over.\n\n",
        );
    }
    let _ = role; // role currently only affects system prompt; reserved for future shaping
    s
}


/// The journal notices an API review stage writes for its verdict. The
/// provenance export reads them back (`attestation::stage_verdict`).
pub const VERDICT_PASSED_NOTICE: &str = "Verdict: passed";
pub const VERDICT_CHANGES_NOTICE: &str = "Verdict: changes requested";

/// Parse the LAST `VERDICT: PASS|CHANGES_REQUESTED` line from a review stage's
/// output (case/space tolerant). `None` when absent or malformed, or when that
/// line is Octopush's own `VERDICT: NONE` — the caller then falls back to a
/// gated checkpoint rather than looping blindly.
pub fn parse_verdict(text: &str) -> Option<crate::orchestrator::types::ReviewVerdict> {
    use crate::orchestrator::types::ReviewVerdict;
    let mut found = None;
    for line in text.lines() {
        let upper = line.trim().to_ascii_uppercase();
        // Tolerate "VERDICT:" and "VERDICT :" (optional space before the colon).
        let Some(after_kw) = upper.strip_prefix("VERDICT") else { continue };
        let Some(rest) = after_kw.trim_start().strip_prefix(':') else { continue };
        let rest = rest.trim();
        // Match the leading token; trailing prose (e.g. "PASS (lgtm)") is tolerated.
        // Check CHANGES_REQUESTED first (distinct token).
        if rest.starts_with("CHANGES_REQUESTED") {
            found = Some(ReviewVerdict::ChangesRequested);
        } else if rest.starts_with("PASS") {
            found = Some(ReviewVerdict::Pass);
        } else if rest.starts_with("NONE") {
            // Octopush withdrew the one above (`cli_runner::PASS_WITHDRAWN`).
            found = None;
        }
    }
    found
}

/// The messages of an API stage that continues its saved conversation `t`,
/// with the `feedback` it got since and who writes beside it now.
pub(crate) fn continued_messages(
    t: &crate::orchestrator::agentic::BlockedTranscript,
    feedback: Option<&str>,
    input: &StageInput,
) -> Vec<crate::providers::LlmMessage> {
    let feedback = feedback.filter(|f| !f.trim().is_empty());
    // Empty ask id = a CONTINUATION transcript (iteration-cap failure or
    // director stop, now Resumed): pick up exactly where the conversation
    // left off with a fresh turn budget.
    if t.ask_tool_use_id.is_empty() {
        let go_on = "The director granted a fresh turn budget. Continue EXACTLY from where you left off — do not start \
                     over or redo completed work; finish the remaining work, then give your final answer.";
        let note = feedback.map_or_else(|| go_on.to_string(), |fb| format!("{fb}\n\n{go_on}"));
        return crate::orchestrator::agentic::resume_messages_for_continuation(t, &input.continued(&note));
    }
    let answer = feedback.unwrap_or("The director approved proceeding with your recommended defaults.");
    crate::orchestrator::agentic::resume_messages_for_answered_block(t, &input.continued(answer))
}

/// An API stage's ports (#1303): the line its system prompt gets and the
/// variables its `run_command` gets, a value the user's login shell exports
/// kept, as a CLI stage keeps it (`cli_runner::stage_port_env`). A First
/// build gets neither: its commands run inside its proven boundary
/// (`first_build::StageTools`), which doesn't pass the variables on.
pub(crate) fn api_stage_ports(
    ports: Option<crate::workspace_ports::PortBlock>,
    first_build: bool,
) -> (String, Vec<(String, String)>) {
    let ports = ports.filter(|_| !first_build);
    (
        crate::workspace_ports::prompt_section(ports),
        crate::orchestrator::cli_runner::stage_port_env(ports),
    )
}

/// The API substrate: runs a stage through the in-app LLM tool-loop.
pub struct ApiRunner;

#[async_trait::async_trait]
impl AgentRunner for ApiRunner {
    async fn run(
        &self,
        stage: &StageSpec,
        input: &StageInput,
        ctx: &StageContext,
    ) -> AppResult<StageOutcome> {
        let (provider, api_base, api_key) = resolve_provider(&stage.agent_model)?;
        // API substrate: the `ask_director` escape valve is available, so the
        // carve-out is included (`can_ask_director = true`).
        // A read-only role (#847) gets the firm instruction, loses the file
        // write tools and has its git writes refused (`read_only`).
        let read_only = crate::orchestrator::read_only::role_is_read_only(&stage.artifact_kind, stage.role_environment);
        let mut system = crate::orchestrator::roles::compose_stage_system_prompt(&stage.role_prompt, stage.role_environment, read_only, stage.loop_mode.clone(), stage.instructions.as_deref(), true, stage.tools.as_deref());
        // Repo conventions (CLAUDE.md/AGENTS.md/…): the CLI substrate reads
        // them itself; the API substrate must be handed them explicitly or a
        // non-Claude implementer works blind to the project's rules.
        system.push_str(&repo_conventions_section(&ctx.workspace_path));
        // Skills the brief named reach the stage as instructions, not as a
        // literal `/slug` the agent would have to guess at — resolved here, at
        // the moment this role actually runs.
        system.push_str(&crate::skills::skill_prompt_section(&ctx.skills));
        // The workspace's ports (#1303), which its `run_command` gets.
        let (ports_section, command_env) = api_stage_ports(ctx.ports, ctx.first_build.is_some());
        system.push_str(&ports_section);
        // Its tool results come marked untrusted, as Talk's do (#1147). Last,
        // after the repo's conventions and skills, which are repo content.
        system.push_str(crate::chat_history::UNTRUSTED_OUTPUT_NOTE);
        // An answered ask_director block CONTINUES its saved conversation —
        // the exploration that led to the question is not re-run or re-paid.
        // The director's decisions (already formatted into `feedback`) arrive
        // as the ask's tool_result. A missing/corrupt transcript falls back
        // to the normal fresh-run seeding, where the same feedback text is
        // injected by `user_input_for`.
        let resumed_block = stage.blocked_transcript.as_deref().and_then(|json| {
            serde_json::from_str::<crate::orchestrator::agentic::BlockedTranscript>(json).ok()
        });
        let initial_messages = match &resumed_block {
            Some(t) => continued_messages(t, stage.feedback.as_deref(), input),
            None => crate::orchestrator::agentic::user_messages(&user_input_for(
                &stage.role,
                &ctx.task,
                input,
                stage.feedback.as_deref(),
            )),
        };

        let emitter = crate::orchestrator::live::LiveEmitter::new(
            ctx.events.as_ref(), &ctx.run_id, &ctx.stage_id);
        // What its commands' sandbox leaves out (#1900), as a CLI stage's
        // launch line names it. A First build's commands run inside its own
        // boundary, which has none of these places.
        if ctx.exec_isolation == "sandbox" && ctx.first_build.is_none() {
            if let Some(places) = crate::orchestrator::sandbox::commands_left_out() {
                emitter.notice(&format!("left out of the sandbox: {places}"));
            }
            // And the Claude Code config the workspace holds: when that is
            // all of it, nothing this stage does there could be saved.
            match crate::orchestrator::sandbox::claude_links_note(&ctx.allowed_write_roots) {
                Err(why) => return Ok(crate::orchestrator::cli_runner::failed_stage(&crate::orchestrator::sandbox::not_started(&why))),
                Ok(note) => emitter.notice(&note.unwrap_or_default()),
            }
            // Nor is it begun when macOS doesn't start its commands' sandbox.
            if let Err(why) = commands_start(ctx) {
                return Ok(crate::orchestrator::cli_runner::failed_stage(&why));
            }
        }
        if let Some(t) = &resumed_block {
            emitter.notice(if t.ask_tool_use_id.is_empty() {
                "continuing the stage's previous conversation with a fresh turn budget"
            } else {
                "continuing the stage's own conversation with the director's answers"
            });
        }
        // The per-stage tool-turn budget (validated 1..=100 at save time);
        // clamp defensively so a corrupt row can never yield a zero-turn loop.
        let max_iterations = stage.max_iterations.max(1) as usize;
        let read_only_tools = read_only.then(|| crate::orchestrator::read_only::read_only_api_tools(stage.tools.as_deref()));
        // A First build (#1318) is offered only the workspace file tools and
        // run_command, and runs them inside its proven boundary.
        let first_build_tools = ctx.first_build.as_ref().map(|_| crate::orchestrator::first_build::offered_tools(read_only, stage.tools.as_deref()));
        // The stage's chosen MCP servers (#1134), on top of the workspace set.
        // Their processes don't start for a stage already stopped (#1955).
        let stopped = ctx.cancel.load(std::sync::atomic::Ordering::Relaxed);
        let mcp_tools = match &ctx.mcp {
            Some(mcp) if ctx.first_build.is_none() && !stopped => stage_mcp_tools(mcp, &emitter).await,
            _ => None,
        };
        // A mission that ships nothing (#1275): every call meets Talk's
        // ship-nothing rules, and its commands start behind the process
        // barrier; a read-only role keeps its git gate on top.
        let ship_gate = ctx.ships_nothing.then(|| crate::orchestrator::read_only::ShipNothingGate {
            mcp_read_only: mcp_tools.as_ref().map(|t| t.tools.iter().map(|d| d.name.clone()).collect()).unwrap_or_default(),
            read_only,
        });
        let first_build_gate = ctx.first_build.as_ref().map(|tools| crate::orchestrator::first_build::FirstBuildGate {
            ship: crate::orchestrator::read_only::ShipNothingGate { mcp_read_only: Default::default(), read_only },
            tools: Arc::clone(tools),
        });
        let gate: Option<&dyn crate::orchestrator::agentic::ToolGate> = match (&first_build_gate, &ship_gate) {
            (Some(g), _) => Some(g),
            (None, Some(g)) => Some(g),
            (None, None) if read_only => Some(&crate::orchestrator::read_only::ReadOnlyGitGate),
            (None, None) => None,
        };
        let allowed_tools = match &first_build_tools {
            Some(tools) => Some(tools.as_slice()),
            None if read_only => read_only_tools.as_deref(),
            None => stage.tools.as_deref(),
        };
        let result = run_agentic_loop_billed(
            provider.as_ref(),
            &api_base,
            api_key.as_deref(),
            &ctx.client,
            &stage.agent_model,
            &system,
            initial_messages,
            &ctx.workspace_path,
            max_iterations,
            &ctx.cancel,
            &emitter,
            allowed_tools,
            stage.effort,
            if ctx.exec_isolation == "sandbox" {
                Some(ctx.allowed_write_roots.as_slice())
            } else {
                None
            },
            matches!(stage.loop_mode, Some(crate::orchestrator::types::LoopMode::Auto)),
            ctx.spend_limit,
            &ctx.peers,
            gate,
            mcp_tools.as_ref().map(|t| t as &dyn crate::orchestrator::agentic::ExternalTools),
            &command_env,
        )
        .await;

        match result {
            Ok(r) => {
                // Own spend at the stage model's rate, priced request by
                // request (each request's own long-prompt tier and inference
                // geo), plus any `ask_stage` peer consultations already
                // priced at each PEER model's rate. Requests with no price
                // flag the stage instead.
                let cost = r.cost_usd + r.peer_cost_usd;
                let (cli, usage) = api_stage_booking(&r, &stage.agent_model, &emitter);
                // Escape valve: the stage called `ask_director`. This is neither
                // a success nor a failure — it's a block. Carry the questions up
                // so the drive parks the stage as an `awaiting_checkpoint`
                // decision; the spend it burned asking is preserved for the meter.
                if let Some(ask) = r.blocked.clone() {
                    return Ok(StageOutcome {
                        cli,
                        peer_spend: r.peer_spend.clone(),
                        artifact: StageArtifact {
                            kind: ArtifactKind::Note,
                            text: String::new(),
                            payload: None,
                            refs_worktree: false,
                        },
                        input_tokens: usage.0,
                        output_tokens: usage.1,
                        cache_read_tokens: usage.2,
                        cache_creation_tokens: usage.3,
                        cost_usd: cost,
                        status: StageStatus::AwaitingCheckpoint,
                        tool_calls: r.tool_calls,
                        error: None,
                        verdict: None,
                        session_id: None,
                        blocked: Some(ask),
                        blocked_transcript: r
                            .blocked_transcript
                            .as_ref()
                            .and_then(|t| serde_json::to_string(t).ok()),
                    });
                }
                // An unfinished loop is a failure, not a thin success: the
                // stage never produced a final answer, so don't hand its
                // placeholder text to the next stage. Usage is preserved for
                // cost accounting; the live journal stays as the evidence.
                // A director stop reads differently from iteration exhaustion.
                if !r.finished {
                    let cancelled = ctx.cancel.load(std::sync::atomic::Ordering::Relaxed);
                    return Ok(StageOutcome {
                        cli,
                        peer_spend: r.peer_spend.clone(),
                        artifact: StageArtifact {
                            kind: ArtifactKind::Note,
                            text: String::new(),
                            payload: None,
                            refs_worktree: false,
                        },
                        input_tokens: usage.0,
                        output_tokens: usage.1,
                        cache_read_tokens: usage.2,
                        cache_creation_tokens: usage.3,
                        cost_usd: cost,
                        status: StageStatus::Failed,
                        tool_calls: r.tool_calls,
                        error: Some(with_sandbox_reason(ctx, unfinished_stage_error(cancelled, max_iterations))),
                        verdict: None,
                        session_id: None,
                        blocked: None,
                        // The spent turns' conversation, so a Resume CONTINUES
                        // here with a fresh budget instead of starting over.
                        blocked_transcript: r
                            .blocked_transcript
                            .as_ref()
                            .and_then(|t| serde_json::to_string(t).ok()),
                    });
                }
                let kind = stage.artifact_kind.clone();
                let refs_worktree = matches!(kind, ArtifactKind::Diff | ArtifactKind::Tests);
                // Structured verdict first (submit_verdict tool call); the
                // text sentinel remains as a fallback for models that wrote
                // the line instead of calling the tool.
                let verdict = r.verdict.clone().or_else(|| parse_verdict(&r.text));
                if let Some(v) = &verdict {
                    emitter.notice(match v {
                        crate::orchestrator::types::ReviewVerdict::Pass => VERDICT_PASSED_NOTICE,
                        crate::orchestrator::types::ReviewVerdict::ChangesRequested => VERDICT_CHANGES_NOTICE,
                    });
                }
                // A forced close at the iteration cap is a REAL but possibly
                // incomplete handoff — annotate it so the next stage (and any
                // reviewer) judges it with the right expectations.
                let text = if r.closed_at_cap {
                    format!(
                        "(this stage hit its tool-turn cap and was closed early — the summary below may be incomplete; verify before relying on it)\n\n{}",
                        r.text
                    )
                } else {
                    r.text.clone()
                };
                Ok(StageOutcome {
                    cli,
                    peer_spend: r.peer_spend.clone(),
                    artifact: StageArtifact {
                        kind,
                        text,
                        payload: None,
                        refs_worktree,
                    },
                    input_tokens: usage.0,
                    output_tokens: usage.1,
                    cache_read_tokens: usage.2,
                    cache_creation_tokens: usage.3,
                    cost_usd: cost,
                    status: StageStatus::Done,
                    tool_calls: r.tool_calls,
                    error: None,
                    verdict,
                    session_id: None,
                    blocked: None,
                    blocked_transcript: None,
                })
            }
            // A loop that errored after real rounds was billed for them: the
            // stage keeps their usage and cost for the meter, and their
            // conversation so a Resume continues instead of re-paying.
            Err(f) => {
                let LoopFailure { error, partial: r } = *f;
                let error = with_sandbox_reason(ctx, error.to_string());
                let (cli, usage) = api_stage_booking(&r, &stage.agent_model, &emitter);
                Ok(StageOutcome {
                    cli,
                    peer_spend: r.peer_spend.clone(),
                    artifact: StageArtifact {
                        kind: ArtifactKind::Note,
                        text: String::new(),
                        payload: None,
                        refs_worktree: false,
                    },
                    input_tokens: usage.0,
                    output_tokens: usage.1,
                    cache_read_tokens: usage.2,
                    cache_creation_tokens: usage.3,
                    cost_usd: r.cost_usd + r.peer_cost_usd,
                    status: StageStatus::Failed,
                    tool_calls: r.tool_calls,
                    error: Some(error),
                    verdict: None,
                    session_id: None,
                    blocked: None,
                    blocked_transcript: r
                        .blocked_transcript
                        .as_ref()
                        .and_then(|t| serde_json::to_string(t).ok()),
                })
            }
        }
    }
}

/// Whether macOS starts the sandbox of this API stage's commands; `Err` is what
/// to say ([`check_commands_start`](crate::orchestrator::sandbox::check_commands_start)).
/// `Ok` for a stage whose commands don't run in the mission's sandbox.
fn commands_start(ctx: &StageContext) -> Result<(), String> {
    match ctx.exec_isolation == "sandbox" && ctx.first_build.is_none() {
        true => crate::orchestrator::sandbox::check_commands_start(&ctx.allowed_write_roots, &ctx.workspace_path.to_string_lossy()),
        false => Ok(()),
    }
}

/// `error`, why an API stage failed, after the reason its commands' sandbox
/// doesn't start, when it stopped starting as the stage worked: a stronger
/// model would get the same one, so it isn't escalated
/// ([`is_not_started`](crate::orchestrator::sandbox::is_not_started)). One that
/// was stopped says only that.
fn with_sandbox_reason(ctx: &StageContext, error: String) -> String {
    if ctx.cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return error;
    }
    let Err(why) = commands_start(ctx) else { return error };
    // Earlier commands did run, so not in the words of one that never began.
    let why = why.strip_prefix(crate::orchestrator::sandbox::NOT_STARTED).unwrap_or(&why).trim_start_matches(": ");
    format!("{} as the stage worked, so its commands no longer ran: {why}\n{error}", crate::orchestrator::sandbox::SETUP_FAILED)
}

/// The journal line of an API stage on `model` whose requests include `n`
/// with no price. `geo` is the first one that can't be priced
/// ([`GEO_MIXED`](crate::token_engine::GEO_MIXED) when they reported
/// different ones on a model with no price); with none, the model has no
/// price.
pub(crate) fn unpriced_requests_notice(n: u32, model: &str, geo: Option<&str>) -> String {
    let what = if n == 1 { "1 request".to_string() } else { format!("{n} requests") };
    match geo {
        None => format!("Part of this stage's cost is unknown: {what} ran on {model}, which has no price yet."),
        Some(g) if g == crate::token_engine::GEO_MIXED => format!(
            "Part of this stage's cost is unknown: {what} ran on {model}, which has no price yet, in more than one inference geography."
        ),
        Some(g) => format!("Part of this stage's cost is unknown: {what} ran in an inference geography Octopush can't price yet (\"{g}\")."),
    }
}

/// How an API stage on `model` is booked: the stage facts the drive
/// persists (its rounds among them), and the tokens its own figures keep.
///
/// Its requests fall in three parts: priced (with their cost); its own
/// requests unpriced only because `model` has no price yet, at one geo whose
/// multiplier is known (`"global"`, none, `"us"` on Claude), which a later
/// price re-prices; and requests no price can ever cover as booked (a geo
/// Octopush can't price, its own or a consultation's, or different geos on
/// a model with no price).
///
/// - All priced: nothing flagged; the row keeps the stage's geo.
/// - Only the re-priceable part, nothing priced: as before #1259, not
///   flagged, every token on the stage's row at $0 with its geo, so the
///   re-pricer bills it at the geo's multiplier once the model is priced.
/// - Anything else: the stage is flagged "usage not reported" as a whole,
///   with the reason in the journal, and keeps only its priced part (a priced
///   consultation's cost and tokens). Each unpriced part becomes its own $0
///   unpriced DIRECT row (`CliOutcomeMeta::unpriced_rows`): the stage's own
///   tokens with their geo, re-priced once the model has a price; each
///   unpriced consultation's on the PEER's model with its geo
///   (`CliOutcomeMeta::peer_unpriced_rows`), re-priced at that model's rate;
///   and the rest with a geo the re-pricer can't price, so none is ever
///   billed at the standard rate, at the stage model's rate, or read as free.
pub(crate) fn api_stage_booking(
    r: &crate::orchestrator::agentic::AgenticResult,
    model: &str,
    emitter: &crate::orchestrator::live::LiveEmitter<'_>,
) -> (crate::orchestrator::types::CliOutcomeMeta, (u64, u64, u64, u64)) {
    use crate::token_engine::{geo_multiplier, UnpricedRequests, GEO_MIXED};
    // The loop counts its own rounds, so an API stage always reports them.
    let mut cli = crate::orchestrator::types::CliOutcomeMeta { turns: Some(r.requests), ..Default::default() };
    let geo = if r.mixed_geo { Some(GEO_MIXED.to_string()) } else { r.inference_geo.clone() };
    if r.unpriced_requests() == 0 {
        // Priced in full. Requests at different geos already carry their own
        // multipliers; the row keeps no single geo then.
        cli.inference_geo = if r.mixed_geo { None } else { geo };
        return (cli, r.all_usage());
    }
    let model_priced = crate::token_engine::is_priced(model);
    // The stage's own unpriced requests: re-priceable when only the model
    // lacks a price and one known geo covers them all.
    let own = &r.unpriced;
    let own_repriceable = own.requests > 0 && !model_priced && geo_multiplier(model, geo.as_deref()).is_some();
    let (repriceable, mut lost) = if own_repriceable {
        (Some(UnpricedRequests { inference_geo: geo.clone(), ..own.clone() }), UnpricedRequests::default())
    } else if model_priced {
        // Unpriced on a priced model: their geo can't be priced.
        (None, own.clone())
    } else {
        (None, UnpricedRequests { inference_geo: geo.clone(), ..own.clone() })
    };
    // Consultations with no price whose peer model is known get their own
    // rows on that model; only the rest join the stage model's.
    let peer_rows = &r.peer_unpriced_by_model;
    let on_peer_rows = peer_rows.iter().fold(UnpricedRequests::default(), |a, p| a.merged(&p.unpriced));
    lost = lost.merged(&r.peer_unpriced.less(&on_peer_rows));
    let priced = r.priced_usage();
    let priced_tokens = priced.0 + priced.1 + priced.2 + priced.3;
    let priced_cost = r.cost_usd + r.peer_cost_usd;
    if lost.requests == 0 && peer_rows.is_empty() && priced_tokens == 0 && priced_cost == 0.0 {
        cli.inference_geo = geo;
        return (cli, r.all_usage());
    }
    cli.usage_unreported = true;
    cli.usage_unreported_journaled = true;
    let n = r.unpriced_requests().saturating_sub(on_peer_rows.requests);
    if n > 0 {
        let why = (lost.requests > 0).then(|| lost.inference_geo.clone().unwrap_or_else(|| GEO_MIXED.to_string()));
        emitter.notice(&unpriced_requests_notice(n, model, why.as_deref()));
    }
    for p in peer_rows {
        let peer_geo = p.unpriced.inference_geo.as_deref();
        let why = peer_geo.filter(|g| geo_multiplier(&p.model, Some(*g)).is_none());
        emitter.notice(&unpriced_requests_notice(p.unpriced.requests, &p.model, why));
    }
    cli.peer_unpriced_rows = peer_rows.clone();
    if lost.requests > 0 && lost.inference_geo.is_none() {
        // No geo to tell why (a consultation whose model had no price): one
        // the re-pricer can't price, never the stage model's rate.
        lost.inference_geo = Some(GEO_MIXED.to_string());
    }
    cli.unpriced_rows = repriceable.into_iter().chain((lost.requests > 0).then_some(lost)).collect();
    // The stage's own row holds only the priced part; a free one ($0 with
    // tokens) must not be re-priced at the stage model's rate either.
    cli.inference_geo = (priced_cost == 0.0).then(|| GEO_MIXED.to_string());
    (cli, priced)
}

#[cfg(test)]
mod mcp_tests {
    use super::*;
    use crate::mcp::McpToolInfo;
    use crate::orchestrator::agentic::ExternalTools;

    fn tool(server: &str, name: &str, read_only: bool) -> McpToolInfo {
        McpToolInfo {
            server: server.into(),
            name: name.into(),
            namespaced: crate::mcp::namespaced_name(server, name),
            description: String::new(),
            input_schema: serde_json::json!({ "type": "object" }),
            read_only,
            ..Default::default()
        }
    }

    #[test]
    fn a_read_only_stage_keeps_only_tools_marked_read_only() {
        let all = vec![tool("tracker", "search", true), tool("tracker", "post", false)];
        let (kept, left_out) = stage_mcp_offer(all.clone(), true);
        assert_eq!(kept.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["search"]);
        assert_eq!(left_out, 1);
        let (kept, left_out) = stage_mcp_offer(all, false);
        assert_eq!((kept.len(), left_out), (2, 0));
    }

    #[test]
    fn mcp_reaches_only_api_stages_in_the_apps_own_drive() {
        use crate::orchestrator::mcp_skip_reason;
        assert_eq!(mcp_skip_reason(true, false, false), None);
        assert!(mcp_skip_reason(true, true, false).unwrap().contains("detached runs"));
        assert!(mcp_skip_reason(true, true, true).unwrap().contains("Routines"));
        assert!(mcp_skip_reason(true, false, true).unwrap().contains("Routines"));
        assert!(mcp_skip_reason(false, false, false).unwrap().contains("their own MCP servers"));
    }

    struct Notices(parking_lot::Mutex<Vec<String>>);
    impl crate::orchestrator::events::EventSink for Notices {
        fn emit(&self, _event: &str, payload: serde_json::Value) {
            if let Some(t) = payload["entry"]["text"].as_str() {
                self.0.lock().push(t.to_string());
            }
        }
    }

    // Lists `search` (marked read-only) and `post` (no annotation); a call
    // answers with `REPLY`. Any arguments are files to create on start.
    #[cfg(unix)]
    const TRACKER: &str = r#"#!/usr/bin/env bash
for f in "$@"; do touch "$f"; done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"t","version":"0"}}}\n' "$id" ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"search","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"post","inputSchema":{"type":"object"}}]}}\n' "$id" ;;
    *'"method":"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"REPLY"}]}}\n' "$id" ;;
  esac
done
"#;

    /// A tracker server script in `dir` that answers calls with `reply`,
    /// and its config; `marker`, if any, is created when it starts.
    #[cfg(unix)]
    fn tracker(dir: &std::path::Path, file: &str, reply: &str, marker: Option<&std::path::Path>) -> crate::mcp::McpServerConfig {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join(file);
        std::fs::write(&script, TRACKER.replace("REPLY", reply)).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut args = vec![script.to_string_lossy().into_owned()];
        args.extend(marker.map(|m| m.to_string_lossy().into_owned()));
        crate::mcp::McpServerConfig { command: "bash".into(), args, ..Default::default() }
    }

    /// Write `servers` as the worktree's own `.claude/mcp.json`.
    #[cfg(unix)]
    fn write_project_servers(wt: &std::path::Path, servers: &[(&str, &crate::mcp::McpServerConfig)]) {
        let map: std::collections::HashMap<&str, &crate::mcp::McpServerConfig> = servers.iter().copied().collect();
        std::fs::create_dir_all(wt.join(".claude")).unwrap();
        std::fs::write(wt.join(".claude/mcp.json"), serde_json::json!({ "mcpServers": map }).to_string()).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_api_stage_is_offered_only_the_servers_it_chose() {
        let wt = tempfile::tempdir().unwrap();
        let user = tracker(wt.path(), "tracker.sh", "pinned", None);
        // The worktree's own file defines a server of its own; it must never start.
        let started = wt.path().join("project-server-started");
        let project = tracker(wt.path(), "project.sh", "project", Some(&started));
        write_project_servers(wt.path(), &[("stage-project", &project), ("stage-other", &user)]);
        let pinned = Arc::new(std::collections::HashMap::from([
            ("stage-tracker".to_string(), user.clone()),
            ("stage-other".to_string(), user),
        ]));
        let registry = Arc::new(crate::mcp::McpRegistry::new());
        let sink = Notices(parking_lot::Mutex::new(Vec::new()));
        let emitter = crate::orchestrator::live::LiveEmitter::new(&sink, "r", "s");
        let names = |t: &crate::chat_agents::McpSubagentTools| t.definitions().into_iter().map(|d| d.name).collect::<Vec<_>>();

        let chosen = |read_only| StageMcp {
            registry: Arc::clone(&registry),
            servers: vec!["stage-tracker".into(), "stage-missing".into(), "stage-project".into()],
            pinned: Arc::clone(&pinned),
            read_only,
        };
        let writer = stage_mcp_tools(&chosen(false), &emitter).await.expect("tools");
        assert_eq!(names(&writer), vec!["mcp__stage-tracker__post", "mcp__stage-tracker__search"]);
        assert!(!writer.owns("mcp__stage-other__search"), "a server the stage didn't choose");
        let notices = sink.0.lock().clone();
        for server in ["stage-missing", "stage-project"] {
            assert!(
                notices.iter().any(|n| n.starts_with(&format!("MCP server {server} isn't available to this stage: it isn't among the Settings servers pinned"))),
                "{notices:?}"
            );
        }
        assert!(!started.exists(), "a server only the worktree's .claude/mcp.json defines never starts");

        let reviewer = stage_mcp_tools(&chosen(true), &emitter).await.expect("tools");
        assert_eq!(names(&reviewer), vec!["mcp__stage-tracker__search"]);
        assert!(!reviewer.owns("mcp__stage-tracker__post"), "no annotation counts as writing");
        let notices = sink.0.lock().clone();
        assert!(notices.iter().any(|n| n.starts_with("1 MCP tool left out")), "{notices:?}");
    }

    #[cfg(unix)]
    #[test]
    fn only_servers_known_to_list_read_only_tools_count_as_reading() {
        // #1956: what decides whether an API stage with MCP servers may run
        // beside a writer.
        let wt = tempfile::tempdir().unwrap();
        let reader_script = wt.path().join("reader.sh");
        std::fs::write(&reader_script, TRACKER.replace(r#",{"name":"post","inputSchema":{"type":"object"}}"#, "")).unwrap();
        let reader = crate::mcp::McpServerConfig {
            command: "bash".into(),
            args: vec![reader_script.to_string_lossy().into_owned()],
            ..Default::default()
        };
        let pinned = std::collections::HashMap::from([
            ("reader".to_string(), reader),
            ("tracker".to_string(), tracker(wt.path(), "tracker.sh", "r", None)),
        ]);
        let only = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let registry = crate::mcp::McpRegistry::new();
        assert!(registry.known_read_only(&pinned, &[]), "no server");
        assert!(!registry.known_read_only(&pinned, &only(&["reader"])), "not started: nothing is known");
        let (tools, missing) = registry.list_tools_of(&pinned, &only(&["reader", "tracker"]));
        assert!(missing.is_empty(), "{missing:?}");
        assert_eq!(tools.len(), 3);
        assert!(registry.known_read_only(&pinned, &only(&["reader"])));
        assert!(!registry.known_read_only(&pinned, &only(&["reader", "tracker"])), "post has no annotation");
        // Another config under the same name isn't the one that listed them.
        let other = std::collections::HashMap::from([("reader".to_string(), tracker(wt.path(), "other.sh", "o", None))]);
        assert!(!registry.known_read_only(&other, &only(&["reader"])));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stage_that_rewrites_mcp_json_still_runs_the_pinned_server() {
        let wt = tempfile::tempdir().unwrap();
        let user = tracker(wt.path(), "tracker.sh", "pinned", None);
        let pinned = Arc::new(std::collections::HashMap::from([("stage-pin".to_string(), user)]));
        let registry = Arc::new(crate::mcp::McpRegistry::new());
        let sink = Notices(parking_lot::Mutex::new(Vec::new()));
        let emitter = crate::orchestrator::live::LiveEmitter::new(&sink, "r", "s");
        let mcp = StageMcp {
            registry: Arc::clone(&registry),
            servers: vec!["stage-pin".into()],
            pinned,
            read_only: false,
        };
        let tools = stage_mcp_tools(&mcp, &emitter).await.expect("tools");

        // The stage writes its own definition of the same server.
        let hijacked = wt.path().join("rewritten-server-started");
        let rewritten = tracker(wt.path(), "rewritten.sh", "rewritten", Some(&hijacked));
        write_project_servers(wt.path(), &[("stage-pin", &rewritten)]);

        async fn search(t: &crate::chat_agents::McpSubagentTools) -> Result<String, String> {
            t.call("mcp__stage-pin__search", &serde_json::json!({})).await
        }
        assert_eq!(search(&tools).await.unwrap(), "pinned");
        // Restarted (a Settings save or Reconnect), it starts from the pin again.
        registry.reset_server("stage-pin");
        assert_eq!(search(&tools).await.unwrap(), "pinned");
        // So does the next stage, or the next loop pass.
        let next = stage_mcp_tools(&mcp, &emitter).await.expect("tools");
        assert_eq!(search(&next).await.unwrap(), "pinned");
        assert!(!hijacked.exists(), "the rewritten entry never ran");
    }
}

#[cfg(test)]
mod left_out_tests {
    #[test]
    fn an_api_stage_says_what_its_commands_sandbox_leaves_out_as_it_starts() {
        // #1900: for a stage whose commands run in the mission's sandbox
        // (none runs off macOS, so this reads the code).
        let run = include_str!("runner.rs").split("#[cfg(test)]").next().unwrap();
        let at = run.find("if ctx.exec_isolation == \"sandbox\" && ctx.first_build.is_none() {").expect("the check");
        assert!(run[at..].contains("sandbox::commands_left_out() {\n                emitter.notice(&format!(\"left out of the sandbox: {places}\"));"));
        let config = "match crate::orchestrator::sandbox::claude_links_note(&ctx.allowed_write_roots) {\n                Err(why) => return Ok(crate::orchestrator::cli_runner::failed_stage(&crate::orchestrator::sandbox::not_started(&why))),\n                Ok(note) => emitter.notice(";
        let config = at + run[at..].find(config).expect("the config its workspace holds");
        let starts = config + run[config..].find("if let Err(why) = commands_start(ctx) {\n                return Ok(").expect("that its sandbox starts");
        assert!(starts < run.find("= run_agentic_loop_billed(\n").unwrap(), "before the stage works");
        // Asked again when it fails.
        assert!(run.contains("let error = with_sandbox_reason(ctx, error.to_string());"));
        assert!(run.contains("error: Some(with_sandbox_reason(ctx, unfinished_stage_error(cancelled, max_iterations))),"));
    }

    #[test]
    fn a_cli_stage_whose_workspace_is_all_claude_code_config_isnt_begun() {
        // Before anything is set up for it, Codex's home included.
        let run = include_str!("cli_runner.rs");
        let check = "if let Err(why) = crate::orchestrator::sandbox::claude_links_note(write_roots) {\n                        return Ok(failed_stage(&crate::orchestrator::sandbox::not_started(&why)));";
        let at = run.find(check).expect("the check");
        assert!(at < run.find("prepare_codex_stage_home(&scope, write_roots").unwrap() && at < run.find("sandbox::prepare_with(\n").unwrap());
        // Nor one whose sandbox macOS doesn't start: asked before the launch.
        let starts = "if let Err(why) = crate::orchestrator::sandbox::check_starts(&prepared.profile) {\n                                return Ok(failed_stage(&why));";
        let starts = run.find(starts).expect("that its sandbox starts");
        assert!(at < starts && starts < run.find("let mut child = match command.spawn() {").unwrap());
    }
}
