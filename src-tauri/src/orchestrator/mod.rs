//! Direct-mode orchestration: pipelines, runs, agent runners, and the
//! checkpoint-driven run state machine.

pub mod agentic;
pub mod boundary;
pub mod bridge;
pub mod cli_runner;
pub mod cost;
pub mod crew_report;
pub mod events;
pub mod evidence;
pub mod first_build;
pub mod launch;
pub mod git_baseline;
pub mod live;
pub mod notify;
pub mod parallel;
pub mod persist;
pub mod plan_wait;
pub mod read_only;
pub mod roles;
pub mod runner;
pub mod sandbox;
pub mod sign_in;
pub mod stop;
pub mod types;
pub mod worker;

pub use types::*;

use crate::db::{Db, RunStageRow};
use crate::error::{AppError, AppResult};
use crate::orchestrator::events::EventSink;
use crate::orchestrator::cli_runner::CliRunner;
use crate::orchestrator::runner::{ApiRunner, AgentRunner, StageContext};
use parking_lot::Mutex;
use std::path::PathBuf;
use std::sync::Arc;

/// Max bytes of worktree diff persisted per stage snapshot.
pub(crate) const DIFF_SNAPSHOT_CAP_BYTES: usize = 512 * 1024;

/// Cap diff text at [`DIFF_SNAPSHOT_CAP_BYTES`], truncating on a char boundary
/// and appending a visible marker.
pub(crate) fn cap_diff(text: &str) -> String {
    if text.len() <= DIFF_SNAPSHOT_CAP_BYTES {
        return text.to_string();
    }
    let mut end = DIFF_SNAPSHOT_CAP_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… (diff truncated)", &text[..end])
}

/// True when the stage's escalation policy would actually change its tier: a
/// different `escalate_model`, or a different `escalate_effort` where effort
/// reaches the agent (see [`cli_runner::effort_applies`]), judged on the model
/// the stage escalates to. Shared by failure and loop-cap escalation. A Claude
/// Code CLI older than the tested floor gets no `--effort`, so there an
/// effort-only change is inert; the version is the last one probed (the
/// failed attempt already probed it, and a Readiness check doesn't clear it),
/// read without waiting and never a fresh probe. An organization's lock or cap
/// on Claude Code's effort (#1502) applies to both sides, so an effort-only
/// escalation it flattens to the same level is no change either.
pub(crate) fn escalation_changes_tier(stage: &RunStageRow) -> bool {
    let cached = crate::agent_adapter::claude_cli_version_cached();
    let old_cli = cached.as_ref().is_some_and(|v| v.below_floor);
    let cli_version = cached.and_then(|v| v.version);
    let managed = if stage.substrate == "cli" {
        crate::agent_adapter::read_managed_effort()
    } else {
        crate::agent_adapter::ManagedEffort::default()
    };
    escalation_changes_tier_managed(stage, old_cli, &managed, cli_version.as_deref())
}

/// [`escalation_changes_tier`] with the installed Claude Code CLI's
/// below-floor state given explicitly and no managed effort (tests).
pub(crate) fn escalation_changes_tier_on(stage: &RunStageRow, claude_cli_below_floor: bool) -> bool {
    escalation_changes_tier_managed(stage, claude_cli_below_floor, &Default::default(), None)
}

/// [`escalation_changes_tier`] with the CLI's state and the organization's
/// managed effort given explicitly. Pure.
pub(crate) fn escalation_changes_tier_managed(
    stage: &RunStageRow,
    claude_cli_below_floor: bool,
    managed: &crate::agent_adapter::ManagedEffort,
    cli_version: Option<&str>,
) -> bool {
    let model_changes = stage
        .escalate_model
        .as_deref()
        .is_some_and(|m| m != stage.agent_model);
    let target_model = stage.escalate_model.as_deref().unwrap_or(stage.agent_model.as_str());
    // An old Claude Code drops `--effort`; Codex gets its effort on any
    // version (its version only drives the Readiness update note).
    let below_floor = claude_cli_below_floor
        && cli_runner::dialect_for_model(target_model) == cli_runner::CliDialect::Claude;
    let effort_reaches = cli_runner::effort_applies(&stage.substrate, target_model)
        && !(stage.substrate == "cli" && below_floor);
    // On the CLI, compare the levels each CLI actually gets (Codex clamps to
    // the model's listed levels, so xhigh → max on gpt-5.5 is no change), after
    // the managed effort: under a lock, or a cap below both levels, they match.
    let effort_differs = match stage.substrate.as_str() {
        "cli" => {
            let level = |m: &str, e| {
                let e = managed_stage_effort("cli", m, e, managed, cli_version);
                cli_runner::dialect_for_model(m).effort_level(m, e)
            };
            level(target_model, stage.escalate_effort) != level(&stage.agent_model, stage.effort)
        }
        _ => stage.escalate_effort != stage.effort,
    };
    let effort_changes = effort_reaches && stage.escalate_effort.is_some() && effort_differs;
    model_changes || effort_changes
}

/// The effort a stage on `substrate` running `model` runs at once an
/// organization's managed effort (#1502) applies: only a Claude Code CLI
/// stage reads it ([`crate::agent_adapter::ManagedEffort::effective`]); API
/// and Codex stages keep `effort`. Pure.
pub(crate) fn managed_stage_effort(
    substrate: &str,
    model: &str,
    effort: Option<crate::providers::Effort>,
    managed: &crate::agent_adapter::ManagedEffort,
    cli_version: Option<&str>,
) -> Option<crate::providers::Effort> {
    if substrate == "cli" && cli_runner::dialect_for_model(model) == cli_runner::CliDialect::Claude {
        managed.effective(effort, cli_version)
    } else {
        effort
    }
}

/// Whether a stage leaves its effort to Claude Code (#1895): a Claude Code CLI
/// stage that set no level of its own, so the CLI's per-model default applies,
/// or the level the person chose in Claude Code, or an organization's (which
/// `effort` records). Pure.
pub(crate) fn runs_at_claude_default_effort(substrate: &str, model: &str, effort: Option<crate::providers::Effort>) -> bool {
    substrate == "cli" && effort.is_none() && cli_runner::dialect_for_model(model) == cli_runner::CliDialect::Claude
}

/// [`runs_at_claude_default_effort`] for the attempt a run stage is about to
/// make: once escalated, it runs on the escalate model (or the base) at the
/// escalate effort (or the base effort), so that is what is judged. `stated`
/// is the level the stage itself states ([`crate::db::Db::stated_effort`]),
/// not the one its row says an attempt ran at. Pure.
pub(crate) fn attempt_runs_at_claude_default_effort(stage: &crate::db::RunStageRow, stated: Option<crate::providers::Effort>) -> bool {
    let (model, effort) = if stage.escalated {
        (stage.escalate_model.as_deref().unwrap_or(&stage.agent_model), stage.escalate_effort.or(stated))
    } else {
        (stage.agent_model.as_str(), stated)
    };
    runs_at_claude_default_effort(&stage.substrate, model, effort)
}

/// The transitive ancestors of the stage at `position`, following the recorded
/// `parents` (flow-edge) links. Excludes `position` itself. Cycle-safe (the
/// `seen` set bounds the walk) even though saved graphs are acyclic.
pub(crate) fn ancestors_of(
    stages: &[crate::db::RunStageRow],
    position: i64,
) -> std::collections::HashSet<i64> {
    use std::collections::{HashMap, HashSet, VecDeque};
    let parents: HashMap<i64, &Vec<i64>> =
        stages.iter().map(|s| (s.position, &s.parents)).collect();
    let mut seen: HashSet<i64> = HashSet::new();
    let mut queue: VecDeque<i64> = VecDeque::new();
    if let Some(ps) = parents.get(&position) {
        queue.extend(ps.iter().copied());
    }
    while let Some(p) = queue.pop_front() {
        if !seen.insert(p) {
            continue;
        }
        if let Some(ps) = parents.get(&p) {
            queue.extend(ps.iter().copied());
        }
    }
    seen
}

/// Every stage downstream of `target_pos` (inclusive) — the inverse of
/// [`ancestors_of`]. Used by `prepare_rerun` to find the full range a re-run
/// must reset. Authored graph: any stage whose ancestor set contains
/// `target_pos`, plus the target itself, so a sibling branch that doesn't
/// depend on the target is left untouched. Legacy/linear run (no stage
/// records a `parents` link): every stage at or after `target_pos`, mirroring
/// `loop_back`'s full-contiguous-window fallback. Returned in position order.
pub(crate) fn downstream_of(
    stages: &[crate::db::RunStageRow],
    target_pos: i64,
) -> Vec<crate::db::RunStageRow> {
    let authored = stages.iter().any(|s| !s.parents.is_empty());
    stages
        .iter()
        .filter(|s| {
            if authored {
                s.position == target_pos || ancestors_of(stages, s.position).contains(&target_pos)
            } else {
                s.position >= target_pos
            }
        })
        .cloned()
        .collect()
}

/// The first line of [`format_blocker_feedback`]: how a resumed session's
/// prompt tells answered questions apart from review findings
/// (`CliDialect::resume_prompt`).
pub(crate) const BLOCKER_FEEDBACK_HEADER: &str =
    "You paused and asked the director; here are their decisions — proceed with these and do not ask again unless a NEW blocking ambiguity arises:\n";

/// The journal line of a stage the director's Pause parked before it started.
pub(crate) const PAUSED_BY_DIRECTOR: &str = "paused by the director";

/// A decision named a stage that is no longer waiting for one.
pub(crate) fn stale_stage_error() -> AppError {
    AppError::Other("This stage was already decided — refresh to see what's waiting.".into())
}

/// A decision reached a run that has already ended.
pub(crate) fn finished_run_error(status: &str) -> AppError {
    AppError::Other(format!("This run is {status} — nothing is waiting for a decision."))
}

/// What a stage waiting for the director is waiting on, as the decision log
/// records it (#1425): `halt` (it failed), `question` (it asked through
/// `ask_director`), `secret_hold` (the secret guard held it before it
/// started), `same_files` (held before it started, for files that two stages
/// changed side by side), `boundary` (parked before it started: a budget or a
/// director pause) or `gate` (a checkpoint after it ran, or a gated review
/// loop). Pure.
pub(crate) fn waiting_on(stage: &crate::db::RunStageRow) -> &'static str {
    let never_ran = stage.started_at.is_none() && stage.artifact.is_none();
    if stage.status == "failed" {
        "halt"
    } else if stage.blocked_questions.is_some() {
        "question"
    } else if never_ran && stage.secret_hold.as_ref().is_some_and(|h| !h.acknowledged) {
        "secret_hold"
    } else if never_ran && stage.held_same_files {
        "same_files"
    } else if never_ran {
        "boundary"
    } else {
        "gate"
    }
}

/// Format the director's answers to a blocked stage's `ask_director` questions
/// into the feedback block that `user_input_for` injects on the re-run. Answers
/// are positional; a missing or empty answer falls back to that question's
/// recommended default (the per-item "accept default" outcome), and any extra
/// answers are ignored. `ask` is `None` only for a corrupt/absent block, in
/// which case the raw answers are still surfaced so the re-run isn't blind.
pub(crate) fn format_blocker_feedback(
    ask: Option<&crate::orchestrator::types::BlockedAsk>,
    answers: &[String],
) -> String {
    let mut s = String::from(BLOCKER_FEEDBACK_HEADER);
    let questions = ask.map(|a| a.questions.as_slice()).unwrap_or(&[]);
    if questions.is_empty() {
        for (i, a) in answers.iter().enumerate() {
            s.push_str(&format!("{}. Director: {}\n", i + 1, a.trim()));
        }
        return s;
    }
    for (i, q) in questions.iter().enumerate() {
        let answer = answers
            .get(i)
            .map(|a| a.trim())
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| q.recommended_default.trim());
        s.push_str(&format!(
            "{}. {}  (you recommended: {})\n   Director: {}\n",
            i + 1,
            q.question.trim(),
            q.recommended_default.trim(),
            answer,
        ));
    }
    s
}

/// The notes a stage was given, oldest first, as one; blank ones are left out.
fn join_feedback(earlier: Option<&str>, later: Option<&str>) -> Option<String> {
    let notes: Vec<&str> = [earlier, later].into_iter().flatten().filter(|n| !n.trim().is_empty()).collect();
    (!notes.is_empty()).then(|| notes.join("\n\n"))
}

/// True when every resolved answer (same positional / empty-falls-back rule as
/// [`format_blocker_feedback`]) is the question's recommended default — the
/// director accepted the crew's defaults. False when there are no questions,
/// or when any default is blank (there was nothing to accept).
pub(crate) fn answers_are_defaults(
    ask: Option<&crate::orchestrator::types::BlockedAsk>,
    answers: &[String],
) -> bool {
    let questions = ask.map(|a| a.questions.as_slice()).unwrap_or(&[]);
    !questions.is_empty()
        && questions.iter().enumerate().all(|(i, q)| {
            let default = q.recommended_default.trim();
            let answer = answers.get(i).map(|a| a.trim()).filter(|a| !a.is_empty()).unwrap_or(default);
            !default.is_empty() && answer == default
        })
}

/// The journal line for an accepted-defaults answer, naming the surface it
/// came from when that isn't the Direct answer form.
pub(crate) fn accepted_defaults_notice(source: Option<&str>) -> String {
    match source {
        Some("mission_control") => "✓ Director accepted the recommended defaults (from Mission Control)".into(),
        _ => "✓ Director accepted the recommended defaults".into(),
    }
}

/// HEAD of a run's worktree as a batch of stages starts (`None` when the
/// repo has no commit yet) and the time, in seconds since the epoch (#1425).
struct BatchHead {
    sha: Option<String>,
    started: i64,
}

/// RAII claim on a run's `active` slot (see [`Orchestrator::claim_active`]).
/// Dropping releases the claim — including on an early `?` return — so a
/// rejected guard check or a mid-work error can never leave a run stuck as
/// "executing" forever. Call [`ActiveGuard::forget`] to hand a still-held
/// claim off to a later step instead of releasing it (e.g. the background
/// drive that follows a synchronous `prepare_rerun`).
struct ActiveGuard<'o> {
    orchestrator: &'o Orchestrator,
    run_id: String,
    forgotten: bool,
}

impl<'o> ActiveGuard<'o> {
    fn forget(mut self) {
        self.forgotten = true;
    }
}

impl<'o> Drop for ActiveGuard<'o> {
    fn drop(&mut self) {
        if !self.forgotten {
            self.orchestrator.active.lock().remove(&self.run_id);
        }
    }
}

/// True when a stage CANNOT mutate the worktree — the bar for running it
/// concurrently with a writer. API: the tool allowlist grants no
/// write/edit/run, and `mcp_reads` says every MCP tool it may call is marked
/// read-only (true with no servers; an MCP tool may write files, #1956). CLI:
/// only a CODEX worktree review counts — codex's
/// `--sandbox read-only` is kernel-enforced; a Claude CLI review keeps
/// Bash (reviewers run builds/tests), and a Bash that can `git stash` or
/// `npm install` into the shared checkout is a writer for scheduling
/// purposes, whatever the edit-tool denial says. Writers — including any
/// stage whose tools are unknown — serialize. Plain fields, so a crew import
/// can show the same verdict before anything is saved.
pub fn stage_read_only(
    substrate: &str,
    agent_model: &str,
    tools: Option<&[String]>,
    role: Option<&roles::RoleDef>,
    mcp_reads: bool,
) -> bool {
    use crate::orchestrator::cli_runner::{dialect_for_model, CliDialect};
    match AgentSubstrate::from_db(substrate) {
        Some(AgentSubstrate::Api) => mcp_reads && tools
            .map(|t| {
                !t.iter()
                    .any(|x| matches!(x.as_str(), "write_file" | "edit_file" | "run_command"))
            })
            .unwrap_or(false),
        Some(AgentSubstrate::Cli) => {
            matches!(dialect_for_model(agent_model), CliDialect::Codex)
                && role
                    .map(|rd| {
                        matches!(rd.artifact_kind, ArtifactKind::Review)
                            && matches!(rd.environment, types::RoleEnvironment::Worktree)
                    })
                    .unwrap_or(false)
        }
        None => false,
    }
}

/// Why a stage that chose MCP servers runs without them (its journal notice),
/// or `None` when it gets them (#1134). Only the API substrate in the app's
/// own drive has them for now: Claude Code and Codex stages use their CLI's
/// servers, and a Routine or detached run would need the Keychain in the
/// worker. Pure.
pub fn mcp_skip_reason(api: bool, headless: bool, routine: bool) -> Option<&'static str> {
    if !api {
        Some("Claude Code and Codex stages use their own MCP servers for now, so the servers chosen for this stage aren't added.")
    } else if routine {
        Some("MCP servers aren't available in Routines yet, so this stage runs without them.")
    } else if headless {
        Some("MCP servers aren't available in detached runs yet, so this stage runs without them.")
    } else {
        None
    }
}

/// Drives runs: one stage at a time, pausing at checkpoints.
/// How often a Routine's batch launched outside the ship-nothing posture
/// checks whether its workspace's mission came to hold it (#1275).
const POSTURE_WATCH_SECS: u64 = 2;

/// The journal line of a stage stopped because its workspace's mission came
/// to ship nothing while it ran (#1275).
pub const POSTURE_TIGHTENED: &str = "stopped: this Routine's run now ships nothing, as its workspace's mission has it, and this stage started \
     without its checks; the run is paused, and its next drive meets them";

pub struct Orchestrator {
    db: Arc<Mutex<Db>>,
    events: Arc<dyn EventSink>,
    /// Test override: when set, every stage uses this runner regardless of substrate.
    test_runner: Option<Box<dyn AgentRunner>>,
    client: reqwest::Client,
    /// Set of run_ids with an in-flight drive (enforces one active drive per run).
    active: Mutex<std::collections::HashSet<String>>,
    /// The Routines firing right now, by id, each with its fire's phase
    /// (`routines::FireGuard`): one fire at a time per Routine.
    pub(crate) routine_fires: Mutex<std::collections::HashMap<String, &'static str>>,
    /// The stop flag of each run being driven (`stop.rs`): a FRESH one per
    /// drive, so a stop lands on everything the run has in flight and on what
    /// the drive would start next — and never on a later drive.
    cancels: Mutex<std::collections::HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    /// Run ids the director asked to pause. Consumed at the next stage boundary:
    /// the next pending stage is parked (awaiting_checkpoint) exactly like the
    /// budget gate, so the existing approve-a-parked-stage path resumes it.
    pause_requests: Mutex<std::collections::HashSet<String>>,
    /// UNWRAPPED live sink (no `PersistingSink`): the detached bridge re-emits
    /// `run://log` entries it just read FROM `stage_log` through this — routing
    /// them through the persisting wrapper would write every entry twice.
    raw_events: Arc<dyn EventSink>,
    /// Worker mode: this orchestrator drives inside `octopush-run-worker`.
    /// History sync stays off — it needs the keychain, which a headless
    /// sidecar must never touch (macOS would prompt); the app's bridge syncs
    /// on the worker's behalf when it observes the run finish.
    headless: bool,
    /// Detached runs whose next park was requested by the director from THIS
    /// app process — the bridge emits those checkpoints with reason
    /// "director" so crew notifications stay silent for the user's own hand.
    director_pauses: Mutex<std::collections::HashSet<String>>,
    /// The bridge's watch table for leased (worker-driven) runs: journal
    /// cursor + last-emitted snapshot per run id (see `bridge`).
    bridge_watch: Mutex<std::collections::HashMap<String, crate::orchestrator::bridge::Watch>>,
    /// Claude Code's transcript directory (`~/.claude/projects`): a stage's
    /// session rows a mid-run ingest pass metered are dropped from it the
    /// moment the stage reports its session (#863).
    transcripts_root: std::path::PathBuf,
    /// Talk's MCP registry, for the API stages that chose servers (#1134).
    /// Set by the app only (`with_mcp`): the detached worker never reads the
    /// Keychain, so its stages run without MCP and say so.
    mcp: Option<Arc<crate::mcp::McpRegistry>>,
    /// Where the user's own hooks switches and the managed settings that
    /// outrank them are read from (#1822): a Routine's fire and a stage that
    /// keeps them off ask it.
    pub(crate) switches: crate::repo_hooks::SwitchSource,
    /// Drive tests: the proof a First build's boundary gets instead of the
    /// real self-test (`first_build::prove_boundary`). Not in the app.
    #[cfg(test)]
    test_boundary_proof: Mutex<Option<crate::orchestrator::boundary::BoundaryProof>>,
    /// Drive tests: press Stop while the stand-in proof is taken.
    #[cfg(test)]
    test_stop_while_proving: std::sync::atomic::AtomicBool,
}

impl Orchestrator {
    pub fn new(db: Arc<Mutex<Db>>, events: Arc<dyn EventSink>) -> Self {
        Self::build(db, events, false)
    }

    /// The worker-process constructor: same engine, but history sync stays
    /// off (see the `headless` field — the keychain is app-only).
    pub fn new_headless(db: Arc<Mutex<Db>>, events: Arc<dyn EventSink>) -> Self {
        Self::build(db, events, true)
    }

    fn build(db: Arc<Mutex<Db>>, events: Arc<dyn EventSink>, headless: bool) -> Self {
        // Mirror run://log entries into stage_log so journals survive reloads.
        let raw_events = Arc::clone(&events);
        let events: Arc<dyn EventSink> = Arc::new(
            crate::orchestrator::persist::PersistingSink::new(events, Arc::clone(&db)),
        );
        Self {
            db,
            events,
            test_runner: None,
            client: crate::chat_engine::shared_http_client().clone(),
            active: Mutex::new(std::collections::HashSet::new()),
            routine_fires: Default::default(),
            cancels: Mutex::new(std::collections::HashMap::new()),
            pause_requests: Mutex::new(std::collections::HashSet::new()),
            raw_events,
            headless,
            director_pauses: Mutex::new(std::collections::HashSet::new()),
            bridge_watch: Mutex::new(std::collections::HashMap::new()),
            transcripts_root: crate::transcripts::projects_root(),
            mcp: None,
            // Never the real settings in a test (`with_switches` sets some).
            switches: if cfg!(test) {
                crate::repo_hooks::SwitchSource::none()
            } else {
                crate::repo_hooks::SwitchSource::this_mac().probing()
            },
            #[cfg(test)]
            test_boundary_proof: Mutex::new(None),
            #[cfg(test)]
            test_stop_while_proving: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Give API stages the MCP servers they chose, through `registry` (the
    /// app's, shared with Talk). Ignored in worker mode.
    pub fn with_mcp(mut self, registry: Arc<crate::mcp::McpRegistry>) -> Self {
        if !self.headless {
            self.mcp = Some(registry);
        }
        self
    }

    /// Read Claude Code transcripts from `root` instead of
    /// `~/.claude/projects` (tests).
    pub fn with_transcripts_root(mut self, root: std::path::PathBuf) -> Self {
        self.transcripts_root = root;
        self
    }

    /// Tests: read the user's hooks switches and the managed settings from
    /// `switches`.
    #[cfg(test)]
    pub(crate) fn with_switches(mut self, switches: crate::repo_hooks::SwitchSource) -> Self {
        self.switches = switches;
        self
    }

    /// Tests: drive as `octopush-run-worker` does (`new_headless`), with the
    /// test runner.
    #[cfg(test)]
    pub(crate) fn into_headless(mut self) -> Self {
        self.headless = true;
        self
    }

    /// Test constructor: force a specific runner for every stage.
    pub fn new_with_runner(
        db: Arc<Mutex<Db>>,
        events: Arc<dyn EventSink>,
        runner: Box<dyn AgentRunner>,
    ) -> Self {
        Self {
            db,
            events: Arc::clone(&events),
            test_runner: Some(runner),
            client: crate::chat_engine::shared_http_client().clone(),
            active: Mutex::new(std::collections::HashSet::new()),
            routine_fires: Default::default(),
            cancels: Mutex::new(std::collections::HashMap::new()),
            pause_requests: Mutex::new(std::collections::HashSet::new()),
            raw_events: events,
            headless: false,
            director_pauses: Mutex::new(std::collections::HashSet::new()),
            bridge_watch: Mutex::new(std::collections::HashMap::new()),
            // Tests never read the real `~/.claude/projects`: an empty root
            // (a path nobody creates) unless `with_transcripts_root` sets one.
            transcripts_root: std::env::temp_dir()
                .join(format!("octopush-test-transcripts-{}", std::process::id()))
                .join("none"),
            mcp: None,
            switches: crate::repo_hooks::SwitchSource::none(),
            #[cfg(test)]
            test_boundary_proof: Mutex::new(None),
            #[cfg(test)]
            test_stop_while_proving: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Atomically check-and-claim this run's `active` slot: the single
    /// mutual-exclusion mechanism serializing a drive, a checkpoint
    /// resolution, and a re-run preparation on the same run. `HashSet::insert`
    /// is the atomic primitive — it reports whether the value was newly
    /// inserted under the SAME lock acquisition that makes the check, so two
    /// concurrent callers can never both observe "free" and both proceed.
    /// Returns a guard that releases the claim on drop (see [`ActiveGuard`]).
    fn claim_active(&self, run_id: &str, busy_msg: &str) -> AppResult<ActiveGuard<'_>> {
        if !self.active.lock().insert(run_id.to_string()) {
            return Err(AppError::Other(busy_msg.into()));
        }
        Ok(ActiveGuard { orchestrator: self, run_id: run_id.to_string(), forgotten: false })
    }

    /// Tests: mark `run_id` as executing (as another driver holding its
    /// claim would), or release that mark.
    #[cfg(test)]
    pub(crate) fn set_active_for_test(&self, run_id: &str, active: bool) {
        if active {
            self.active.lock().insert(run_id.to_string());
        } else {
            self.active.lock().remove(run_id);
        }
    }

    fn runner_for(&self, substrate: &AgentSubstrate) -> Box<dyn AgentRunner> {
        if self.test_runner.is_some() {
            // Tests route through `run_stage_once`, which uses `self.test_runner`.
            unreachable!("runner_for must not be called when test_runner is set");
        }
        match substrate {
            AgentSubstrate::Api => Box::new(ApiRunner),
            AgentSubstrate::Cli => Box::new(CliRunner),
        }
    }

    fn emit_run_update(&self, run_id: &str) {
        // Bind before emitting: the db guard must be dropped before `emit`
        // (PersistingSink takes the same lock inside `emit`).
        let run = self.db.lock().get_run(run_id);
        match run {
            Ok(Some(run)) => self.events.emit(
                "run://stage-update",
                serde_json::json!({ "runId": run_id, "run": run }),
            ),
            Ok(None) => tracing::warn!(run_id = %run_id, "emit_run_update: run not found"),
            Err(e) => tracing::error!(run_id = %run_id, error = %e, "emit_run_update: get_run failed"),
        }
    }

    /// Fire-and-forget: replicate a just-terminal run's metadata to the cloud so
    /// it appears in the user's cross-machine History (Pro-real Part B / B1b).
    /// No-op unless the user turned on history sync AND is Pro with
    /// `history.sync`. **Never blocks the run** —
    /// builds the payload under a short DB lock, then spawns the network push, so
    /// an abort still feels instant. The server upserts by run id, so a re-fire on
    /// an already-terminal run (e.g. abort of an aborted run) is a harmless no-op.
    fn sync_run_history(&self, run_id: &str) {
        // Worker mode: entitlement lookup reads the keychain, which a headless
        // sidecar must never touch (macOS prompts for a foreign binary). The
        // app's bridge fires this when it observes the detached run finish.
        if self.headless {
            return;
        }
        // Opt-in (off by default) AND Pro — the opt-in is read first, so with
        // sync off neither the keychain nor the network is touched.
        if !crate::sync::sync_active(crate::sync::SyncKind::History) {
            return;
        }
        self.upload_ended_run(run_id);
    }

    /// [`Self::sync_run_history`] past its gates: upload the run, then its
    /// detail, in a task of its own. `None` when there is nothing to send.
    pub(crate) fn upload_ended_run(&self, run_id: &str) -> Option<tokio::task::JoinHandle<()>> {
        // Metadata payload under ONE short lock (the B1 shape). The heavy B2
        // detail is built inside the spawned task with GRANULAR locks — one
        // short lock per stage-journal read, all string work outside — because
        // this mutex is on the hot path of every other run's live journal
        // (PersistingSink::emit) and must stay short.
        let (payload, run_id_owned, stage_rows) = {
            let db = self.db.lock();
            // Resolve the machine id first — skip the whole push if we can't mint
            // one (empty would mis-attribute the row, which the server keys on).
            let machine_id = match db.get_or_create_machine_id() {
                Ok(id) if !id.is_empty() => id,
                _ => return None,
            };
            match db.get_run(run_id) {
                Ok(Some(run)) => {
                    let stages = db.list_run_stages(run_id).unwrap_or_default();
                    (crate::sync::build_run_payload(&db, &run, &machine_id), run.id, stages)
                }
                _ => return None,
            }
        };
        let client = self.client.clone();
        let db = self.db.clone();
        Some(tokio::spawn(async move {
            if crate::sync::push_runs(&client, vec![payload]).await == crate::sync::PushOutcome::Held {
                crate::sync::hold_details([&run_id_owned]);
                return;
            }
            let detail = crate::sync::off_the_runtime(|| {
                let log = |stage: &str| db.lock().list_stage_log(stage).unwrap_or_default();
                crate::sync::build_run_detail(run_id_owned, &stage_rows, log, &crate::sync::saved_credentials())
            });
            crate::sync::push_run_detail(&client, detail).await;
        }))
    }

    fn emit_cost(&self, run_id: &str, cost: f64, baseline: f64) {
        self.events.emit(
            "run://cost",
            serde_json::json!({ "runId": run_id, "costUsd": cost, "baselineUsd": baseline }),
        );
    }

    /// `reason` distinguishes a genuine DECISION park (gate / halted stage /
    /// loop-at-cap / budget) from the director's own requested pause — crew
    /// notifications must ping for the former and stay silent for the latter
    /// (a false "needs you" for the user's own action trains them to ignore
    /// the ping). Other consumers ignore the extra field.
    ///
    /// Also the one trigger of "Notify me elsewhere" for a park (#964), in
    /// process and in the detached worker alike.
    fn emit_checkpoint(&self, run_id: &str, stage_id: &str, reason: &str) {
        self.relay_checkpoint(run_id, stage_id, reason);
        self.notify_elsewhere_park(run_id, stage_id, reason);
    }

    /// The `run://checkpoint` event alone: the bridge's relay of a park the
    /// detached worker already announced (and sent elsewhere), so the
    /// webhook never hears about one park twice.
    fn relay_checkpoint(&self, run_id: &str, stage_id: &str, reason: &str) {
        self.events.emit(
            "run://checkpoint",
            serde_json::json!({ "runId": run_id, "stageId": stage_id, "reason": reason }),
        );
    }

    /// A just-completed stage that should pause for a human loop decision: it
    /// carries gated loop config with a target and a positive cap. (Auto mode
    /// is Plan L3.)
    fn stage_has_gated_loop(stage: &crate::db::RunStageRow) -> bool {
        stage.loop_target_position.is_some()
            && stage.loop_max_iterations > 0
            && stage.loop_mode.as_deref().and_then(crate::orchestrator::types::LoopMode::from_db)
                == Some(crate::orchestrator::types::LoopMode::Gated)
    }

    /// A just-completed stage that should be driven automatically by its verdict
    /// (auto mode): carries auto loop config with a target and a positive cap.
    fn stage_has_auto_loop(stage: &crate::db::RunStageRow) -> bool {
        stage.loop_target_position.is_some()
            && stage.loop_max_iterations > 0
            && stage.loop_mode.as_deref().and_then(crate::orchestrator::types::LoopMode::from_db)
                == Some(crate::orchestrator::types::LoopMode::Auto)
    }

    /// Archive a stage's current attempt (if it produced anything — a
    /// pending/unstarted stage with no artifact and no error isn't an
    /// "attempt") and reset it to pending, retiring its spend so the run's
    /// cost meter keeps counting work the reset is about to erase. Shared by
    /// `loop_back` (partial in-lineage window) and `prepare_rerun` (full
    /// downstream range) — the two places that discard a stage's attempt and
    /// rewind it to run again.
    fn archive_and_reset_stage(
        &self,
        run_id: &str,
        stage: &crate::db::RunStageRow,
        closing_feedback: Option<&str>,
        reset_feedback: Option<&str>,
        preserve_transcript: bool,
    ) -> AppResult<()> {
        if stage.artifact.is_some() || stage.error.is_some() {
            self.db.lock().archive_stage_attempt(stage, closing_feedback)?;
        }
        self.db
            .lock()
            .retire_stage_cost(run_id, stage.cost_usd, stage.input_tokens, stage.output_tokens)?;
        self.db.lock().reset_run_stage(&stage.id, None, reset_feedback)?;
        // A fresh-attempt reset (loop-back, escalation, re-run, send-back) must
        // not leave a stale conversation behind — the consume-once in
        // `run_stage_once` would silently CONTINUE the erased attempt (worst
        // case across a model swap, where replayed signed thinking blocks are
        // rejected). Only the answered-`ask_director` path preserves it: that
        // re-run is DEFINED as a continuation (D18).
        if !preserve_transcript && stage.blocked_transcript.is_some() {
            self.db.lock().set_stage_blocked_transcript(&stage.id, None)?;
        }
        Ok(())
    }

    /// Resume the FAILED stage `s` (its fresh row): archive the attempt,
    /// retire its spend, and reset it to pending so the drive re-runs it. A
    /// CLI stage whose session can be continued resumes it; an API stage
    /// that stopped unfinished keeps its conversation (`reset_run_stage`
    /// leaves `blocked_transcript`) and continues it with a fresh turn
    /// budget. Shared by the director's Resume and a First build's one
    /// automatic resume (#1318).
    pub(crate) fn resume_failed_stage(
        &self,
        run_id: &str,
        s: &crate::db::RunStageRow,
        max_turns_override: Option<i64>,
        drop_deferred: bool,
    ) -> AppResult<()> {
        self.resume_failed_stage_with(run_id, s, max_turns_override, drop_deferred, false)
    }

    /// [`Self::resume_failed_stage`], and with `account_switch` the resume
    /// continues a session that began on another Claude account (#1530): it
    /// runs with `--allow-account-switch`. A resume refused for that ran
    /// nothing, so whichever action resumes its row, the next resume carries
    /// what the refused one did: its feedback (an answered question's
    /// decisions), budget baseline, context reading and dropped call. So does
    /// any attempt that failed before its first turn (#1918), a Continue that
    /// couldn't start, say, but for the dropped call.
    fn resume_failed_stage_with(
        &self,
        run_id: &str,
        s: &crate::db::RunStageRow,
        max_turns_override: Option<i64>,
        drop_deferred: bool,
        account_switch: bool,
    ) -> AppResult<()> {
        let refused = s.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_account_switch_refused);
        // Read before the reset forgets the attempt's turns and context.
        let ran_nothing = refused || self.ran_nothing(s)?;
        if s.artifact.is_some() || s.error.is_some() {
            self.db.lock().archive_stage_attempt(s, None)?;
        }
        self.db.lock().retire_stage_cost(run_id, s.cost_usd, s.input_tokens, s.output_tokens)?;
        if let Some(mt) = max_turns_override {
            self.db.lock().set_stage_max_iterations(&s.id, mt)?;
        }
        // Resume only when the stage's CLI session can be continued
        // (`cli_session_resumable`).
        let can_resume = self.cli_session_resumable(s)?;
        self.db.lock().set_stage_resume_pending(&s.id, can_resume)?;
        // Drop the call (#973) on this resume only; a plain Resume never
        // inherits an earlier choice, but for one a refused resume carried.
        let drop_deferred = drop_deferred || (refused && self.db.lock().get_stage_drop_deferred(&s.id)?);
        self.db.lock().set_stage_drop_deferred(&s.id, drop_deferred && can_resume)?;
        // The same for continuing on this account (#1530).
        self.db.lock().set_stage_account_switch(&s.id, account_switch && can_resume)?;
        // The session's spend so far, taken from THIS row: the resumed run's
        // budget cap sits on top of it. An attempt that ran nothing (a refused
        // resume) keeps the baseline it carried (from the last attempt that
        // ran), never its own 0.
        let prior_cost = match (can_resume, ran_nothing) {
            (false, _) => 0.0,
            (true, false) => s.cost_usd,
            (true, true) => self.db.lock().get_stage_resume_prior_cost(&s.id)?.max(s.cost_usd),
        };
        self.db.lock().set_stage_resume_prior_cost(&s.id, prior_cost)?;
        // The context reading likewise: such an attempt took none.
        if !ran_nothing {
            self.db.lock().keep_stage_resume_context(&s.id)?;
        }
        // A resume's prompt leaves the feedback out: the session was given it
        // already. The row keeps it, for a stage that later starts without
        // that session. An attempt that ran nothing delivered nothing, so its
        // feedback goes in the next prompt. A start that continues neither a
        // CLI session nor an API stage's conversation is a fresh one: every
        // note goes in its prompt (#1975).
        let continues = can_resume
            || (s.substrate == "api"
                && s.blocked_transcript.as_deref().is_some_and(|t| serde_json::from_str::<agentic::BlockedTranscript>(t).is_ok()));
        let held = self.db.lock().get_stage_resume_feedback(&s.id)?;
        let (feedback, held) = match (continues, ran_nothing) {
            (false, _) => (join_feedback(held.as_deref(), s.feedback.as_deref()), None),
            (true, true) => (s.feedback.clone(), held),
            (true, false) => (None, join_feedback(held.as_deref(), s.feedback.as_deref())),
        };
        self.db.lock().reset_run_stage(&s.id, None, feedback.as_deref())?;
        self.db.lock().set_stage_resume_feedback(&s.id, held.as_deref())?;
        self.recompute_run_cost(run_id)?;
        Ok(())
    }

    /// Whether the failed attempt `s` (its fresh row) ran nothing: it spent
    /// nothing, used no tokens and reported no turn or context reading, so it
    /// stopped before its first turn. Only Claude CLI stages record a context
    /// reading, so another CLI's attempt that broke before it reported any
    /// spend, tokens or turns reads as one that ran nothing too: its next
    /// Resume sends the session its feedback again, a repeat, never a loss.
    fn ran_nothing(&self, s: &crate::db::RunStageRow) -> AppResult<bool> {
        if s.cost_usd > 0.0 || s.input_tokens > 0 || s.output_tokens > 0 {
            return Ok(false);
        }
        let turns = self.db.lock().run_stage_turns(&s.id)?;
        let read = self.db.lock().stage_contexts(&s.run_id)?.contains_key(&s.id);
        Ok(turns.unwrap_or(0) == 0 && !read)
    }

    /// The model the stage's next attempt runs on: the escalate model once the
    /// stage is escalated (falling back to the base when only effort was
    /// bumped), the base model otherwise.
    fn effective_model(s: &crate::db::RunStageRow) -> &str {
        if s.escalated { s.escalate_model.as_deref().unwrap_or(&s.agent_model) } else { &s.agent_model }
    }

    /// A CLI stage row that runs on Codex (its effective model, escalation applied).
    fn is_codex_cli(s: &crate::db::RunStageRow) -> bool {
        s.substrate == "cli"
            && matches!(
                crate::orchestrator::cli_runner::dialect_for_model(Self::effective_model(s)),
                crate::orchestrator::cli_runner::CliDialect::Codex
            )
    }

    /// True when the stage's next run can continue its CLI session: a CLI
    /// stage with a session id, on Claude Code (`--resume`), or on Codex
    /// (`codex exec resume`) when the session's reported total is recorded —
    /// without it the resumed run's thread-wide usage can't be counted, and a
    /// fresh run is the honest choice. (Whether the installed Codex has
    /// `exec resume` is the runner's call; it falls back to a fresh run.)
    fn cli_session_resumable(&self, s: &crate::db::RunStageRow) -> AppResult<bool> {
        let Some(sid) = s.session_id.as_deref().filter(|_| s.substrate == "cli") else {
            return Ok(false);
        };
        if Self::is_codex_cli(s) {
            return Ok(self.db.lock().get_stage_session_usage(&s.id, sid)?.is_some());
        }
        Ok(matches!(
            crate::orchestrator::cli_runner::dialect_for_model(&s.agent_model),
            crate::orchestrator::cli_runner::CliDialect::Claude
        ))
    }

    /// Reset the contiguous [target..=review] range to pending (re-running the
    /// target + intervening stages with `feedback` on the target), retiring the
    /// erased cost and bumping the loop counter. Shared by gated SendBack and the
    /// auto loop. Caller guarantees `review` has a valid `loop_target_position`
    /// strictly before `review.position` and iterations remaining.
    ///
    /// `resume_codex`: the loop target, if it is a Codex writer, CONTINUES its session
    /// (`codex exec resume`, the findings as the prompt) instead of re-reading
    /// the repo and the whole dossier. False when the loop-back comes with an
    /// escalation, which is defined as a fresh attempt at the strong tier.
    /// Claude stages and reviews always re-run fresh here: a re-review must
    /// not anchor on its own earlier verdict.
    fn loop_back(
        &self,
        run_id: &str,
        review: &crate::db::RunStageRow,
        feedback: Option<&str>,
        resume_codex: bool,
    ) -> AppResult<()> {
        let target_pos = review.loop_target_position.expect("loop_back requires a target");
        let stages = self.db.lock().list_run_stages(run_id)?;
        // In an authored graph the [target..=review] position window can span a
        // sibling branch that doesn't feed the review; resetting it would wipe
        // valid, unrelated work. Restrict the re-run to the review's own lineage
        // (its ancestors) plus the review itself. A legacy linear run has no
        // recorded parents (ancestors are empty), so it keeps the original
        // full-contiguous reset — every stage in the window is on the path.
        let authored = stages.iter().any(|s| !s.parents.is_empty());
        let on_path = if authored { Some(ancestors_of(&stages, review.position)) } else { None };
        // Siblings said not to clash with the target keep their finished
        // work (#1944), but for one that ships.
        let lanes: Vec<(i64, parallel::Lane)> = stages.iter().map(|s| (s.position, self.lane(s).0)).collect();
        let on = |lane| lanes.iter().filter(|(_, l)| *l == lane).map(|(p, _)| *p).collect();
        let (marked, ships) = (on(parallel::Lane::Marked), on(parallel::Lane::Ships));
        let spared = if authored { parallel::spared_by_loop(&stages, target_pos, review.position, &marked, &ships) } else { Default::default() };
        for s in &stages {
            let in_window = s.position >= target_pos && s.position <= review.position && !spared.contains(&s.position);
            let feeds_review = match &on_path {
                Some(anc) => s.id == review.id || anc.contains(&s.position),
                None => true,
            };
            if in_window && feeds_review {
                // The feedback that closed the iteration is recorded on the
                // review row only. Every OTHER stage in the reset window gets
                // the review's findings as re-run feedback — not just the
                // target: an intermediate stage (e.g. test between implement
                // and review) used to re-run blind to why the loop happened,
                // because the review artifact it might have read is nulled by
                // this very reset.
                let cf = if s.id == review.id { feedback } else { None };
                let fb = if s.id == review.id { None } else { feedback };
                self.archive_and_reset_stage(run_id, s, cf, fb, false)?;
                let has_findings = fb.is_some_and(|f| !f.trim().is_empty());
                // Only the loop TARGET continues its session. Every other
                // Codex writer in the window (e.g. an implement stage between
                // a plan target and the review) must re-run fresh: its inputs
                // — the target's new artifact — changed, so the refreshed
                // dossier is the point, not a delta on its old thread.
                if resume_codex
                    && s.position == target_pos
                    && has_findings
                    && Self::is_codex_cli(s)
                    && !self.stage_is_read_only(s)
                    && self.cli_session_resumable(s)?
                {
                    self.db.lock().set_stage_resume_pending(&s.id, true)?;
                    self.db.lock().set_stage_resume_prior_cost(&s.id, s.cost_usd)?;
                }
                // An INNER review inside the window gets a fresh loop budget
                // for each outer iteration — without this, its counter
                // persisted across outer loops and the inner loop arrived
                // pre-exhausted on the second outer pass. (The outer review's
                // own counter is the one `increment_loop_iteration` below
                // advances; it is deliberately NOT reset.)
                if s.id != review.id && s.loop_target_position.is_some() && s.loop_iterations > 0 {
                    self.db.lock().set_stage_loop_iterations(&s.id, 0)?;
                }
            }
        }
        self.db.lock().increment_loop_iteration(&review.id)?;
        self.recompute_run_cost(run_id)?;
        Ok(())
    }

    /// Salvage the model's narration from a halted stage's CURRENT journal
    /// segment (text entries after the last reset marker). A halted plan/review
    /// stage never persisted an artifact, but its journal usually carries the
    /// partial work — without this, "Accept & continue" would hand the next
    /// stage an empty stub and the pipeline would lose everything the stage
    /// said before the halt. Best-effort: `None` when nothing useful exists.
    fn salvage_journal_text(&self, stage_id: &str) -> Option<String> {
        let raw = self.db.lock().list_stage_log(stage_id).ok()?;
        let mut texts: Vec<String> = Vec::new();
        for entry in &raw {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(entry) else { continue };
            match v.get("kind").and_then(|k| k.as_str()) {
                // A reset marks the start of a fresh attempt — drop older narration.
                Some("reset") => texts.clear(),
                Some("text") => {
                    if let Some(t) = v.get("text").and_then(|t| t.as_str()) {
                        if !t.trim().is_empty() {
                            texts.push(t.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
        if texts.is_empty() {
            return None;
        }
        Some(crate::orchestrator::runner::cap_section(&texts.join("\n")))
    }

    fn workspace_path(&self, run: &crate::db::RunRow) -> AppResult<PathBuf> {
        let path: Option<String> = self.db.lock().conn_ref_path(&run.workspace_id)?;
        path.map(PathBuf::from)
            .ok_or_else(|| AppError::Other("workspace has no worktree_path".into()))
    }

    /// HEAD of the run's worktree as a batch of stages starts, and the time
    /// (#1425). `None` when the run has no worktree.
    fn head_at_batch_start(&self, run: &crate::db::RunRow) -> Option<BatchHead> {
        let ws = self.workspace_path(run).ok()?;
        Some(BatchHead {
            sha: crate::git_ops::head_sha(&ws),
            started: chrono::Utc::now().timestamp(),
        })
    }

    /// Record in the run's event log that HEAD moved while `batch` ran
    /// (#1425): the commits a run's own stages made, one batch at a time, so
    /// nothing made before or after the run is ever counted. Nothing is
    /// recorded when HEAD didn't move. Best-effort, like the baseline: a
    /// failure never stops the run.
    fn note_batch_commits(&self, run: &crate::db::RunRow, batch: &[crate::db::RunStageRow], start: BatchHead) {
        let Ok(ws) = self.workspace_path(run) else { return };
        let Some(after) = crate::git_ops::head_sha(&ws) else { return };
        if start.sha.as_deref() == Some(after.as_str()) {
            return;
        }
        // Made, not just moved to, by what HEAD's reflog says brought it to
        // `after` during the batch (a commit, not a fast-forward or reset).
        let new_tip = crate::git_ops::head_commit_made_since(&ws, &after, start.started);
        let mut stages: Vec<crate::db::StageRef> = batch
            .iter()
            .map(|s| crate::db::StageRef { stage_id: s.id.clone(), position: s.position, role: s.role.clone() })
            .collect();
        stages.sort_by_key(|s| s.position);
        let commits = crate::db::StageCommits {
            stages,
            branch: crate::git_ops::head_branch(&ws),
            before: start.sha,
            after,
            new_tip,
        };
        if let Err(e) = self.db.lock().record_stage_commits(&run.id, &commits) {
            tracing::warn!(run_id = %run.id, error = %e, "could not record the commits the stages made");
        }
    }

    /// The COMPLETE picture of a run's changes: any commits made during the
    /// run (a stage that `git commit`ed despite the preamble — without this
    /// segment that work silently VANISHED from the diff the reviewer
    /// certifies), plus staged (HEAD→index) and unstaged/untracked
    /// (index→workdir) diffs, concatenated. Staged changes matter — a
    /// CLI-substrate agent habitually `git add`s part of its edits.
    /// Best-effort: every capture failure is LOGGED; `None` when the
    /// workspace/unstaged side fails; the committed/staged segments degrade
    /// to absent (warned). Emptiness is the CALLER's concern.
    fn full_worktree_diff(&self, run: &crate::db::RunRow) -> Option<String> {
        let path = match self.workspace_path(run) {
            Ok(p) => p,
            Err(e) => {
                tracing::warn!(run_id = %run.id, "worktree diff: no workspace path: {e}");
                return None;
            }
        };
        // Committed-during-run segment: the run's start HEAD is the parent of
        // the earliest stage baseline (a dangling commit whose parent was
        // HEAD at capture time). HEAD unchanged ⇒ empty diff ⇒ skipped.
        // The row read stays its own statement so the db guard drops BEFORE
        // the libgit2 work below — chaining `.and_then(git…)` off the locked
        // read keeps the guard (a statement temporary) alive across an
        // unbounded repo diff, starving every concurrent journal emit and,
        // in the worker, the lease heartbeat (persist.rs's lock contract).
        let stage_rows = self.db.lock().list_run_stages(&run.id).ok();
        let committed = stage_rows
            .and_then(|ss| {
                ss.into_iter()
                    .filter(|s| s.baseline_commit.is_some())
                    .min_by_key(|s| s.position)
                    .and_then(|s| s.baseline_commit)
            })
            .and_then(|baseline| {
                let head = crate::git_ops::head_sha(&path)?;
                match crate::git_ops::range_diff_text(&path, &format!("{baseline}^"), &head) {
                    Ok(d) if !d.trim().is_empty() => Some(d),
                    Ok(_) => None,
                    Err(e) => {
                        tracing::warn!(run_id = %run.id, "worktree diff: committed segment failed: {e}");
                        None
                    }
                }
            });
        let staged = crate::git_ops::get_staged_diff_text(&path).unwrap_or_else(|e| {
            tracing::warn!(run_id = %run.id, "worktree diff: staged capture failed: {e}");
            String::new()
        });
        let unstaged = match crate::git_ops::get_diff_text(&path, false) {
            Ok(d) => d,
            Err(e) => {
                tracing::warn!(run_id = %run.id, "worktree diff: unstaged capture failed: {e}");
                return None;
            }
        };
        let parts: Vec<String> = [committed, Some(staged), Some(unstaged)]
            .into_iter()
            .flatten()
            .filter(|d| !d.trim().is_empty())
            .collect();
        Some(parts.join("\n"))
    }

    /// Best-effort: persist the worktree diff onto a just-finished stage, so the
    /// focus pane can show the worktree as THIS stage left it instead of the
    /// live (still-mutating) one. The snapshot is forensic, never load-bearing —
    /// any capture failure is logged and swallowed, and an empty diff is skipped.
    fn capture_stage_diff_snapshot(&self, run: &crate::db::RunRow, stage_id: &str) {
        let result: AppResult<()> = (|| {
            let Some(diff) = self.full_worktree_diff(run) else { return Ok(()) };
            let capped = cap_diff(&diff);
            if !capped.trim().is_empty() {
                self.db.lock().set_stage_diff_snapshot(stage_id, &capped)?;
            }
            Ok(())
        })();
        if let Err(e) = result {
            tracing::warn!(stage_id = %stage_id, "diff snapshot capture failed: {e}");
        }
    }

    /// Best-effort: keep the worktree as the stage's attempt left it (#1921),
    /// for a later start that continues its session to compare with. A
    /// capture that fails keeps none, so that start can't tell. Off the async
    /// worker, as the comparison is: on a large worktree Git takes seconds.
    async fn keep_parked_snapshot(&self, run: &crate::db::RunRow, stage_id: &str) {
        let Ok(ws) = self.workspace_path(run) else { return };
        let capture = tokio::task::spawn_blocking(move || crate::orchestrator::git_baseline::capture_baseline(&ws));
        let snapshot = capture.await.unwrap_or(Ok(None)).unwrap_or_else(|e| {
            tracing::warn!(stage_id = %stage_id, "parked snapshot capture failed: {e}");
            None
        });
        let _ = self.db.lock().set_stage_parked_snapshot(stage_id, snapshot.as_deref());
    }

    /// How the worktree compares with when the stage's session stopped, for
    /// a start that `continues` it (#1921): `changed` when a file differs (the
    /// director edited one while it waited, say), so the checks it ran
    /// before don't read as current; `unknown` when that can't be told; and
    /// `None` when nothing changed. Any start uses the snapshot up: an attempt
    /// that keeps none of its own leaves no older one to compare with.
    async fn worktree_since_park(&self, run: &crate::db::RunRow, stage_id: &str, continues: bool) -> Option<&'static str> {
        use crate::orchestrator::git_baseline::{changed_since, has_no_head};
        let parked = self.db.lock().get_stage_parked_snapshot(stage_id).ok().flatten();
        let _ = self.db.lock().set_stage_parked_snapshot(stage_id, None);
        if !continues {
            return None;
        }
        let Ok(ws) = self.workspace_path(run) else { return Some("unknown") };
        let compare = move || match parked {
            Some(parked) => changed_since(&ws, &parked).ok().map(|files| !files.is_empty()),
            // None was kept: a folder git can't snapshot (no commit yet) is
            // read as before. Otherwise it can't be told, which outdates
            // nothing when there was no pass to keep it for.
            None => has_no_head(&ws).then_some(false),
        };
        match tokio::task::spawn_blocking(compare).await.ok().flatten() {
            Some(false) => None,
            Some(true) => Some("changed"),
            None => Some("unknown"),
        }
    }

    /// Append a notice entry to a stage's work journal, persisted AND emitted
    /// live — the shared shape for orchestration decisions that must explain
    /// themselves in the journal (gate fallbacks, escalations, loop events).
    /// Live on the unwrapped sink: the persisting one would write it again.
    /// Best-effort: a journal write failure never masks the decision itself.
    fn journal_notice(&self, run_id: &str, stage_id: &str, text: &str) {
        let entry = serde_json::json!({ "kind": "notice", "text": text });
        if let Err(e) = self.db.lock().append_stage_log(run_id, stage_id, &entry.to_string()) {
            tracing::warn!(stage_id = %stage_id, "journal notice write failed: {e}");
        }
        self.raw_events.emit(
            crate::orchestrator::live::RUN_LOG_EVENT,
            serde_json::json!({ "runId": run_id, "stageId": stage_id, "entry": entry }),
        );
    }

    /// Append a terminal entry to the stage's work journal so the journal
    /// explains the halt instead of just stopping mid-action. Persisted AND
    /// emitted live (best-effort — a journal write must never mask the failure).
    fn record_halt(&self, run_id: &str, stage_id: &str, error: &str) {
        self.record_halt_entry(run_id, stage_id, error, false);
    }

    /// [`Self::record_halt`]; `reverted` says the stage's changes were just
    /// discarded, so what it checked before no longer holds (#1483).
    fn record_halt_entry(&self, run_id: &str, stage_id: &str, error: &str, reverted: bool) {
        let first = error.lines().next().unwrap_or("stage halted").trim();
        let mut entry = serde_json::json!({ "kind": "notice", "text": format!("⏹ Stage halted — {first}") });
        if reverted {
            entry["reverted"] = serde_json::json!(true);
        }
        let json = entry.to_string();
        if let Err(e) = self.db.lock().append_stage_log(run_id, stage_id, &json) {
            tracing::warn!(stage_id = %stage_id, "halt journal write failed: {e}");
        }
        self.raw_events.emit(
            crate::orchestrator::live::RUN_LOG_EVENT,
            serde_json::json!({ "runId": run_id, "stageId": stage_id, "entry": entry }),
        );
    }

    /// Automatic model escalation: if the just-FAILED `stage` has an escalation
    /// policy it hasn't used yet, retry it ONCE at the strong tier before
    /// halting. Returns `true` when it escalated (the drive loop re-runs the
    /// now-pending stage, which resolves to the escalate model/effort); `false`
    /// to halt as usual. Bounded to exactly one escalation by the sticky
    /// `escalated` flag. Only ever called from the `Failed` arm — a blocked
    /// stage (`AwaitingCheckpoint`), a stopped drive (`handle_stopped_outcome`)
    /// and an aborted run never reach here.
    pub(crate) fn try_escalate(&self, run_id: &str, stage: &RunStageRow) -> AppResult<bool> {
        // The drive loop's Failed arm hands us a clone captured BEFORE the stage
        // ran (pre-run state: cost 0, tokens 0, no artifact/error). Re-read the
        // FRESH row so the archive records the REAL failure (error/artifact/diff)
        // and the retire keeps the REAL spend — reading spend/error off the stale
        // clone would archive nothing and drop the base-tier cost.
        let fresh = match self
            .db
            .lock()
            .list_run_stages(run_id)?
            .into_iter()
            .find(|s| s.id == stage.id)
        {
            Some(s) => s,
            None => return Ok(false),
        };
        // A budget stop is a park, not a weak-tier failure: a strong-tier
        // retry would spend past the budget that just stopped it.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_budget_stop)
        {
            return Ok(false);
        }
        // Finished but its session could not be saved (full disk or quota):
        // the work is done, and a stronger model would not free the disk.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_session_not_saved)
        {
            return Ok(false);
        }
        // Finished, but Claude Code lost its last output (#1360): the work is
        // in the workspace, and a stronger model would only redo it.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_output_lost)
        {
            return Ok(false);
        }
        // Claude Code refused the stage's settings at start-up: a stronger
        // model starts with the same settings.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_settings_refused)
        {
            return Ok(false);
        }
        // The gateway answered 401 because Claude Code 2.1.353+ no longer
        // sends the token as x-api-key (#1819): a stronger model sends the
        // same headers.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_gateway_key_refused)
        {
            return Ok(false);
        }
        // Repo hooks nobody was asked about would run there (#1822): the
        // person approves them, whatever the model.
        if fresh.error.as_deref().is_some_and(crate::orchestrator::launch::is_repo_hooks_on) {
            return Ok(false);
        }
        // The model an alias moved to refused the stage by rule (#1855): Opus
        // 5.6's data retention, Sonnet 5.6's thinking setting. The stronger
        // tier is the same model or meets the same request.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_model_rule_refused)
        {
            return Ok(false);
        }
        // A skill or command in the prompt couldn't build its prompt (#1669):
        // a stronger model gets the same prompt, which can never build.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_skill_prompt_failed)
        {
            return Ok(false);
        }
        // Claude Code's own Bash sandbox couldn't start, and its refusal was
        // the stage's last Bash result: a stronger model meets the same refusal.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_inner_sandbox_off)
        {
            return Ok(false);
        }
        // A hook deferred a tool call, or a resumed session's deferred tool is
        // gone: a stronger model meets the same hook and won't bring the tool back.
        if fresh.error.as_deref().is_some_and(|e| {
            crate::orchestrator::cli_runner::is_tool_deferred(e)
                || crate::orchestrator::cli_runner::is_deferred_tool_unavailable(e)
        }) {
            return Ok(false);
        }
        // Claude Code kept compacting because the fixed context leaves too
        // little room (#1455): a stronger model carries the same context and
        // thrashes again. The director trims the files, then resumes.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_compaction_thrash)
        {
            return Ok(false);
        }
        // A Claude plan limit: a stronger model meets the same wall.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_plan_limit)
        {
            return Ok(false);
        }
        // An expired Claude sign-in (#1501): a stronger model runs on the
        // same sign-in. The director signs in again, then resumes.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_sign_in_expired)
        {
            return Ok(false);
        }
        // A resume refused because the session began on another Claude
        // account (#1530): a stronger model meets the same refusal. The
        // director continues it on this account or starts it fresh.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_account_switch_refused)
        {
            return Ok(false);
        }
        // An OpenAI spend limit: the director raises it, then retries or
        // re-runs on another model; an automatic retry meets the same limit.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_spend_limit)
        {
            return Ok(false);
        }
        // Codex isn't signed in: a stronger model (or another CLI) is not what
        // the halt promises. The director runs `codex login`, then re-runs.
        if fresh
            .error
            .as_deref()
            .is_some_and(crate::orchestrator::cli_runner::is_codex_signed_out)
        {
            return Ok(false);
        }
        // Already used its one escalation ⇒ halt (a second failure at the
        // strong tier is a real halt, not another escalation).
        if fresh.escalated {
            return Ok(false);
        }
        // Escalate only if the tier would ACTUALLY change — otherwise the retry
        // re-runs identically and burns spend for nothing. `escalate_model`
        // must differ from the base; `escalate_effort` counts only where effort
        // reaches the agent — the API, or a CLI stage (Claude Code's `--effort`,
        // Codex's `model_reasoning_effort`) judged on the model it escalates
        // to. No real change ⇒ halt as before.
        if !escalation_changes_tier(&fresh) {
            return Ok(false);
        }
        // Mirror the re-run reset sequence the reject / loop_back paths use:
        // ARCHIVE the failed base-tier attempt (its error/artifact/diff land in
        // `stage_iterations` for attempt-history drill-in), RETIRE its spend so
        // the cost meter keeps counting the erased work (and the budget gate
        // doesn't overspend), and RESET to pending PRESERVING the existing
        // feedback — a reviewer's change-requests must reach the strong-tier
        // retry. `archive_and_reset_stage` resets with model_override `None`, so
        // the sticky `escalated` flag set below survives, and `recompute_run_cost`
        // folds the retired spend back into the run total.
        // The escalated attempt starts without the session, so it also gets
        // the notes a Resume left out of its prompt because the session had
        // them (`resume_failed_stage_with`), before the row's own (#1918).
        let held = self.db.lock().get_stage_resume_feedback(&fresh.id)?;
        let feedback = join_feedback(held.as_deref(), fresh.feedback.as_deref());
        self.archive_and_reset_stage(run_id, &fresh, None, feedback.as_deref(), false)?;
        self.db.lock().set_run_stage_escalated(&fresh.id, true)?;
        self.recompute_run_cost(run_id)?;
        // Narrate it in the stage journal, stored once and shown live (#1956).
        // Name the model only when the swap is the real change; an effort-only
        // bump reads as "higher effort".
        let target = fresh
            .escalate_model
            .clone()
            .filter(|m| m != &fresh.agent_model)
            .unwrap_or_else(|| "higher effort".to_string());
        self.journal_notice(run_id, &fresh.id, &format!("↑ Escalating to {target} after a failed attempt"));
        Ok(true)
    }

    /// Quality escalation (the auto-loop counterpart of [`try_escalate`]):
    /// the review at `review` hit its loop cap still requesting changes. If
    /// the loop TARGET has an unused escalation policy that would actually
    /// change its tier, mark it escalated and report `true` — the caller then
    /// loop-backs once more, so the strong tier gets one attempt before the
    /// run surrenders to a human gate. Bounded exactly like failure
    /// escalation: the sticky `escalated` flag allows this once per stage.
    fn try_escalate_loop_target(
        &self,
        run_id: &str,
        review: &RunStageRow,
    ) -> AppResult<bool> {
        let Some(target_pos) = review.loop_target_position else { return Ok(false) };
        let stages = self.db.lock().list_run_stages(run_id)?;
        let Some(target) = stages.iter().find(|s| s.position == target_pos) else {
            return Ok(false);
        };
        if target.escalated {
            return Ok(false);
        }
        if !escalation_changes_tier(target) {
            return Ok(false);
        }
        self.db.lock().set_run_stage_escalated(&target.id, true)?;
        let tier = target
            .escalate_model
            .clone()
            .filter(|m| m != &target.agent_model)
            .unwrap_or_else(|| "higher effort".to_string());
        self.journal_notice(run_id, &review.id, &format!(
            "auto loop: changes still requested at the loop cap — escalating the {} stage to {tier} for one more attempt",
            target.role.replace('_', " ")
        ));
        Ok(true)
    }

    /// Execute one stage and persist its outcome + cost/baseline.
    async fn run_stage_once(
        &self,
        run: &crate::db::RunRow,
        stage: &RunStageRow,
        // The drive's stop flag, shared by its stages (`stop.rs`):
        // `stop_current_stage`/`abort_run` raise it to interrupt everything
        // the run currently has in flight.
        cancel: Arc<std::sync::atomic::AtomicBool>,
        // This stage's share of the remaining run budget (already divided
        // across the batch by the drive). `None` ⇒ unmetered.
        spend_limit: Option<f64>,
        // The First build boundary this drive segment proved (#1318): the
        // stage runs inside it, ships nothing, and gets no MCP server and
        // no peer consultation.
        first_build: Option<&Arc<first_build::Session>>,
    ) -> AppResult<(StageStatus, Option<ReviewVerdict>)> {
        let substrate = match AgentSubstrate::from_db(&stage.substrate) {
            Some(s) => s,
            None => {
                self.db.lock().fail_run_stage(
                    &stage.id,
                    &format!("unknown substrate '{}'", stage.substrate),
                )?;
                self.record_halt(&run.id, &stage.id, &format!("unknown substrate '{}'", stage.substrate));
                return Ok((StageStatus::Failed, None));
            }
        };
        // Bind the lookup so the guard drops before the match arms run — a
        // match scrutinee's temporary lives for the whole match, and the
        // error arms re-lock (`fail_run_stage`), which would deadlock the
        // drive task on this non-reentrant mutex.
        let role_lookup = self.db.lock().get_role(&stage.role);
        let role_def = match role_lookup {
            Ok(Some(rd)) => rd,
            Ok(None) => {
                let msg = format!("unknown role '{}'", stage.role);
                let _ = self.db.lock().fail_run_stage(&stage.id, &msg);
                self.record_halt(&run.id, &stage.id, &msg);
                return Ok((StageStatus::Failed, None));
            }
            Err(_) => {
                let msg = format!("could not resolve role '{}'", stage.role);
                let _ = self.db.lock().fail_run_stage(&stage.id, &msg);
                self.record_halt(&run.id, &stage.id, &msg);
                return Ok((StageStatus::Failed, None));
            }
        };
        let drop_deferred = self.db.lock().get_stage_drop_deferred(&stage.id)?;
        let account_switch = self.db.lock().get_stage_account_switch(&stage.id)?;
        // An organization's lock or cap on Claude Code's effort (#1502): the
        // stage runs at, and records, the level Claude Code really uses, which
        // is what the estimate keys its history on.
        let managed_effort = if stage.substrate == "cli" {
            tokio::task::spawn_blocking(crate::agent_adapter::read_managed_effort).await.unwrap_or_default()
        } else {
            crate::agent_adapter::ManagedEffort::default()
        };
        let cli_version = crate::agent_adapter::claude_cli_version_cached().and_then(|v| v.version);
        // The level the stage itself states: one an organization's lock or cap
        // wrote into `effort` on an earlier attempt isn't it. In a run from
        // before it was kept, `effort` is all there is.
        let stated_effort = {
            let db = self.db.lock();
            let known = db.stated_effort(&stage.id)?;
            let stated = known.unwrap_or(stage.effort);
            // Whether this attempt leaves its effort to Claude Code (#1895),
            // beside that effort, so like is compared with like. Not recorded
            // when it hangs on a level that may be the organization's.
            let left = |stated| attempt_runs_at_claude_default_effort(stage, stated);
            let sure = known.is_some() || left(stated) == left(None);
            db.set_run_stage_effort_default(&stage.id, sure.then(|| left(stated)))?;
            stated
        };
        let base_effort = managed_stage_effort(&stage.substrate, &stage.agent_model, stated_effort, &managed_effort, cli_version.as_deref());
        if base_effort != stage.effort {
            self.db.lock().set_run_stage_effort(&stage.id, base_effort)?;
        }
        let spec = StageSpec {
            position: stage.position,
            role: stage.role.clone(),
            // Escalation resolves at spec-build time: once this stage has
            // escalated (sticky flag), it runs at the strong tier — the
            // escalate model (falling back to the base if only effort was
            // bumped) and the escalate effort (falling back to the base
            // effort). The base fields are preserved on the row for history.
            agent_model: if stage.escalated {
                stage.escalate_model.clone().unwrap_or_else(|| stage.agent_model.clone())
            } else {
                stage.agent_model.clone()
            },
            effort: if stage.escalated {
                managed_stage_effort(
                    &stage.substrate,
                    Self::effective_model(stage),
                    stage.escalate_effort.or(stated_effort),
                    &managed_effort,
                    cli_version.as_deref(),
                )
            } else {
                base_effort
            },
            substrate,
            checkpoint: stage.checkpoint,
            feedback: stage.feedback.clone(),
            loop_target: stage.loop_target_position,
            loop_max: stage.loop_max_iterations,
            loop_mode: stage.loop_mode.as_deref().and_then(crate::orchestrator::types::LoopMode::from_db),
            loop_iterations: stage.loop_iterations,
            max_iterations: stage.max_iterations,
            tools: stage.tools.clone(),
            instructions: stage.instructions.clone(),
            resume_session: if stage.resume_pending { stage.session_id.clone() } else { None },
            drop_deferred_call: stage.resume_pending && drop_deferred,
            allow_account_switch: stage.resume_pending && account_switch,
            // A resumed Codex session reports its running total; the runner
            // subtracts what it had reported by the end of its last run.
            resume_baseline: match (&stage.session_id, stage.resume_pending) {
                (Some(sid), true) if Self::is_codex_cli(stage) => self.db.lock().get_stage_session_usage(&stage.id, sid)?,
                _ => None,
            },
            // Recorded from the stage row by whichever action set
            // resume_pending (Resume or an answered block) — not read from
            // the iteration history, whose latest entry need not be this
            // session's (a blocked attempt is never archived).
            resume_prior_cost_usd: if stage.resume_pending {
                self.db.lock().get_stage_resume_prior_cost(&stage.id)?
            } else {
                0.0
            },
            // Recorded the same way: the reset that follows a Resume or an
            // answer forgets the stage's context reading.
            resume_context_tokens: if stage.resume_pending {
                self.db.lock().get_stage_resume_context(&stage.id)?
            } else {
                None
            },
            blocked_transcript: stage.blocked_transcript.clone(),
            stage_id: stage.id.clone(),
            role_prompt: role_def.prompt_body,
            role_environment: role_def.environment,
            artifact_kind: role_def.artifact_kind,
        };

        // Clear resume_pending once the run starts so a second re-run is always fresh.
        let resuming = stage.resume_pending;
        // Whether this start continues the stage's own session: a CLI resume,
        // or the conversation an API stage parked with (one that can't be
        // read starts over: `ApiRunner`).
        let continues = spec.resume_session.is_some()
            || (stage.substrate == "api"
                && stage.blocked_transcript.as_deref().is_some_and(|t| serde_json::from_str::<agentic::BlockedTranscript>(t).is_ok()));
        if stage.resume_pending {
            self.db.lock().set_stage_resume_pending(&stage.id, false)?;
        } else {
            // A fresh start: the baseline and reading kept for an earlier
            // resume are another session's. A Resume after this attempt ran
            // nothing must not take them for its own (#1918).
            self.db.lock().forget_stage_resume_baseline(&stage.id)?;
        }
        // A fresh CLI start supersedes the session an earlier attempt left,
        // which never got this attempt's notes (a review's findings, say):
        // stopped or quit before this one reports its own, a Resume must not
        // continue that one (#1975).
        if stage.substrate == "cli" && spec.resume_session.is_none() && stage.session_id.is_some() {
            self.db.lock().set_stage_session(&stage.id, None)?;
        }
        // The same for a dropped deferred call: only this run drops it.
        if drop_deferred {
            self.db.lock().set_stage_drop_deferred(&stage.id, false)?;
        }
        // And for continuing on this account: only this run continues it.
        if account_switch {
            self.db.lock().set_stage_account_switch(&stage.id, false)?;
        }
        // Consume-once: the ask_director transcript feeds exactly the run it
        // was answered for — any later re-run starts fresh.
        if stage.blocked_transcript.is_some() {
            self.db.lock().set_stage_blocked_transcript(&stage.id, None)?;
        }

        // Input dossier = the freshest artifact of each kind from earlier stages.
        // A resuming CLI stage discards the input for its resumed session, but
        // still captures it: when `codex exec resume` fails, or a Claude
        // `--resume` comes back on an empty conversation, the runner falls back
        // to a fresh run, which needs the full dossier.
        let fresh_input = !resuming || stage.substrate == "cli";
        let mut input = self.assemble_stage_input(run, stage.position, fresh_input)?;
        // Collision radar, phase 2 (#732): a code-writing stage (its artifact
        // is the worktree diff — implement, fix) hears which other live
        // workspaces of the project change the same files, so it keeps clear
        // of them. Skipped when the dossier is built without the live diff.
        if fresh_input
            && matches!(spec.artifact_kind, ArtifactKind::Diff)
            && matches!(spec.role_environment, crate::orchestrator::types::RoleEnvironment::Worktree)
        {
            input.concurrent_work = self.concurrent_work_note(run);
        }
        // Other stages writing beside this one, when it can write too
        // (#1944): only a marked stage's batch has them. The note goes with
        // a session that is resumed too: it may have run alone before.
        let runs_as_reader = self.stage_is_read_only(stage);
        let sharing = match runs_as_reader {
            true => Vec::new(),
            false => parallel::beside(&stage.co_writers),
        };
        input.side_by_side = (!sharing.is_empty()).then(|| parallel::prompt_note(&sharing));
        // A review stage follows the repo's REVIEW.md from the default branch
        // (#1361), never the worktree's copy the crew may have edited.
        let rubric = self.review_rubric_for(run, &stage.role);
        input.review_rubric = rubric.as_ref().map(|r| r.prompt_section());

        // Peers for the `ask_stage` consultation channel: completed upstream
        // stages (same ancestry rule as the dossier) with their archived
        // artifact + journal digest and the model that did the work — the
        // asking stage consults that model, not just its paper trail.
        // API-substrate only: CliRunner never reads `ctx.peers`, and building
        // the digests is O(prior stages) of journal reads per stage start.
        let peers: Vec<crate::orchestrator::agentic::PeerStage> = if first_build.is_some() || !matches!(spec.substrate, AgentSubstrate::Api) {
            Vec::new()
        } else {
            let all = self.db.lock().list_run_stages(&run.id)?;
            let authored = all.iter().any(|s| !s.parents.is_empty());
            let anc = if authored { Some(ancestors_of(&all, stage.position)) } else { None };
            all.iter()
                .filter(|s| {
                    s.status == "done"
                        && match &anc {
                            Some(a) => a.contains(&s.position),
                            None => s.position < stage.position,
                        }
                })
                .filter_map(|s| {
                    let artifact_text = s
                        .artifact
                        .as_deref()
                        .and_then(|j| serde_json::from_str::<StageArtifact>(j).ok())
                        .map(|a| a.text)
                        .unwrap_or_default();
                    let journal_digest = self
                        .salvage_journal_text(&s.id)
                        .map(|t| crate::orchestrator::runner::cap_to(&t, 6_000))
                        .unwrap_or_default();
                    if artifact_text.trim().is_empty() && journal_digest.trim().is_empty() {
                        return None;
                    }
                    let model = if s.escalated {
                        s.escalate_model.clone().unwrap_or_else(|| s.agent_model.clone())
                    } else {
                        s.agent_model.clone()
                    };
                    Some(crate::orchestrator::agentic::PeerStage {
                        position: s.position,
                        role: s.role.clone(),
                        model,
                        artifact_text: crate::orchestrator::runner::cap_to(&artifact_text, 8_000),
                        journal_digest,
                    })
                })
                .collect()
        };

        self.db.lock().set_run_stage_status(&stage.id, "running")?;
        // That forgot the last attempt's context reading (#895): tell the app,
        // so its newest reading for the stage is "none", not the old one.
        self.events.emit(
            crate::orchestrator::live::RUN_CONTEXT_EVENT,
            serde_json::json!({ "runId": run.id, "stageId": stage.id, "contextTokens": null, "contextWindow": null }),
        );
        // Reset any prior live log for this stage (re-runs reuse the same id).
        // The stored marker keeps whether the session goes on, for the
        // stage's evidence (#1483), and whether the worktree changed while
        // it waited (#1921).
        let worktree = self.worktree_since_park(run, &stage.id, continues).await;
        self.events.emit(
            crate::orchestrator::live::RUN_LOG_EVENT,
            serde_json::json!({ "runId": run.id, "stageId": stage.id, "reset": true, "resumed": continues, "worktree": worktree }),
        );
        self.emit_run_update(&run.id);

        // Snapshot the worktree NOW so a later Discard reverts only this stage's
        // edits. Best-effort & forensic: a capture failure never blocks the run,
        // and leaves no baseline: an earlier attempt's predates work done since.
        // `head_before` feeds the mid-pipeline commit detector below.
        let mut head_before: Option<String> = None;
        if let Ok(ws) = self.workspace_path(run) {
            head_before = crate::git_ops::head_sha(&ws);
            let baseline = crate::orchestrator::git_baseline::capture_baseline(&ws).unwrap_or_else(|e| {
                tracing::warn!(stage_id = %stage.id, "baseline capture failed: {e}");
                None
            });
            let _ = self.db.lock().set_stage_baseline(&stage.id, baseline.as_deref());
        }

        // A custom read-only role whose saved allowlist grants write tools:
        // they are removed (`read_only::read_only_api_tools`, and the CLI
        // denies its own write tools), so say so instead of silently
        // ignoring what the author saved.
        let stage_read_only = crate::orchestrator::read_only::role_is_read_only(&spec.artifact_kind, spec.role_environment);
        if let Some(note) = crate::orchestrator::read_only::stripped_write_tools_notice(stage_read_only, spec.tools.as_deref()) {
            self.journal_notice(&run.id, &stage.id, &note);
        }
        if !sharing.is_empty() {
            self.journal_notice(&run.id, &stage.id, &parallel::start_notice(&sharing));
        }
        // The rules' ref and commit go on the stage's record with its verdict.
        if let Some(r) = &rubric {
            self.journal_notice(&run.id, &stage.id, &r.journal_line());
        }

        // Build the context and run the agent. ANY hard error here (missing worktree,
        // unresolved provider, unavailable CLI substrate) is converted into a failed
        // stage so the run converges to a clean paused/recoverable state instead of
        // stranding the stage in "running".
        let run_result: AppResult<StageOutcome> = async {
            let workspace_path = self.workspace_path(run)?;
            // Re-derive the mission's isolation from the DB every stage (no cached
            // cross-process state — the detached worker gets it too). What the
            // run is held to comes from the run (#2155): a First build ships
            // nothing (#1318), and so does a Routine's run in a mission that
            // reports instead of delivering, or is confined read-only in a
            // read-only one. A run a person started is held to neither.
            let (mission, git_isolation, held) = {
                let db = self.db.lock();
                let mission = db.active_mission_for_workspace(&run.workspace_id)?;
                let git_isolation = crate::orchestrator::launch::run_git_isolation(&db, run, mission.as_ref())?;
                (mission, git_isolation, crate::orchestrator::launch::run_ships_nothing(&db, run)?)
            };
            let ships_nothing = first_build.is_some() || held;
            // A First build runs API stages only, each on the tools bound to
            // the proven boundary. (A drive test's stand-in proof has none.)
            let first_build_tools = match first_build {
                Some(session) => {
                    if !matches!(spec.substrate, AgentSubstrate::Api) {
                        return Err(AppError::Other("A first build runs API stages only.".into()));
                    }
                    if session.tools.is_none() && !cfg!(test) {
                        return Err(AppError::Other("The first-build boundary has no tools bound to its proof.".into()));
                    }
                    session.tools.clone()
                }
                None => None,
            };
            // Every stage is checked again right before it launches (#1275):
            // the drive's own check ran when it started, and a pending stage
            // can be edited since (a model that runs on Codex).
            if ships_nothing {
                let role = self.db.lock().get_role(&stage.role);
                if let Some(why) = crate::orchestrator::launch::ship_nothing_stage_refusal(stage, &role) {
                    return Err(AppError::Other(why));
                }
            }
            // What the run keeps off, since the user's own Claude Code
            // settings had it off when it began (#1822). A stage that can't
            // keep it off stops, unless it is approved by now.
            let pinned_off = self.db.lock().run_pinned_off(&run.id)?;
            if matches!(spec.substrate, AgentSubstrate::Cli) && cli_runner::dialect_for_model(&spec.agent_model) == cli_runner::CliDialect::Claude {
                let refused = crate::orchestrator::launch::refuse_what_came_back(
                    &self.db, &self.switches, run, pinned_off, ships_nothing, &workspace_path,
                );
                if let Some(why) = refused.await? {
                    return Ok(cli_runner::failed_stage(&why));
                }
            }
            let exec_choice = mission
                .map(|m| m.exec_isolation)
                .unwrap_or_else(|| "none".to_string());
            let ws_str = workspace_path.to_string_lossy().into_owned();
            let crate::orchestrator::sandbox::StageIsolation { exec_isolation, exec_choice, allowed_write_roots } =
                crate::orchestrator::sandbox::stage_isolation(&git_isolation, &exec_choice, &ws_str);
            // Resolve the brief's `/slug` references against THIS worktree, at
            // the moment the stage starts — a skill added (or edited) since the
            // run was created is picked up, and a run whose worktree has no
            // such skill simply carries none.
            // The brief is the director's channel, but a role can name a skill
            // in its own prompt or per-stage instructions too — that role then
            // carries the skill into every run it takes part in.
            let mut reference_text = run.task.clone();
            reference_text.push('\n');
            reference_text.push_str(&spec.role_prompt);
            if let Some(extra) = spec.instructions.as_deref() {
                reference_text.push('\n');
                reference_text.push_str(extra);
            }
            let skills = crate::skills::referenced_skills(&workspace_path, &reference_text);
            // The MCP servers the stage chose (#1134), on an API stage the app
            // drives, started from the Settings configs pinned when the run
            // was created. A read-only role or run gets only read-only
            // tools. A Routine's run is known by the `routine_id` stamped at
            // dispatch, which outlives the Routine and its later fires.
            let mcp_servers = self.db.lock().get_stage_mcp_servers(&stage.id)?;
            let mcp = if mcp_servers.is_empty() || first_build.is_some() {
                None
            } else {
                let routine = self.db.lock().run_routine_id(&run.id)?.is_some();
                match mcp_skip_reason(matches!(spec.substrate, AgentSubstrate::Api), self.headless, routine) {
                    Some(why) => {
                        self.journal_notice(&run.id, &stage.id, why);
                        None
                    }
                    None => match &self.mcp {
                        Some(registry) => Some(crate::orchestrator::runner::StageMcp {
                            registry: Arc::clone(registry),
                            servers: mcp_servers,
                            pinned: Arc::new(self.db.lock().get_stage_mcp_pinned(&stage.id)?),
                            // A run that ships nothing offers only read-only MCP
                            // tools too (#1275).
                            // So does a stage that runs as a reader because its
                            // servers' tools were all marked read-only (#1956):
                            // a server that lists a writing tool since can't
                            // write beside a writer.
                            read_only: stage_read_only || git_isolation == "readonly" || ships_nothing || runs_as_reader,
                        }),
                        None => None,
                    },
                }
            };
            let skill_shell_off = self.db.lock().workspace_skill_shell_off(&run.workspace_id).unwrap_or(false);
            // Stages that run commands side by side each get their own part
            // of the workspace's ports, or both would serve on its first one.
            let ahead = sharing.iter().filter(|c| c.position < stage.position).count();
            let ports = crate::workspace_ports::ensure(&self.db.lock(), &run.workspace_id)
                .map(|block| block.share(ahead, sharing.len() + 1));
            let ctx = StageContext {
                workspace_path,
                task: run.task.clone(),
                client: self.client.clone(),
                events: Arc::clone(&self.events),
                run_id: run.id.clone(),
                stage_id: stage.id.clone(),
                cancel,
                exec_isolation,
                exec_choice,
                allowed_write_roots,
                skills,
                spend_limit,
                peers,
                quiet_claude_code: crate::settings::quiet_claude_code(),
                mcp,
                skill_shell_off,
                pinned_off,
                ships_nothing,
                first_build: first_build_tools,
                ports,
            };
            // A detached run's Stop, ahead of the worker's next poll: the
            // runner checks the flag before it starts the stage's CLI, its MCP
            // servers or its first request.
            self.stop_raised(&run.id, &ctx.cancel);
            match &self.test_runner {
                Some(r) => r.run(&spec, &input, &ctx).await,
                None => self.runner_for(&spec.substrate).run(&spec, &input, &ctx).await,
            }
        }
        .await;

        // Mid-pipeline commit detector: a WORKTREE stage that moved HEAD
        // ignored the never-commit contract. The committed work is still
        // carried into the run diff (see `full_worktree_diff`), but say so in
        // the journal — silently, the baseline/Discard assumptions degrade.
        // Action-environment stages (commit/PR/merge/release) are exempt:
        // moving HEAD is their documented job.
        let worktree_env = matches!(
            spec.role_environment,
            crate::orchestrator::types::RoleEnvironment::Worktree
        );
        if let (true, Some(before), Ok(ws)) = (worktree_env, &head_before, self.workspace_path(run)) {
            if let Some(after) = crate::git_ops::head_sha(&ws) {
                if *before != after {
                    let co = parallel::beside(&stage.co_writers);
                    self.journal_notice(&run.id, &stage.id, &parallel::commit_notice(before, &after, &co));
                }
            }
        }

        let outcome = match run_result {
            Ok(o) => o,
            Err(e) => {
                let err_str = e.to_string();
                self.db.lock().fail_run_stage(&stage.id, &err_str)?;
                // The attempt reported no turns: not an earlier attempt's.
                let _ = self.db.lock().set_run_stage_turns(&stage.id, None);
                self.record_halt(&run.id, &stage.id, &err_str);
                return Ok((StageStatus::Failed, None));
            }
        };

        // A CLI session's reported running total: the next `codex exec resume`
        // of it subtracts this (Codex reports thread-wide usage on resume).
        if let Some(sid) = outcome.session_id.as_deref() {
            self.db.lock().set_stage_session_usage(&stage.id, sid, outcome.cli.session_usage.as_ref())?;
            // Every attempt's session, kept for good: the transcript ingestor
            // skips it — this stage's `direct` row already meters it (#861).
            self.db.lock().record_direct_cli_session(&stage.id, sid)?;
            // A transcript pass that ran while the stage did already metered
            // part of this session as RUN rows; the stage's `direct` row is
            // about to count it all. Drop them now, not at the next pass, so
            // the budget, Talk and AI-review gates never see it twice (#863).
            // It stats and re-reads transcript files, so it runs on the
            // blocking pool, not on this tokio worker (#890).
            let (db, root, session) = (Arc::clone(&self.db), self.transcripts_root.clone(), sid.to_string());
            match tokio::task::spawn_blocking(move || crate::transcripts::drop_direct_session(&db, &root, &session)).await {
                Ok(Ok(n)) if n > 0 => tracing::info!(stage_id = %stage.id, removed = n, "dropped RUN rows already ingested from the stage's session"),
                Ok(Ok(_)) => {}
                Ok(Err(e)) => tracing::warn!(stage_id = %stage.id, error = %e, "direct-session transcript cleanup failed"),
                Err(e) => tracing::warn!(stage_id = %stage.id, error = %e, "direct-session transcript cleanup task failed"),
            }
        }
        // The model this attempt actually ran on (Claude Code's settings can
        // pick another than `--model`), recorded before any completion below
        // so the spend ledger attributes and prices it to what ran. `None`
        // clears an earlier attempt's.
        self.db.lock().set_run_stage_ran_model(&stage.id, outcome.cli.ran_model.as_deref())?;
        // An API stage's inference geography, for its DIRECT row (the
        // re-pricer applies it). `None` clears an earlier attempt's.
        self.db.lock().set_run_stage_inference_geo(&stage.id, outcome.cli.inference_geo.as_deref())?;
        // An API stage's requests with no price that its figures leave out:
        // each its own $0 unpriced DIRECT row, carrying its geo.
        if !outcome.cli.unpriced_rows.is_empty() {
            self.db.lock().record_direct_unpriced(&stage.id, &outcome.cli.unpriced_rows)?;
        }
        // Its `ask_stage` answers with no price: on the peer's model.
        if !outcome.cli.peer_unpriced_rows.is_empty() {
            self.db.lock().record_direct_peer_unpriced(&stage.id, &outcome.cli.peer_unpriced_rows)?;
        }
        // The tool calls Claude Code refused (journaled by the runner): the
        // stage reads "N tool calls refused". `0` clears an earlier attempt's.
        self.db.lock().set_run_stage_refused_calls(
            &stage.id,
            crate::orchestrator::cli_runner::refused_total(&outcome.cli.refused_calls),
        )?;
        // The turns the attempt used (an API stage's rounds, Claude Code's
        // `num_turns`), for every run; evals read them. `None` stores NULL
        // and clears an earlier attempt's.
        self.db.lock().set_run_stage_turns(&stage.id, outcome.cli.turns)?;
        // The checks the stage's session ran and the claims of its artifact
        // they don't back (#1483), from its own journal. `None` clears an
        // earlier attempt's. Never fails the stage.
        let rows = self.db.lock().list_stage_log(&stage.id).unwrap_or_default();
        let entries = crate::orchestrator::evidence::current_attempt(&rows);
        let evidence = crate::orchestrator::evidence::from_journal(&entries, &outcome.artifact.kind, &outcome.artifact.text);
        // The worktree as it stops, which a start that continues the session
        // compares with (#1921). Only for a pass that an edit would outdate:
        // on a large repository a snapshot takes seconds.
        if evidence.holds_a_pass() {
            self.keep_parked_snapshot(run, &stage.id).await;
        }
        let evidence = (!evidence.is_empty()).then(|| serde_json::to_string(&evidence).ok()).flatten();
        let _ = self.db.lock().set_run_stage_evidence(&stage.id, evidence.as_deref());
        // Part of the spend is unknown even if the stage finished (a failed
        // Codex resume before its fresh fallback) — flag it like an error
        // that carries the marker (that path flags and journals it itself).
        // A usage drift already journaled its own reason: flag, don't repeat.
        if outcome.cli.usage_unreported
            && !outcome.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_usage_unreported)
        {
            self.db.lock().set_run_stage_usage_unreported(&stage.id)?;
            if !outcome.cli.usage_unreported_journaled {
                self.journal_notice(&run.id, &stage.id, crate::orchestrator::cli_runner::USAGE_UNREPORTED);
            }
        }
        // Claude Code warned it couldn't save the transcript: the runner
        // dropped the session, so the Done branch below clears the stored one
        // and a loop-back starts fresh with a hand-off. Say why — but only of
        // a stage that ended done or parked: a later pass (a plan limit) can
        // still have failed it, and then no loop-back follows.
        if outcome.cli.transcript_not_saved
            && matches!(outcome.status, StageStatus::Done | StageStatus::AwaitingCheckpoint)
        {
            self.journal_notice(&run.id, &stage.id, crate::orchestrator::cli_runner::TRANSCRIPT_NOT_SAVED_LINE);
        }

        // Escape valve: the stage called `ask_director`. Persist its questions
        // and the spend it burned asking, then park it as `awaiting_checkpoint`
        // — the drive pauses the run and fires the SAME "decision" checkpoint a
        // gate uses, so the crew "needs you" notification and the beacon fire
        // for free. Handled before the Done/Failed match: a block is neither.
        if let Some(ask) = &outcome.blocked {
            let json = serde_json::to_string(ask)?;
            // Preserve the asking spend on the row so the meter stays truthful;
            // `answer_blocker` retires it before the re-run.
            self.db.lock().complete_run_stage_with_peers(
                &stage.id,
                "awaiting_checkpoint",
                outcome.input_tokens as i64,
                outcome.output_tokens as i64,
                outcome.cache_read_tokens as i64,
                outcome.cache_creation_tokens as i64,
                outcome.cost_usd,
                None,
                &outcome.peer_spend,
            )?;
            self.db.lock().set_run_stage_blocked(&stage.id, Some(&json))?;
            // Persist the conversation so the answered re-run CONTINUES it
            // (D18) — the exploration that produced the question is not
            // re-paid. Best-effort: without it, the re-run falls back to a
            // fresh start with the answers as feedback.
            if let Some(t) = outcome.blocked_transcript.as_deref() {
                if let Err(e) = self.db.lock().set_stage_blocked_transcript(&stage.id, Some(t)) {
                    tracing::warn!(stage_id = %stage.id, "blocked transcript persist failed: {e}");
                }
            }
            // A CLI question-block carries the session id of the run that
            // asked — persist it so the answered re-run `--resume`s that
            // session (the CLI's own continuation channel) instead of
            // re-paying the whole exploration.
            // One whose transcript wasn't saved clears the stored session
            // too, so the answered re-run starts fresh, not on an older one.
            if outcome.session_id.is_some() || outcome.cli.transcript_not_saved {
                self.db.lock().set_stage_session(&stage.id, outcome.session_id.as_deref())?;
            }
            self.recompute_run_cost(&run.id)?;
            return Ok((StageStatus::AwaitingCheckpoint, None));
        }

        match outcome.status {
            StageStatus::Done => {
                // Always persist on Done: Some updates to the new session, None
                // clears any stale one (a completed stage is never resumed).
                self.db.lock().set_stage_session(&stage.id, outcome.session_id.as_deref())?;
                let verdict = outcome.verdict.clone();
                let artifact_json = serde_json::to_string(&outcome.artifact)?;
                self.db.lock().complete_run_stage_with_peers(
                    &stage.id,
                    "done",
                    outcome.input_tokens as i64,
                    outcome.output_tokens as i64,
                    outcome.cache_read_tokens as i64,
                    outcome.cache_creation_tokens as i64,
                    outcome.cost_usd,
                    Some(&artifact_json),
                    &outcome.peer_spend,
                )?;
                // Snapshot only code-bearing artifacts: snapshotting every
                // stage would duplicate the cumulative diff (up to 512KB) onto
                // plan/review rows that produced no code.
                if outcome.artifact.refs_worktree {
                    self.capture_stage_diff_snapshot(run, &stage.id);
                }
                self.recompute_run_cost(&run.id)?;
                // Past the wall: a fresh allowance of automatic plan resumes.
                self.db.lock().reset_plan_resume_count(&run.id)?;
                Ok((StageStatus::Done, verdict))
            }
            _ => {
                // Persist session_id when Some: on a normal failure with a session
                // we want to keep it so the user can Resume. When None (e.g. an
                // idle/cancel stop that produced no session) we leave the existing
                // id intact — it may still be valid for a future Resume.
                // A resume refused because the session began on another
                // Claude account (#1530) keeps the session it refused: it is
                // alive, and Continue on this account resumes exactly it.
                let switch_refused = outcome
                    .error
                    .as_deref()
                    .is_some_and(crate::orchestrator::cli_runner::is_account_switch_refused);
                if outcome.session_id.is_some() && !switch_refused {
                    self.db.lock().set_stage_session(&stage.id, outcome.session_id.as_deref())?;
                }
                // Read before outcome.error is (partially) moved below.
                let outcome_no_new_session = outcome.session_id.is_none();
                let err = outcome.error.unwrap_or_else(|| "stage failed".into());
                // A Claude stage that finished but could not save its session
                // keeps its artifact (Review and Approve use the real result),
                // and drops the session: its transcript was never written, so
                // a Resume must start fresh instead of `--resume`-ing it. One
                // that had answered before it was stopped or a later turn broke
                // keeps both (#1820).
                let session_not_saved = crate::orchestrator::cli_runner::is_session_not_saved(&err);
                let kept_artifact = if (session_not_saved || outcome.cli.keeps_answer) && !outcome.artifact.text.trim().is_empty() {
                    Some(serde_json::to_string(&outcome.artifact)?)
                } else {
                    None
                };
                if session_not_saved {
                    self.db.lock().set_stage_session(&stage.id, None)?;
                }
                // A Codex stage stopped before it reported usage, or a stopped
                // stage with streamed usage it can't price (a subagent model or
                // fast mode with no price): that cost is unknown, never $0 —
                // flag it for the ledger and say why once.
                if let Some(line) = crate::orchestrator::cli_runner::usage_unreported_line(&err) {
                    self.db.lock().set_run_stage_usage_unreported(&stage.id)?;
                    self.journal_notice(&run.id, &stage.id, line);
                }
                // Persist whatever usage the failed attempt burned (e.g. an
                // iteration-capped agentic loop) so run cost stays truthful,
                // then mark the failure. Reset-on-rerun retires it as usual.
                if outcome.cost_usd > 0.0
                    || outcome.input_tokens > 0
                    || outcome.output_tokens > 0
                    || kept_artifact.is_some()
                {
                    self.db.lock().complete_run_stage_with_peers(
                        &stage.id,
                        "failed",
                        outcome.input_tokens as i64,
                        outcome.output_tokens as i64,
                        outcome.cache_read_tokens as i64,
                        outcome.cache_creation_tokens as i64,
                        outcome.cost_usd,
                        kept_artifact.as_deref(),
                        &outcome.peer_spend,
                    )?;
                    self.recompute_run_cost(&run.id)?;
                }
                self.db.lock().fail_run_stage(&stage.id, &err)?;
                self.record_halt(&run.id, &stage.id, &err);
                // A Claude plan limit parks the run until the window resets
                // (the stage keeps its spend and session for the Resume).
                if let Some(limit) = outcome.cli.plan_limit.as_ref() {
                    self.park_for_plan(&run.id, &stage.id, limit)?;
                }
                // An expired Claude sign-in parks the run for the director
                // (#1501): Routines hold their fires until a sign-in check
                // passes, and the journal says nothing ran on another sign-in.
                if crate::orchestrator::cli_runner::is_sign_in_expired(&err) {
                    self.park_for_sign_in(&run.id, &stage.id);
                }
                // A Claude Code budget stop parks with the budget gate's own
                // notice; its session (persisted above) lets Resume continue.
                if crate::orchestrator::cli_runner::is_budget_stop(&err) {
                    let fresh_run = self.db.lock().get_run(&run.id)?;
                    if let Some(r) = fresh_run {
                        self.journal_notice(&run.id, &stage.id, &format!(
                            "budget reached — {} of {} spent",
                            crate::token_engine::format_usd(r.cost_usd),
                            crate::token_engine::format_usd(r.budget_usd.unwrap_or(0.0))
                        ));
                    }
                }
                // An unfinished failure (turn cap, budget stop, cancel) carries
                // its conversation — persist it so a director Resume CONTINUES
                // the work instead of starting over (the API-substrate analogue
                // of the CLI's `--resume`). Best-effort: without it, Resume
                // falls back to a fresh attempt.
                if let Some(t) = outcome.blocked_transcript.as_deref() {
                    if let Err(e) = self.db.lock().set_stage_blocked_transcript(&stage.id, Some(t)) {
                        tracing::warn!(stage_id = %stage.id, "failed-stage transcript persist failed: {e}");
                    }
                }
                // It parks for the director (#1530), its session kept, and a
                // choice to drop the deferred call (#973) that this resume
                // carried but never got to: the next resume makes it.
                if switch_refused {
                    if stage.resume_pending && drop_deferred {
                        self.db.lock().set_stage_drop_deferred(&stage.id, true)?;
                    }
                    self.journal_notice(&run.id, &stage.id, crate::orchestrator::cli_runner::ACCOUNT_SWITCH_PARK_NOTICE);
                }
                // A resume attempt that produced no new session likely hit a
                // dead/expired session — clear it so the next recovery re-runs
                // fresh instead of looping on `--resume <dead id>`.
                if stage.resume_pending && outcome_no_new_session && !switch_refused {
                    let _ = self.db.lock().set_stage_session(&stage.id, None);
                }
                // A failed stage may still have touched the worktree — keep the
                // evidence (best-effort; empty diffs are skipped internally).
                self.capture_stage_diff_snapshot(run, &stage.id);
                Ok((StageStatus::Failed, None))
            }
        }
    }

    /// Assemble a stage's input dossier: for each artifact kind, the FRESHEST
    /// artifact produced by an earlier stage (later positions supersede earlier
    /// ones of the same kind), in pipeline order — plus a one-line breadcrumb of
    /// the whole run. This is what fixes the one-hop shadowing problem: with
    /// Plan → Plan review → Implement, the implementer now receives BOTH the
    /// refined plan (kind Plan) and the review's verdict (kind Review), instead
    /// of only whatever ran immediately before it. Token cost stays bounded:
    /// one section per kind at most, each capped at render time, and superseded
    /// or looped-over attempts (artifact = NULL after a reset) never ride along.
    fn assemble_stage_input(
        &self,
        run: &crate::db::RunRow,
        position: i64,
        capture_diff: bool,
    ) -> AppResult<StageInput> {
        let run_id = &run.id;
        let stages = self.db.lock().list_run_stages(run_id)?;

        // Which earlier stages feed THIS one? With an authored graph, a stage's
        // working context is its transitive ancestors — the branch that leads
        // to it — so a sibling branch never leaks into its prompt and a join
        // node sees the freshest artifacts from its upstream branches. A legacy
        // run (NO stage records any `parents`) falls back to "every earlier
        // stage", preserving the original linear behavior byte-for-byte.
        //
        // The authored/legacy choice is made once at the RUN level, not per
        // stage: in an authored graph a parentless node is a genuine ENTRY and
        // must feed from nothing, never from "everything before it" — otherwise
        // a second independent root would silently inherit the first root's
        // branch. The breadcrumb below still maps the whole run for orientation.
        let authored = stages.iter().any(|s| !s.parents.is_empty());
        let ancestor_filter: Option<std::collections::HashSet<i64>> =
            if authored { Some(ancestors_of(&stages, position)) } else { None };
        let feeds = |p: i64| match &ancestor_filter {
            Some(set) => set.contains(&p),
            None => p < position,
        };

        // EVERY feeding stage's live artifact becomes a section (an artifact
        // nulled by a reset never rides along). The old shape kept only the
        // freshest per KIND, which silently evicted real information — a
        // security review erased the code review before it, and a join fed by
        // two same-kind branches kept only one. Token cost stays bounded at
        // render time instead: the freshest section of each kind renders at
        // the full cap, older same-kind sections render compact, and a global
        // dossier budget drops compact sections oldest-first when exceeded.
        let mut sections: Vec<InputSection> = Vec::new();
        let mut refs_worktree = false;
        for s in stages.iter().filter(|s| feeds(s.position)) {
            let Some(json) = &s.artifact else { continue };
            let Ok(a) = serde_json::from_str::<StageArtifact>(json) else { continue };
            refs_worktree |= a.refs_worktree;
            if a.text.trim().is_empty() {
                continue;
            }
            sections.push(InputSection {
                kind: a.kind,
                role: s.role.clone(),
                position: s.position,
                text: a.text,
                refs_worktree: a.refs_worktree,
                full_detail: true,
            });
        }
        // `sections` is position-ordered (stages was). Freshest per kind keeps
        // full detail; earlier same-kind sections render compact.
        let mut newest: std::collections::HashMap<&'static str, i64> = std::collections::HashMap::new();
        for sec in &sections {
            let e = newest.entry(sec.kind.as_db()).or_insert(sec.position);
            if sec.position > *e {
                *e = sec.position;
            }
        }
        for sec in &mut sections {
            sec.full_detail = newest[sec.kind.as_db()] == sec.position;
        }
        // Global dossier budget over the RENDERED sizes. Freshest-per-kind
        // sections are never dropped; compact ones go oldest-first.
        const DOSSIER_CAP_CHARS: usize = 60_000;
        let rendered_len = |sec: &InputSection| {
            sec.text.len().min(if sec.full_detail {
                crate::orchestrator::runner::SECTION_CAP_CHARS
            } else {
                crate::orchestrator::runner::COMPACT_SECTION_CAP_CHARS
            })
        };
        let mut total: usize = sections.iter().map(rendered_len).sum();
        while total > DOSSIER_CAP_CHARS {
            let Some(i) = sections.iter().position(|s| !s.full_detail) else { break };
            total -= rendered_len(&sections[i]);
            sections.remove(i);
        }

        // One-line orientation: the full pipeline with statuses, current marked.
        let breadcrumb = stages
            .iter()
            .map(|s| {
                let glyph = if s.position == position {
                    "← current stage"
                } else {
                    match s.status.as_str() {
                        "done" => "done",
                        "failed" => "halted",
                        _ => "ahead",
                    }
                };
                format!("{} ({})", s.role.replace('_', " "), glyph)
            })
            .collect::<Vec<_>>()
            .join(" → ");

        // When earlier stages left real code in the worktree, capture the LIVE
        // diff (staged + unstaged — see full_worktree_diff) so the receiving
        // stage (reviewer, tester, verifier) sees the actual changes — not just
        // the producer's prose summary of them. Best-effort: a capture failure
        // or empty diff degrades to the "inspect with your tools" hint at
        // render time (user_input_for owns emptiness), never blocks the run.
        // Skipped when the caller says so (`capture_diff`); a resuming CLI
        // stage still captures it for its fresh fallback. Deliberate semantics: the worktree is
        // the run's shared blackboard, so in a multi-branch authored graph the
        // diff can include a sibling branch's edits — the same visibility the
        // reviewer always had by inspecting the workspace; the rendered prompt
        // says so (user_input_for).
        let worktree_diff = if refs_worktree && capture_diff {
            self.full_worktree_diff(run)
        } else {
            None
        };

        // Loop memory: what this stage's earlier attempts were and why they
        // were closed — so iteration N stops re-trying what iteration N-1
        // already had rejected (and a reviewer can spot a regression to a
        // finding it already reported).
        let history = stages
            .iter()
            .find(|s| s.position == position)
            .and_then(|s| self.attempt_history_digest(&s.id));

        Ok(StageInput { breadcrumb, sections, refs_worktree, worktree_diff, history, concurrent_work: None, side_by_side: None, review_rubric: None })
    }

    /// The REVIEW.md a `code_review` / `security_review` stage of `run`
    /// follows (#1361). `None` for other roles, when the project turned it
    /// off, or when the default branch has none.
    fn review_rubric_for(&self, run: &crate::db::RunRow, role: &str) -> Option<crate::review_rubric::ReviewRubric> {
        if !matches!(role, "code_review" | "security_review") {
            return None;
        }
        let path = {
            let db = self.db.lock();
            let ws = db.get_workspace(&run.workspace_id).ok()??;
            if db.get_project_review_rubric_off(&ws.project_id).unwrap_or(false) {
                return None;
            }
            db.conn_ref_path(&run.workspace_id).ok()??
        };
        crate::review_rubric::read(std::path::Path::new(&path))
    }

    /// The dossier's concurrent-work line for this run's workspace: one
    /// read-only collision scan of the project's live workspaces (the same
    /// inputs as `project_collisions`). Best-effort: `None` on any lookup
    /// failure, a single live workspace, or no overlap.
    fn concurrent_work_note(&self, run: &crate::db::RunRow) -> Option<String> {
        let (rows, project_path, stacks) = {
            let db = self.db.lock();
            let ws = db.get_workspace(&run.workspace_id).ok()??;
            let rows = db.list_workspaces(&ws.project_id).ok()?;
            let path = db.get_project(&ws.project_id).ok()?.map(|p| p.path);
            let stacks = crate::start_from::stack_branches(&db, &rows);
            (rows, path, stacks)
        };
        if rows.len() < 2 {
            return None;
        }
        let inputs = crate::collisions::scan_inputs(rows, project_path.as_deref(), &stacks);
        let report = crate::collisions::CollisionCache::default().scan(&inputs);
        crate::collisions::concurrent_work_note(&report, &run.workspace_id)
    }

    /// Compact digest of a stage's archived attempts (`stage_iterations`),
    /// oldest→newest, for the re-run prompt: what each attempt was and what
    /// closed it (review feedback / rejection / failure). Bounded: the last
    /// [`HISTORY_MAX_ATTEMPTS`] attempts, each field snipped. `None` when the
    /// stage has no archived attempts (the common first run).
    fn attempt_history_digest(&self, stage_id: &str) -> Option<String> {
        const HISTORY_MAX_ATTEMPTS: usize = 5;
        const FEEDBACK_SNIP: usize = 700;
        const ERROR_SNIP: usize = 300;
        let snip = |s: &str, max: usize| -> String {
            let t = s.trim();
            let cut = crate::chat_engine::truncate_char_safe(t, max);
            if cut.len() < t.len() { format!("{cut}…") } else { cut.to_string() }
        };
        let iters = self.db.lock().list_stage_iterations(stage_id).ok()?;
        if iters.is_empty() {
            return None;
        }
        let total = iters.len();
        let skip = total.saturating_sub(HISTORY_MAX_ATTEMPTS);
        let mut lines: Vec<String> = Vec::new();
        if skip > 0 {
            lines.push(format!("(showing the last {HISTORY_MAX_ATTEMPTS} of {total} attempts)"));
        }
        for it in iters.iter().skip(skip) {
            let mut line = format!("Attempt {} ({}, {})", it.iteration, it.agent_model, it.status);
            if let Some(fb) = it
                .closing_feedback
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                line.push_str(&format!(" — closed with feedback: {}", snip(fb, FEEDBACK_SNIP)));
            } else if let Some(err) = it.error.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                line.push_str(&format!(" — failed: {}", snip(err, ERROR_SNIP)));
            } else if let Some(text) = it
                .artifact
                .as_deref()
                .and_then(|j| serde_json::from_str::<StageArtifact>(j).ok())
                .map(|a| a.text)
                .filter(|t| !t.trim().is_empty())
            {
                line.push_str(&format!(" — produced: {}", snip(&text, ERROR_SNIP)));
            }
            lines.push(line);
        }
        Some(lines.join("\n"))
    }

    /// Sum stage costs; recompute the baseline by re-pricing each stage's tokens
    /// at the reference model; persist + emit.
    fn recompute_run_cost(&self, run_id: &str) -> AppResult<()> {
        let stages = self.db.lock().list_run_stages(run_id)?;
        let run = self
            .db
            .lock()
            .get_run(run_id)?
            .ok_or_else(|| AppError::Other("run vanished".into()))?;
        let reference = run
            .reference_model
            .clone()
            .or_else(crate::orchestrator::cost::pick_reference_model);
        // Resolve the reference model's prices ONCE (a single ProviderRouter load)
        // and price every stage's baseline arithmetically — the previous per-stage
        // `baseline_cost` call would now trigger a router load (and providers.json
        // write-back) on every iteration.
        let ref_prices = reference
            .as_deref()
            .and_then(crate::token_engine::prices_for);
        let (retired_cost, retired_in, retired_out) = self.db.lock().get_retired_cost(run_id)?;
        let mut cost = retired_cost;
        let mut baseline = 0.0;
        if let Some(p) = &ref_prices {
            baseline += p.cost(retired_in as u64, retired_out as u64, 0, 0);
        }
        // A stage that burned tokens at $0 has no cost to save against: an
        // unpriced model billed $0 only because its price is unknown, and an
        // old run recomputed today may predate the unpriced marker. Either
        // way, re-pricing its tokens at the reference model would report the
        // whole stage as saved — so it stays out of the baseline. (Retired
        // attempts at $0 are already kept out of the retired counters.)
        for s in &stages {
            cost += s.cost_usd;
            if s.cost_usd == 0.0 && s.input_tokens + s.output_tokens > 0 {
                continue;
            }
            if let Some(p) = &ref_prices {
                baseline += p.cost(s.input_tokens as u64, s.output_tokens as u64, 0, 0);
            }
        }
        // If the reference model is unknown/unpriced, baseline = cost (savings $0,
        // shown honestly rather than inventing a discount).
        if ref_prices.is_none() || baseline < cost {
            baseline = cost;
        }
        self.db.lock().set_run_cost(run_id, cost, baseline)?;
        self.emit_cost(run_id, cost, baseline);
        Ok(())
    }

    /// Drive the run from its first non-done stage until it pauses, completes,
    /// or aborts. Returns the resulting run status.
    pub async fn run_to_pause(&self, run_id: &str) -> AppResult<RunStatus> {
        self.run_to_pause_with(run_id, false).await
    }

    /// Drive ONE segment — public entry point for `octopush-run-worker`. Same
    /// claim + drive as `run_to_pause`, with the budget-override knob the
    /// checkpoint-approval path needs (a detached resolve passes it through
    /// the worker's CLI instead of a function argument).
    pub async fn drive_segment(&self, run_id: &str, skip_budget_once: bool) -> AppResult<RunStatus> {
        self.run_to_pause_with(run_id, skip_budget_once).await
    }

    /// `skip_budget_once` lets the FIRST pending stage of this drive start past
    /// the budget gate — set only when the user just approved a budget pause
    /// (conscious override). The gate re-arms for every following stage.
    async fn run_to_pause_with(&self, run_id: &str, skip_budget_once: bool) -> AppResult<RunStatus> {
        let _guard = self.claim_active(run_id, "run is already executing")?;
        self.drive_inner(run_id, skip_budget_once).await
    }

    /// Park a pending stage behind a checkpoint because spend reached the run
    /// budget: stage → awaiting_checkpoint, run → paused, a notice in the
    /// stage's journal, and the checkpoint event.
    fn pause_for_budget(&self, run_id: &str, stage_id: &str, cost: f64, budget: f64) -> AppResult<()> {
        self.db.lock().set_run_stage_status(stage_id, "awaiting_checkpoint")?;
        self.db.lock().set_run_status(run_id, "paused", false)?;
        self.events.emit(
            crate::orchestrator::live::RUN_LOG_EVENT,
            serde_json::json!({
                "runId": run_id,
                "stageId": stage_id,
                "entry": {
                    "kind": "notice",
                    "text": format!(
                        "budget reached — {} of {} spent",
                        crate::token_engine::format_usd(cost),
                        crate::token_engine::format_usd(budget)
                    ),
                },
            }),
        );
        self.emit_run_update(run_id);
        self.emit_checkpoint(run_id, stage_id, "decision");
        Ok(())
    }

    /// Park the next pending stage because a global/project/workspace USD budget
    /// (not the run's own cap) is exhausted — same mechanism as `pause_for_budget`
    /// so the existing approve/override path releases it. `scope` is a human label
    /// like "workspace daily".
    fn pause_for_scope_budget(
        &self,
        run_id: &str,
        stage_id: &str,
        scope: &str,
        spent: f64,
        limit: f64,
    ) -> AppResult<()> {
        self.db.lock().set_run_stage_status(stage_id, "awaiting_checkpoint")?;
        self.db.lock().set_run_status(run_id, "paused", false)?;
        self.events.emit(
            crate::orchestrator::live::RUN_LOG_EVENT,
            serde_json::json!({
                "runId": run_id,
                "stageId": stage_id,
                "entry": {
                    "kind": "notice",
                    "text": format!(
                        "{scope} budget reached — {} of {} spent",
                        crate::token_engine::format_usd(spent),
                        crate::token_engine::format_usd(limit)
                    ),
                },
            }),
        );
        self.emit_run_update(run_id);
        self.emit_checkpoint(run_id, stage_id, "decision");
        Ok(())
    }

    /// The secret guard's boundary check for one about-to-start stage (#730).
    /// Only Action-environment roles are checked. Scans the worktree's
    /// changes against the workspace's base (commits + staged + unstaged +
    /// untracked) on a blocking thread; on a finding, a partial scan (the
    /// 16 MB budget ran out) or a worktree it couldn't read — fail closed, so
    /// a detached run or a Routine never ships unchecked — parks the stage
    /// `awaiting_checkpoint` (never started, like a budget park) with its
    /// `secret_hold`, journals the reason and fires the "decision" checkpoint
    /// unless the director already approved exactly this hold (same
    /// fingerprint). Returns `true` when it parked. With the guard off, a stale
    /// hold is cleared. Never journals or stores a value: the hold and the
    /// notice carry the file, the line and the kind only.
    async fn secret_gate(&self, run: &crate::db::RunRow, stage: &RunStageRow) -> AppResult<bool> {
        let role = self.db.lock().get_role(&stage.role).ok().flatten();
        let Some(role) = role else { return Ok(false) };
        if role.environment != crate::orchestrator::types::RoleEnvironment::Action {
            return Ok(false);
        }
        let settings = crate::settings::load_settings().unwrap_or_default();
        if !crate::secret_scan::guard_enabled(&settings) {
            if stage.secret_hold.is_some() {
                self.db.lock().set_stage_secret_hold(&stage.id, None)?;
            }
            return Ok(false);
        }
        let base = self
            .db
            .lock()
            .get_workspace(&run.workspace_id)
            .ok()
            .flatten()
            .and_then(|w| w.from_branch);
        let known = crate::secret_scan::known_secrets_from(&settings);
        let scanned = match self.workspace_path(run) {
            Ok(path) => tokio::task::spawn_blocking(move || {
                crate::secret_scan::worktree_files(&path, base.as_deref())
                    .map(|c| crate::secret_scan::scan_collected(&c, &known))
            })
            .await
            .unwrap_or_else(|e| Err(AppError::Other(format!("secret scan stopped: {e}")))),
            Err(e) => Err(e),
        };
        let hold = match scanned {
            Ok(report) if !report.needs_confirmation() => {
                if stage.secret_hold.is_some() {
                    self.db.lock().set_stage_secret_hold(&stage.id, None)?;
                }
                return Ok(false);
            }
            Ok(report) => crate::secret_scan::SecretHold::from_report(report),
            Err(e) => {
                tracing::warn!(run_id = %run.id, "secret guard couldn't scan the worktree: {e}");
                crate::secret_scan::SecretHold::unreadable()
            }
        };
        if let Some(h) = &stage.secret_hold {
            if h.acknowledged && h.fingerprint == hold.fingerprint {
                self.journal_notice(&run.id, &stage.id, &format!(
                    "secret guard: the director approved proceeding · {}",
                    hold.summary()
                ));
                return Ok(false);
            }
        }
        self.db.lock().set_stage_secret_hold(&stage.id, Some(&hold))?;
        self.db.lock().set_run_stage_status(&stage.id, "awaiting_checkpoint")?;
        let label = secret_hold_stage_label(&stage.role, &role.label);
        self.journal_notice(&run.id, &stage.id, &crate::secret_scan::hold_notice(&label, &hold));
        self.emit_run_update(&run.id);
        self.emit_checkpoint(&run.id, &stage.id, "decision");
        Ok(true)
    }

    /// Parks an about-to-start Action stage, like a budget stop, while it
    /// would ship files that two stages changed side by side and nobody has
    /// seen (#1944). Approving it, or any gate since, lets it go. Returns
    /// `true` when it parked.
    fn same_files_gate(&self, run_id: &str, stage: &RunStageRow) -> AppResult<bool> {
        if self.lane(stage).0 != parallel::Lane::Ships {
            return Ok(false);
        }
        let lines = parallel::same_files(&self.db.lock(), run_id)?;
        let unseen: Vec<&str> = lines.iter().filter(|l| !l.seen).map(|l| l.text.as_str()).collect();
        if unseen.is_empty() {
            return Ok(false);
        }
        self.db.lock().set_run_stage_status(&stage.id, "awaiting_checkpoint")?;
        self.db.lock().set_stage_held_same_files(&stage.id, true)?;
        self.journal_notice(run_id, &stage.id, &format!("held before it started. {}", unseen.join(" ")));
        self.emit_run_update(run_id);
        self.emit_checkpoint(run_id, &stage.id, "decision");
        Ok(true)
    }

    /// Say on the stages of a batch that wrote side by side which files two
    /// of them changed, recorded on the run ([`parallel::check_same_files`]),
    /// and which changed that none of them reports. Best-effort: a failure is
    /// logged and never stops the run.
    fn check_side_by_side(&self, run: &crate::db::RunRow, batch: &[RunStageRow]) {
        let ids: Vec<String> = batch.iter().map(|s| s.id.clone()).collect();
        let checked = parallel::check_same_files(&self.db.lock(), &run.id, &ids);
        let checked = checked.unwrap_or_else(|e| {
            tracing::warn!(run_id = %run.id, "couldn't compare the files stages changed side by side: {e}");
            Default::default()
        });
        for (stage_id, text) in &checked.notices {
            self.journal_notice(&run.id, stage_id, text);
        }
        let writers: Vec<&RunStageRow> =
            batch.iter().filter(|s| !s.co_writers.is_empty() && !self.stage_is_read_only(s)).collect();
        let (Some(first), Some(reported), Ok(ws)) = (writers.first(), checked.reported, self.workspace_path(run)) else { return };
        let rows = self.db.lock().list_run_stages(&run.id).unwrap_or_default();
        let Some(baseline) = rows.into_iter().find(|s| s.id == first.id).and_then(|s| s.baseline_commit) else { return };
        let mut others = git_baseline::changed_since(&ws, &baseline).unwrap_or_default();
        others.retain(|f| !reported.contains(&parallel::file_key(f)));
        if !others.is_empty() {
            for s in writers {
                self.journal_notice(&run.id, &s.id, &parallel::unreported_line(&others));
            }
        }
    }

    /// Ask a running run to pause at its next stage boundary. Consumed once, in
    /// `drive_inner`. A no-op if the run isn't driving (the flag is harmless).
    pub fn request_pause(&self, run_id: &str) {
        self.pause_requests.lock().insert(run_id.to_string());
    }

    /// Park the next pending stage because the director asked to pause — same
    /// shape as the budget gate, so the existing "approve a never-started parked
    /// stage" resume path releases it with no new checkpoint logic.
    fn pause_for_director(&self, run_id: &str, stage_id: &str) -> AppResult<()> {
        self.db.lock().set_run_stage_status(stage_id, "awaiting_checkpoint")?;
        self.db.lock().set_run_status(run_id, "paused", false)?;
        self.events.emit(
            crate::orchestrator::live::RUN_LOG_EVENT,
            serde_json::json!({
                "runId": run_id,
                "stageId": stage_id,
                "entry": { "kind": "notice", "text": PAUSED_BY_DIRECTOR },
            }),
        );
        self.emit_run_update(run_id);
        self.emit_checkpoint(run_id, stage_id, "director");
        Ok(())
    }

    /// The batches of one drive ([`Self::drive_inner`]), until `stop` or a park.
    async fn drive_batches(&self, run_id: &str, mut skip_budget_once: bool, stop: &stop::DriveStop) -> AppResult<RunStatus> {
        // A run that ships nothing drives only when every stage can (#1275:
        // no Codex stage, no action role), whatever started the drive.
        crate::orchestrator::launch::refuse_in_ship_nothing(&self.db, run_id)?;
        let run0 = self
            .db
            .lock()
            .get_run(run_id)?
            .ok_or_else(|| AppError::Other("run not found".into()))?;
        match run0.status.as_str() {
            "completed" => return Ok(RunStatus::Completed),
            "aborted" => return Ok(RunStatus::Aborted),
            _ => {}
        }
        // A First build whose posture ended runs step by step (#1318),
        // whatever reset its stages since: a review's Send back, a re-run
        // from a stage, Ask for changes, or a path not written yet. Every
        // stage not done gets its gate before anything runs, here, where
        // every drive starts (the app's and the detached worker's).
        let first_build_run = self.db.lock().is_first_build_pipeline(&run0.pipeline_id)?;
        if first_build_run {
            let posture = self.db.lock().run_posture(run_id)?;
            if posture.as_deref() != Some(first_build::POSTURE) {
                self.db.lock().gate_unfinished_stages(run_id)?;
            }
        }
        self.db.lock().set_run_status(run_id, "running", false)?;
        // `detached` reflects the CURRENT segment: an in-process drive (Free,
        // or a Pro fallback after a failed worker spawn) clears it so the
        // "survives quitting" indicator never lies. The worker's own drive is
        // headless and leaves the flag exactly as its lease reserve set it.
        if !self.headless {
            self.db.lock().set_run_detached(run_id, false)?;
        }
        self.emit_run_update(run_id);

        // Resolve + persist the reference model once per run (avoids a per-stage disk
        // read in recompute_run_cost). Only when the run doesn't already have one.
        if run0.reference_model.is_none() {
            if let Some(m) = crate::orchestrator::cost::pick_reference_model() {
                self.db.lock().set_run_reference_model(run_id, &m)?;
            }
        }

        // A First build (#1318): a drive that begins in the posture proves
        // its boundary before its first stage, and checks the posture again
        // before every stage (`first_build_gate`). The proof holds for this
        // segment only: the next drive, after any park, proves it again.
        let first_build_drive = self.first_build_posture(run_id)?;
        let mut first_build: Option<Arc<first_build::Session>> = None;

        loop {
            let run = self
                .db
                .lock()
                .get_run(run_id)?
                .ok_or_else(|| AppError::Other("run not found".into()))?;
            if run.status == "aborted" {
                return Ok(RunStatus::Aborted);
            }
            let stages = self.db.lock().list_run_stages(run_id)?;
            if stages.iter().all(|s| s.status == "done") {
                self.db.lock().set_run_status(run_id, "completed", true)?;
                self.emit_run_update(run_id);
                self.sync_run_history(run_id);
                self.notify_elsewhere_completed(run_id);
                return Ok(RunStatus::Completed);
            }

            // ── The ready set (C10 Phase 1) ─────────────────────────────
            // Authored graph: every pending stage whose parents are ALL done
            // is ready — independent branches no longer wait on each other.
            // Legacy linear run (no recorded parents): strictly serial, the
            // first non-done stage only — byte-for-byte the old behavior.
            let authored = stages.iter().any(|s| !s.parents.is_empty());
            let done_positions: std::collections::HashSet<i64> = stages
                .iter()
                .filter(|s| s.status == "done")
                .map(|s| s.position)
                .collect();
            let ready: Vec<crate::db::RunStageRow> = if authored {
                stages
                    .iter()
                    .filter(|s| {
                        s.status == "pending"
                            && s.parents.iter().all(|p| done_positions.contains(p))
                    })
                    .cloned()
                    .collect()
            } else {
                match stages.iter().find(|s| s.status != "done") {
                    Some(s) if s.status == "pending" => vec![s.clone()],
                    _ => Vec::new(),
                }
            };
            // Nothing ready but the run isn't complete: some stage is parked
            // awaiting a checkpoint / failed (or every pending stage waits on
            // one) — restore the persisted paused status, since entry set it
            // to "running".
            if ready.is_empty() {
                self.db.lock().set_run_status(run_id, "paused", false)?;
                self.emit_run_update(run_id);
                return Ok(RunStatus::Paused);
            }
            // The batch's checkpoint CARRIER for boundary gates (budget /
            // director pause): the earliest ready stage, as before.
            let carrier_id = ready[0].id.clone();

            // Budget gate: a pending stage must not START once spend has
            // reached the run's budget (stages are atomic — no mid-stage
            // interruption). Approving the resulting checkpoint releases the
            // parked stage past the gate once; it re-arms for the next batch.
            let budget_exhausted = run
                .budget_usd
                .map(|b| b > 0.0 && run.cost_usd >= b)
                .unwrap_or(false);
            if !skip_budget_once && budget_exhausted {
                self.pause_for_budget(run_id, &carrier_id, run.cost_usd, run.budget_usd.unwrap_or(0.0))?;
                return Ok(RunStatus::Paused);
            }
            // Phase 3 — also honor the global/project/workspace USD budgets so a
            // DIRECT run can't silently blow through them (it now counts against
            // them via the spend ledger; here it also blocks). Same park + approve
            // path as the run's own cap. Skipped on the post-approval first batch.
            if !skip_budget_once {
                // Bind the verdict to a `let` FIRST so the `db.lock()` guard drops
                // before `pause_for_scope_budget` re-acquires it. Holding it across
                // the `if let` body (temporaries live to the end of the block on
                // edition 2021) would re-enter the non-reentrant parking_lot mutex
                // → deadlock.
                let verdict = self.db.lock().check_budget(Some(&run.workspace_id))?;
                if let crate::db::BudgetVerdict::Block { scope, spent, limit } = verdict {
                    self.pause_for_scope_budget(run_id, &carrier_id, &scope, spent, limit)?;
                    return Ok(RunStatus::Paused);
                }
            }

            // Director pause: park at the boundary (same mechanism as the
            // budget gate). Approving the parked stage resumes.
            if self.pause_requests.lock().remove(run_id) {
                self.pause_for_director(run_id, &carrier_id)?;
                return Ok(RunStatus::Paused);
            }

            // ── Write-set gating ────────────────────────────────────────
            // The worktree is the run's shared blackboard: two concurrent
            // WRITER stages on one checkout is silent corruption, unless
            // their author said they don't clash. Every ready read-only stage
            // runs concurrently, with every ready marked one and at most ONE
            // other writer (`parallel::batch`; position order keeps it
            // deterministic). The rest of the ready set simply lands in the
            // next batch.
            let lanes: Vec<(parallel::Lane, bool)> = ready.iter().map(|s| self.lane(s)).collect();
            let mut batch: Vec<crate::db::RunStageRow> =
                parallel::batch(&lanes).into_iter().map(|i| ready[i].clone()).collect();
            // A conscious override of ANY boundary park (run budget, scope
            // budget, director pause — all resolve through the same approve
            // path) releases exactly ONE stage past the gates — never a whole
            // batch of siblings.
            if skip_budget_once {
                batch.truncate(1);
            }
            skip_budget_once = false; // only the drive's first batch may bypass

            // Secret guard (#730): an Action stage (commit / push / PR /
            // merge / release) never starts while the worktree's changes hold
            // a possible secret the director hasn't approved. Independent of
            // the budget override above: approving a budget park never
            // approves a secret. Detached runs and Routines park the same way.
            let mut held = false;
            for s in &batch {
                held |= self.secret_gate(&run, s).await? || self.same_files_gate(run_id, s)?;
            }
            if held {
                self.db.lock().set_run_status(run_id, "paused", false)?;
                self.emit_run_update(run_id);
                return Ok(RunStatus::Paused);
            }

            // Stopped since the last batch, or during the checks above: the
            // next stage doesn't start (#1955).
            if let Some(status) = self.park_if_stopped(run_id, &carrier_id, stop)? {
                return Ok(status);
            }

            // A First build's posture and boundary (#1318): parked when the
            // posture ended, a fact no longer holds, or the boundary isn't
            // proven for this segment.
            if first_build_drive {
                // An abort while the boundary was being proven wins: no
                // stage starts after it.
                match self.first_build_gate(&run, &batch[0], &mut first_build).await? {
                    first_build::Gate::Go => {}
                    first_build::Gate::Parked => return Ok(RunStatus::Paused),
                    first_build::Gate::Aborted => return Ok(RunStatus::Aborted),
                }
            }

            // Before any of them starts: from here on, what each writes sits
            // among the others' work (#1944).
            self.record_co_writers(&stages, &mut batch)?;

            // Intra-stage budget headroom, SHARED across the batch: the
            // remaining run budget divided by the batch size, so N concurrent
            // stages can't each spend the whole remainder (the serial drive
            // re-read spend before every stage; a batch can't). No headroom
            // means the director's conscious override — unmetered, as the
            // override intends.
            let spend_limit = run
                .budget_usd
                .filter(|b| *b > 0.0)
                .map(|b| b - run.cost_usd)
                .filter(|r| *r > 0.0)
                .map(|r| r / batch.len() as f64);

            // ONE stop flag for the whole drive: "Stop" stops everything the
            // run currently has in flight, and what would follow it.
            let cancel = Arc::clone(&stop.flag);
            // A Routine's batch launched outside the ship-nothing posture is
            // stopped if the workspace's mission comes to hold it while it
            // runs (#1275): its stages carry none of the posture's gates, so
            // the run pauses for recovery and its next drive meets them.
            let tightened = Arc::clone(&stop.tightened);
            // A First build's stages already ship nothing (#1318).
            let watch = if first_build.is_some() { None } else { self.watch_posture(&run, &cancel, &tightened) };
            // HEAD as the batch starts, to record the commits its stages
            // make (#1425), an abort mid-batch included.
            let head_at_start = self.head_at_batch_start(&run);
            let results = futures_util::future::join_all(
                batch
                    .iter()
                    .map(|s| self.run_stage_once(&run, s, Arc::clone(&cancel), spend_limit, first_build.as_ref())),
            )
            .await;
            if let Some(start) = head_at_start {
                self.note_batch_commits(&run, &batch, start);
            }
            if let Some(watch) = watch {
                watch.abort();
            }
            if tightened.load(std::sync::atomic::Ordering::Relaxed) {
                for s in &batch {
                    self.journal_notice(run_id, &s.id, POSTURE_TIGHTENED);
                }
            }
            // Before any outcome resets a row, and on an abort too: what they
            // wrote stays in the worktree.
            self.check_side_by_side(&run, &batch);
            self.emit_run_update(run_id);

            // An abort issued WHILE the batch was in flight wins over whatever
            // the stages produced — never downgrade the terminal aborted status
            // back to paused-for-recovery.
            let aborted_mid_stage = self
                .db
                .lock()
                .get_run(run_id)?
                .map(|r| r.status == "aborted")
                .unwrap_or(false);
            if aborted_mid_stage {
                return Ok(RunStatus::Aborted);
            }

            // Process outcomes in position order. EVERY outcome is handled
            // before any error propagates — a hard error in one branch must
            // not swallow a sibling's checkpoint event or loop-back — and the
            // run pauses once at the end if ANY outcome demands it.
            // `looped_targets` guards two same-batch reviews looping back to
            // one shared target (see `handle_stage_outcome`).
            let mut must_pause = false;
            let mut first_err: Option<AppError> = None;
            let mut looped_targets: std::collections::HashSet<i64> = std::collections::HashSet::new();
            // The posture decides on its own only while it still holds: one
            // ended mid-batch leaves every outcome to the director (#1318).
            let first_build_now = first_build.is_some() && self.first_build_posture(run_id).unwrap_or(false);
            // Plan-limited stages fire their checkpoint after every sibling is
            // handled: a sibling's gate or halt decides whether the park is
            // calm (`park_reason`), and it may only be marked below.
            let mut plan_parked: Vec<&crate::db::RunStageRow> = Vec::new();
            // A stopped drive restarts nothing by itself (#1955). Read once:
            // two reviews that loop back to one target are both sent back, or
            // both wait. A Stop from here on parks the next batch.
            let stopped = self.stop_raised(run_id, &stop.flag);
            for (stage, result) in batch.iter().zip(results) {
                match result {
                    // A plan limit never escalates (`try_escalate`): it parks.
                    Ok((StageStatus::Failed, _)) if self.stage_hit_plan_limit(run_id, &stage.id) => {
                        plan_parked.push(stage);
                        must_pause = true;
                    }
                    Ok((status, verdict)) => {
                        let handled = if stopped {
                            self.handle_stopped_outcome(run_id, stage, status, verdict)
                        } else {
                            self.handle_stage_outcome(run_id, stage, status, verdict, &mut looped_targets, first_build_now)
                        };
                        match handled {
                            Ok(pause) => must_pause |= pause,
                            Err(e) => {
                                if first_err.is_none() {
                                    first_err = Some(e);
                                }
                                must_pause = true;
                            }
                        }
                    }
                    Err(e) => {
                        if first_err.is_none() {
                            first_err = Some(e);
                        }
                        must_pause = true;
                    }
                }
            }
            self.drop_plan_resume_if_stopped(run_id, stop);
            for stage in plan_parked {
                let reason = self.park_reason(run_id, stage);
                self.emit_checkpoint(run_id, &stage.id, reason);
            }
            if let Some(e) = first_err {
                // Leave the run visibly paused (a stage may be parked) before
                // surfacing the error — a run stranded as "running" has no
                // affordance.
                let _ = self.db.lock().set_run_status(run_id, "paused", false);
                self.emit_run_update(run_id);
                return Err(e);
            }
            if must_pause {
                self.db.lock().set_run_status(run_id, "paused", false)?;
                self.emit_run_update(run_id);
                return Ok(RunStatus::Paused);
            }
        }
    }

    /// Whether `stage_id` just failed on a Claude plan limit (its fresh row).
    fn stage_hit_plan_limit(&self, run_id: &str, stage_id: &str) -> bool {
        self.db
            .lock()
            .list_run_stages(run_id)
            .ok()
            .and_then(|st| st.into_iter().find(|s| s.id == stage_id))
            .is_some_and(|s| s.status == "failed" && s.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_plan_limit))
    }

    /// [`parallel::read_only`] for a run stage.
    fn stage_is_read_only(&self, s: &crate::db::RunStageRow) -> bool {
        parallel::read_only(&self.db.lock(), s, self.mcp.as_deref())
    }

    /// How `s` may share the worktree with other stages, and whether it is a
    /// Codex writer ([`parallel::lane`]).
    fn lane(&self, s: &crate::db::RunStageRow) -> (parallel::Lane, bool) {
        let reads = self.stage_is_read_only(s);
        parallel::lane(&self.db.lock(), reads, &s.role, s.parallel_safe, Self::is_codex_cli(s))
    }

    /// Record, as `batch` starts, which other stages can write in the
    /// worktree beside each of its stages, and that its writers follow every
    /// stage still waiting for a decision: a Discard of either would take
    /// their work too ([`parallel::discard_refusal`]).
    fn record_co_writers(&self, stages: &[RunStageRow], batch: &mut [RunStageRow]) -> AppResult<()> {
        let writers: Vec<parallel::CoWriter> =
            batch.iter().filter(|s| !self.stage_is_read_only(s)).map(|s| parallel::CoWriter::new(s, true)).collect();
        for s in batch.iter_mut() {
            s.co_writers = writers.iter().filter(|w| w.stage_id != s.id).cloned().collect();
            self.db.lock().set_stage_co_writers(&s.id, &s.co_writers)?;
        }
        for s in stages.iter().filter(|s| matches!(s.status.as_str(), "failed" | "awaiting_checkpoint")) {
            let mut co = s.co_writers.clone();
            for w in writers.iter().filter(|w| !s.co_writers.iter().any(|c| c.stage_id == w.stage_id)) {
                co.push(parallel::CoWriter { beside: false, ..w.clone() });
            }
            if co.len() > s.co_writers.len() {
                self.db.lock().set_stage_co_writers(&s.id, &co)?;
            }
        }
        Ok(())
    }

    /// The freshly-persisted artifact text of `stage` (its review findings).
    fn fresh_artifact_text(&self, run_id: &str, stage_id: &str) -> AppResult<Option<String>> {
        let fresh_stages = self.db.lock().list_run_stages(run_id)?;
        Ok(fresh_stages
            .iter()
            .find(|s| s.id == stage_id)
            .and_then(|s| s.artifact.as_deref())
            .and_then(|j| serde_json::from_str::<serde_json::Value>(j).ok())
            .and_then(|v| v.get("text").and_then(|t| t.as_str()).map(str::to_string)))
    }

    /// Loop a review back to its target — or, when a SIBLING review in the
    /// same batch already reset that target, MERGE instead: append this
    /// review's findings to the target's pending feedback (a second
    /// `loop_back` would overwrite the sibling's findings and re-reset the
    /// window) and rewind just this review so it re-reviews after the target
    /// re-runs. `looped` is the batch-scoped set of already-reset targets.
    fn loop_back_or_merge(
        &self,
        run_id: &str,
        review: &RunStageRow,
        looped: &mut std::collections::HashSet<i64>,
        resume_codex: bool,
    ) -> AppResult<()> {
        let findings = self.fresh_artifact_text(run_id, &review.id)?;
        let target_pos = review
            .loop_target_position
            .expect("loop_back_or_merge requires a loop target");
        if looped.insert(target_pos) {
            self.loop_back(run_id, review, findings.as_deref(), resume_codex)?;
            return Ok(());
        }
        // Merge path: the window is already reset this batch.
        if let Some(f) = findings.as_deref().filter(|f| !f.trim().is_empty()) {
            let fresh = self.db.lock().list_run_stages(run_id)?;
            if let Some(target) = fresh.iter().find(|s| s.position == target_pos) {
                let merged = match target.feedback.as_deref().filter(|p| !p.trim().is_empty()) {
                    Some(prev) => format!(
                        "{prev}\n\n— additional findings from the {} stage —\n{f}",
                        review.role.replace('_', " ")
                    ),
                    None => f.to_string(),
                };
                self.db.lock().set_stage_feedback(&target.id, Some(&merged))?;
            }
        }
        self.archive_and_reset_stage(run_id, review, findings.as_deref(), None, false)?;
        self.db.lock().increment_loop_iteration(&review.id)?;
        self.recompute_run_cost(run_id)?;
        Ok(())
    }

    /// Handle one finished stage's outcome: escalations and loop-backs mutate
    /// rows and let the drive continue; parks (gate, block, halt, verdict
    /// fallback) mark the STAGE and fire its checkpoint, returning `true` so
    /// the caller pauses the RUN once the whole batch is processed.
    /// `looped_targets` tracks loop targets already reset in THIS batch (two
    /// sibling reviews sharing a target merge instead of double-resetting).
    fn handle_stage_outcome(
        &self,
        run_id: &str,
        stage: &RunStageRow,
        status: StageStatus,
        verdict: Option<ReviewVerdict>,
        looped_targets: &mut std::collections::HashSet<i64>,
        // The run is a First build whose posture holds (#1318): the few
        // parks `first_build::auto_decision` lists continue on their own.
        first_build: bool,
    ) -> AppResult<bool> {
        match status {
            StageStatus::Failed => {
                // Automatic escalation: a stage with an escalation policy
                // retries ONCE at the strong tier before halting. When it
                // escalates, the stage is reset to pending and a later batch
                // re-runs it (now with `escalated` set). Only a hard failure
                // reaches here — a block (AwaitingCheckpoint) and an aborted
                // run never escalate.
                if self.try_escalate(run_id, stage)? {
                    self.emit_run_update(run_id);
                    return Ok(false);
                }
                // A First build's stage that used its tool turns resumes once
                // with a fresh turn budget; a second halt parks.
                if first_build && self.first_build_auto_resume(run_id, stage)? {
                    return Ok(false);
                }
                // A plan-parked stage with a scheduled resume needs nobody.
                let reason = self.park_reason(run_id, stage);
                self.emit_checkpoint(run_id, &stage.id, reason);
                Ok(true)
            }
            StageStatus::AwaitingCheckpoint => {
                // Escape valve: the stage parked itself asking the director.
                // `run_stage_once` already persisted the questions + the
                // awaiting_checkpoint status; fire the same "decision"
                // checkpoint a gate uses (needs-you + beacon).
                self.emit_checkpoint(run_id, &stage.id, "decision");
                Ok(true)
            }
            StageStatus::Done => {
                // Auto-loop verdict decision runs BEFORE gated/checkpoint pause.
                // Whether a First build decided to continue on its own.
                let mut decided = false;
                if Self::stage_has_auto_loop(stage) {
                    let remaining = stage.loop_iterations < stage.loop_max_iterations;
                    match verdict {
                        Some(ReviewVerdict::Pass) => {
                            // Fall through to checkpoint/continue below.
                        }
                        Some(ReviewVerdict::ChangesRequested) if remaining => {
                            self.loop_back_or_merge(run_id, stage, looped_targets, true)?;
                            if first_build {
                                let reason = format!(
                                    "the reviewer asked for changes, so the crew makes them (loop {} of {})",
                                    stage.loop_iterations + 1,
                                    stage.loop_max_iterations
                                );
                                self.first_build_note(run_id, &stage.id, &first_build::continued_entry(&reason, "loop"));
                            }
                            self.emit_run_update(run_id);
                            return Ok(false);
                        }
                        Some(ReviewVerdict::ChangesRequested) => {
                            // Loop cap reached on quality grounds. Before
                            // surrendering to a human gate, try the loop
                            // target's escalation policy: this is exactly
                            // the case escalation exists for (the cheap
                            // tier couldn't satisfy the reviewer), yet it
                            // historically only fired on hard failures.
                            if self.try_escalate_loop_target(run_id, stage)? {
                                self.loop_back_or_merge(run_id, stage, looped_targets, false)?;
                                self.emit_run_update(run_id);
                                return Ok(false);
                            }
                            // A First build carries on to the next stage, the
                            // reviewer's open notes in that stage's input. It
                            // falls through to the gate check below, so a
                            // stage with a gate of its own still stops there
                            // (it isn't offered the posture's decision at all).
                            let reason = format!(
                                "the reviewer still asked for changes after {} of {} loops; its notes go on to the next stage",
                                stage.loop_iterations, stage.loop_max_iterations
                            );
                            let continued = first_build
                                && !stage.checkpoint
                                && self.first_build_continue(run_id, stage, first_build::Park::LoopCapReached, &reason);
                            if !continued {
                                self.journal_notice(run_id, &stage.id, &format!(
                                    "auto loop: changes requested but the loop cap is reached ({} of {} iterations used) — pausing at a gate for your decision",
                                    stage.loop_iterations, stage.loop_max_iterations
                                ));
                                self.db.lock().set_run_stage_status(&stage.id, "awaiting_checkpoint")?;
                                self.emit_checkpoint(run_id, &stage.id, "decision");
                                return Ok(true);
                            }
                            decided = true;
                        }
                        None => {
                            // As above: a First build continues through the
                            // gate check below.
                            let reason = "the review gave no verdict a machine can read; its notes go on to the next stage";
                            let continued = first_build
                                && !stage.checkpoint
                                && self.first_build_continue(run_id, stage, first_build::Park::NoVerdict, reason);
                            if !continued {
                                // Unparseable verdict → gate. Say WHY in the
                                // journal — a silent downgrade from autonomous
                                // to gated reads as a hang to the director.
                                self.journal_notice(run_id, &stage.id,
                                    "auto loop: the review produced no machine-readable verdict (no submit_verdict call or VERDICT line) — pausing at a gate for your decision");
                                self.db.lock().set_run_stage_status(&stage.id, "awaiting_checkpoint")?;
                                self.emit_checkpoint(run_id, &stage.id, "decision");
                                return Ok(true);
                            }
                            decided = true;
                        }
                    }
                }
                // Existing gated/checkpoint handling (also handles auto Pass
                // fall-through, and a First build's own decisions above: every
                // continue passes through here, so no gate is ever skipped).
                if stage.checkpoint || Self::stage_has_gated_loop(stage) {
                    self.db
                        .lock()
                        .set_run_stage_status(&stage.id, "awaiting_checkpoint")?;
                    self.emit_checkpoint(run_id, &stage.id, "decision");
                    return Ok(true);
                }
                if decided {
                    self.emit_run_update(run_id);
                }
                Ok(false)
            }
            _ => Ok(false),
        }
    }

    /// Resolve a checkpoint and continue driving.
    ///
    /// Claims this run's `active` slot for the ENTIRE function — the action
    /// match below (archiving, cost-retiring, resets) through the final
    /// re-drive — not just the re-drive. Every mutating arm uses `?`, and the
    /// held [`ActiveGuard`] releases on any of those early returns, so this
    /// can never leak a stuck claim. This is what makes checkpoint resolution
    /// and `prepare_rerun` mutually exclusive on the same run: without it, a
    /// concurrent `rerun_from_stage` could reset rows this function is still
    /// mutating (`spawn_resolve_checkpoint` fires this in the background —
    /// the command that kicked it off has already returned).
    pub async fn resolve_checkpoint(
        &self,
        run_id: &str,
        action: CheckpointAction,
    ) -> AppResult<RunStatus> {
        // The plain checkpoint path carries no specific target — it resolves the
        // run's single parked/failed stage. The escape-valve answer path threads
        // its validated id via `resolve_checkpoint_scoped`.
        self.resolve_checkpoint_scoped(run_id, None, action).await
    }

    /// Like [`resolve_checkpoint`], but resolves the parked/failed stage that
    /// matches `stage_id` (the caller's validated target); falls back to the
    /// single-parked-stage rule when `stage_id` is `None` or matches nothing.
    pub async fn resolve_checkpoint_scoped(
        &self,
        run_id: &str,
        stage_id: Option<&str>,
        action: CheckpointAction,
    ) -> AppResult<RunStatus> {
        let _guard = self.claim_active(run_id, "run is already executing")?;
        match self.apply_checkpoint_action(run_id, stage_id, action)? {
            // NOT `run_to_pause_with` — `_guard` above already holds this
            // run's `active` claim; claiming again would reject.
            Some(budget_override) => self.drive_inner(run_id, budget_override).await,
            None => Ok(RunStatus::Aborted),
        }
    }

    /// Detached variant: apply the decision's mutations under the in-process
    /// claim and return the re-drive parameters WITHOUT driving — the caller
    /// spawns the next segment's worker instead. `Some(budget_override)` =
    /// the run wants driving again; `None` = aborted, nothing left to drive.
    /// `stage_id` scopes the target exactly like [`resolve_checkpoint_scoped`].
    pub fn resolve_checkpoint_apply_only(
        &self,
        run_id: &str,
        stage_id: Option<&str>,
        action: CheckpointAction,
    ) -> AppResult<Option<bool>> {
        let _guard = self.claim_active(run_id, "run is already executing")?;
        self.apply_checkpoint_action(run_id, stage_id, action)
    }

    /// Refuse every decision but Abort on a run that has ended (completed,
    /// aborted or failed). An abort leaves the parked stage at
    /// `awaiting_checkpoint`, so without this a late Approve or Send-back
    /// would archive and reset stages of a run nobody drives any more.
    /// `dispatch_checkpoint` calls it so the caller hears the refusal on the
    /// in-process path too; the apply itself checks again
    /// (`apply_checkpoint_action`). A run that isn't found is left to the
    /// existing checks.
    pub fn check_run_open(&self, run_id: &str, action: &CheckpointAction) -> AppResult<()> {
        if matches!(action, CheckpointAction::Abort) {
            return Ok(());
        }
        match self.db.lock().get_run(run_id)? {
            Some(run) if matches!(run.status.as_str(), "completed" | "aborted" | "failed") => {
                Err(finished_run_error(&run.status))
            }
            _ => Ok(()),
        }
    }

    /// Refuse a decision on a named stage that is no longer waiting for one
    /// (decided elsewhere since the caller looked), before anything changes.
    /// `dispatch_checkpoint` calls it so the in-process path, which applies
    /// in the background, still answers the caller with the error; the apply
    /// itself checks again (`apply_checkpoint_action`). Abort and `None`
    /// always pass.
    pub fn check_named_stage(&self, run_id: &str, stage_id: Option<&str>, action: &CheckpointAction) -> AppResult<()> {
        let Some(id) = stage_id else {
            return Ok(());
        };
        if matches!(action, CheckpointAction::Abort) {
            return Ok(());
        }
        let resolvable = self
            .db
            .lock()
            .list_run_stages(run_id)?
            .iter()
            .any(|s| s.id == id && (s.status == "awaiting_checkpoint" || s.status == "failed"));
        if resolvable {
            Ok(())
        } else {
            Err(stale_stage_error())
        }
    }

    /// Refuse, before anything changes, a decision that would undo or race
    /// other stages' work (#1944): any but Abort while a stage of the run is
    /// still at work (its drive handles the batch's outcomes together, and a
    /// detached one isn't in this process to be excluded), and a Discard that
    /// would take another stage's files with it. `dispatch_checkpoint` calls
    /// it so the caller hears the reason on both paths.
    pub fn check_stages_at_work(&self, run_id: &str, stage_id: Option<&str>, action: &CheckpointAction) -> AppResult<()> {
        if matches!(action, CheckpointAction::Abort) {
            return Ok(());
        }
        let stages = self.db.lock().list_run_stages(run_id)?;
        let driven = self.active.lock().contains(run_id) || self.db.lock().worker_lease_fresh(run_id)?;
        if driven && stages.iter().any(|s| s.status == "running") {
            return Err(AppError::Other(
                "Another stage of this run is still at work. Decide once it ends, or stop it first.".into(),
            ));
        }
        if !matches!(action, CheckpointAction::Discard) {
            return Ok(());
        }
        let waiting = |s: &&RunStageRow| matches!(s.status.as_str(), "awaiting_checkpoint" | "failed") && stage_id.is_none_or(|id| s.id == id);
        match stages.iter().find(waiting).and_then(|s| self.discard_refusal(s)) {
            Some(why) => Err(AppError::Other(why)),
            None => Ok(()),
        }
    }

    /// [`parallel::discard_refusal`], and one more: a baseline from before the
    /// attempt began is an earlier attempt's, left by a version that didn't
    /// clear it when the app quit before the new one was taken.
    fn discard_refusal(&self, s: &RunStageRow) -> Option<String> {
        if let Some(why) = parallel::discard_refusal(s) {
            return Some(why);
        }
        let began = chrono::DateTime::parse_from_rfc3339(s.started_at.as_deref()?).ok()?.timestamp();
        let run = self.db.lock().get_run(&s.run_id).ok()??;
        let taken = git_baseline::taken_at(&self.workspace_path(&run).ok()?, s.baseline_commit.as_deref()?)?;
        (taken < began).then(|| {
            "Nothing was discarded: the only snapshot of the worktree for this stage is from before it started, so going back \
             to it could take other stages' work too. Undo what you don't want in Review."
                .into()
        })
    }

    /// Whether the run is still open (running or paused): a decision on it
    /// changes something. `false` for a draft, for an ended run, and when
    /// the run can't be read: this only decides whether a decision is
    /// recorded, so it never refuses one.
    fn run_is_open(&self, run_id: &str) -> bool {
        self.db
            .lock()
            .get_run(run_id)
            .ok()
            .flatten()
            .is_some_and(|r| matches!(r.status.as_str(), "running" | "paused"))
    }

    /// Record the director's `decision` on `stage` in the run's event log
    /// (#1425), for the run's provenance. Called once the decision has taken
    /// effect, so a refused or no-op decision is never recorded. Best-effort:
    /// the decision is already applied, so a failed write is logged, never
    /// turned into a refusal. Nothing of the director's note or answers is
    /// kept, only the decision.
    fn note_decision(&self, run_id: &str, stage: Option<&crate::db::RunStageRow>, decision: &str) {
        let record = crate::db::DirectorDecision {
            decision: decision.to_string(),
            stage: stage.map(|s| crate::db::StageRef {
                stage_id: s.id.clone(),
                position: s.position,
                role: s.role.clone(),
            }),
            waiting_on: stage.map(|s| waiting_on(s).to_string()),
        };
        if let Err(e) = self.db.lock().record_director_decision(run_id, &record) {
            tracing::warn!(run_id = %run_id, error = %e, "could not record the director's decision");
        }
    }

    /// The shared mutation section of a checkpoint resolution (in-process and
    /// detached paths). The caller MUST hold this run's `active` claim.
    /// Returns `Some(budget_override)` when the run should be driven again,
    /// `None` when the action aborted the run.
    fn apply_checkpoint_action(
        &self,
        run_id: &str,
        stage_id: Option<&str>,
        action: CheckpointAction,
    ) -> AppResult<Option<bool>> {
        self.check_run_open(run_id, &action)?;
        let stages = self.db.lock().list_run_stages(run_id)?;
        let is_resolvable =
            |s: &crate::db::RunStageRow| s.status == "awaiting_checkpoint" || s.status == "failed";
        // A caller that names a stage (the canvas's decision bar, the escape
        // valve, the automatic plan resume) resolves exactly THAT parked/failed
        // stage. A named stage that is no longer resolvable (decided elsewhere
        // since the caller looked) is refused, never redirected to another
        // stage of the run (`stale_stage_error`). Abort tears the whole run
        // down, so it needs no stage. No id = the single-parked-stage rule.
        let is_abort = matches!(action, CheckpointAction::Abort);
        let blocked = match stage_id {
            Some(id) => match stages.iter().find(|s| s.id == id && is_resolvable(s)) {
                Some(s) => Some(s.clone()),
                None if is_abort => stages.iter().find(|s| is_resolvable(s)).cloned(),
                None => return Err(stale_stage_error()),
            },
            None => stages.iter().find(|s| is_resolvable(s)).cloned(),
        };

        // Escape-valve guard: a stage parked via `ask_director` (awaiting a
        // checkpoint WITH questions) can ONLY be resolved by AnswerBlocker (or
        // Abort, which tears the whole run down). A stale click or racing caller
        // that Approves/Rejects/SendBacks a block would mark it done with an
        // empty hand-off — refuse it with a clear message. Conversely,
        // AnswerBlocker only makes sense on an actual block.
        let is_answer = matches!(action, CheckpointAction::AnswerBlocker { .. });
        if let Some(s) = &blocked {
            let is_block = s.status == "awaiting_checkpoint" && s.blocked_questions.is_some();
            if is_block && !is_answer && !is_abort {
                return Err(AppError::Other(
                    "this stage is waiting for an answer to its question, not an approval — answer it (or abort) to continue".into(),
                ));
            }
            if is_answer && !is_block {
                return Err(AppError::Other(
                    "this stage is not awaiting a director decision".into(),
                ));
            }
        } else if is_answer {
            return Err(AppError::Other(
                "no stage is awaiting a director decision".into(),
            ));
        }

        // A First build ends at one decision (#1318, B4): its last stage,
        // parked at its gate after it ran, is kept (Approve) or sent back
        // with changes (SendBack), or the run is aborted. Nothing else
        // resolves that gate.
        if let Some(s) = &blocked {
            let last = stages.iter().map(|x| x.position).max() == Some(s.position);
            let at_gate = s.status == "awaiting_checkpoint" && s.blocked_questions.is_none() && s.started_at.is_some();
            let decides = matches!(action, CheckpointAction::Approve | CheckpointAction::SendBack { .. } | CheckpointAction::Abort);
            if last && at_gate && !decides {
                let run = self.db.lock().get_run(run_id)?;
                let is_first_build = match run {
                    Some(r) => self.db.lock().is_first_build_pipeline(&r.pipeline_id)?,
                    None => false,
                };
                if is_first_build {
                    return Err(AppError::Other(first_build::FINAL_GATE_ONLY.into()));
                }
            }
        }

        if matches!(action, CheckpointAction::Discard) {
            if let Some(why) = blocked.as_ref().and_then(|s| self.discard_refusal(s)) {
                return Err(AppError::Other(why));
            }
        }

        // Dropping a deferred call only makes sense on a stage whose resumed
        // session waits on one whose tool is gone, and that can be resumed.
        let drop_deferred = matches!(action, CheckpointAction::DropDeferredCall { .. });
        if drop_deferred {
            let droppable = match &blocked {
                Some(s) => {
                    s.status == "failed"
                        && s.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_deferred_tool_unavailable)
                        && self.cli_session_resumable(s)?
                }
                None => false,
            };
            if !droppable {
                return Err(AppError::Other(
                    "this stage isn't waiting on a tool call that can be dropped — resume or re-run it instead".into(),
                ));
            }
        }

        // Continue on this account and Start this stage fresh answer only a
        // resume refused because the session began on another Claude account
        // (#1530); Continue also needs the session it refused.
        let refused_switch = |s: &crate::db::RunStageRow| {
            s.status == "failed" && s.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_account_switch_refused)
        };
        match (&action, &blocked) {
            (CheckpointAction::ContinueOnThisAccount { .. }, Some(s)) if refused_switch(s) && self.cli_session_resumable(s)? => {}
            (CheckpointAction::StartFresh { .. }, Some(s)) if refused_switch(s) => {}
            (CheckpointAction::ContinueOnThisAccount { .. } | CheckpointAction::StartFresh { .. }, _) => {
                return Err(AppError::Other(
                    "this stage wasn't stopped for running on another Claude account — resume or re-run it instead".into(),
                ));
            }
            _ => {}
        }

        // Resolving a plan-limited stage (an automatic resume comes through
        // here too, after claiming it) or aborting ends a Claude plan park.
        // Resolving a sibling (a real halt, a gate) leaves the park and its
        // scheduled resume in place for the plan-limited stages.
        let plan_stage = |s: &crate::db::RunStageRow| {
            s.status == "failed" && s.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_plan_limit)
        };
        if is_abort || blocked.as_ref().is_none_or(|s| plan_stage(s)) {
            self.db.lock().clear_run_plan_wait(run_id)?;
        }

        // Approving a budget-parked stage (it never ran) is a conscious
        // override: the re-drive lets that stage start past the budget gate.
        let mut budget_override = false;
        // Approve and Edit share an arm; the decision log tells them apart.
        let is_edit = matches!(action, CheckpointAction::Edit);

        match action {
            CheckpointAction::Abort => {
                // Read, never fatally, whether the run was still open: an
                // abort of a run that has already ended changes nothing, so
                // it isn't recorded. The abort itself comes first.
                let open = self.run_is_open(run_id);
                self.db.lock().set_run_status(run_id, "aborted", true)?;
                self.emit_run_update(run_id);
                self.sync_run_history(run_id);
                if open {
                    self.note_decision(run_id, blocked.as_ref(), "abort");
                }
                return Ok(None);
            }
            CheckpointAction::AnswerBlocker { answers, source } => {
                // The director answered a stage that parked itself via
                // `ask_director`. Only a stage actually blocked (awaiting a
                // checkpoint WITH questions) can be answered — a normal gate is
                // resolved by Approve/Reject/SendBack, never here. Format the
                // decisions into re-run feedback, retire the asking spend, and
                // reset the stage to pending; the drive re-runs it with the
                // answers injected as feedback (`user_input_for`). `reset_run_stage`
                // clears `blocked_questions`, so the re-run never re-blocks stale.
                if let Some(s) = &blocked {
                    if s.status == "awaiting_checkpoint" {
                        if let Some(json) = s.blocked_questions.as_deref() {
                            let ask = serde_json::from_str::<
                                crate::orchestrator::types::BlockedAsk,
                            >(json)
                            .ok();
                            let feedback = format_blocker_feedback(ask.as_ref(), &answers);
                            // Before the reset forgets it: what the resumed
                            // session's context should come back near.
                            self.db.lock().keep_stage_resume_context(&s.id)?;
                            // The answers take the place of the feedback the
                            // asking session was given, which the row keeps as
                            // a Resume does (`resume_failed_stage_with`).
                            let held = self.db.lock().get_stage_resume_feedback(&s.id)?;
                            let held = join_feedback(held.as_deref(), s.feedback.as_deref());
                            // preserve_transcript: the answered re-run CONTINUES
                            // the asking conversation (D18).
                            self.archive_and_reset_stage(run_id, s, None, Some(&feedback), true)?;
                            self.db.lock().set_stage_resume_feedback(&s.id, held.as_deref())?;
                            // Accepting the crew's own defaults is still the
                            // director's decision (§3.1) — say so in the journal,
                            // with the surface it came from, so it stays auditable.
                            if answers_are_defaults(ask.as_ref(), &answers) {
                                self.journal_notice(run_id, &s.id, &accepted_defaults_notice(source.as_deref()));
                            }
                            // A blocked CLI stage with a session resumes it —
                            // the answers reach the SAME conversation via the
                            // resume nudge (the CLI counterpart of the API's
                            // transcript continuation).
                            // Resume only when the stage's CLI session can be
                            // continued (`cli_session_resumable`).
                            let can_resume = self.cli_session_resumable(s)?;
                            if can_resume {
                                self.db.lock().set_stage_resume_pending(&s.id, true)?;
                                // A blocked stage is never archived (no artifact
                                // or error), so its spend is recorded from the row.
                                self.db.lock().set_stage_resume_prior_cost(&s.id, s.cost_usd)?;
                            }
                            self.note_decision(run_id, Some(s), "answer");
                            self.recompute_run_cost(run_id)?;
                        }
                    }
                }
            }
            CheckpointAction::Approve | CheckpointAction::Edit => {
                if let Some(s) = &blocked {
                    if s.status == "awaiting_checkpoint" {
                        let secret_held = s.secret_hold.as_ref().filter(|h| !h.acknowledged);
                        if s.started_at.is_none() && s.artifact.is_none() && secret_held.is_some() {
                            // Held by the secret guard (#730): approving is the
                            // director's explicit "proceed regardless" for
                            // exactly these findings. It doesn't skip a budget
                            // gate — that gate still fires on the re-drive.
                            let mut ack = secret_held.cloned().expect("checked above");
                            ack.acknowledged = true;
                            self.db.lock().set_stage_secret_hold(&s.id, Some(&ack))?;
                            self.db.lock().set_run_stage_status(&s.id, "pending")?;
                        } else if s.started_at.is_none() && s.artifact.is_none() {
                            // Budget-parked: the stage never ran. Release it to
                            // pending so it actually executes (past the gate).
                            // Held for files two stages changed (#1944), it
                            // skips no budget gate, like a secret hold.
                            self.db.lock().set_run_stage_status(&s.id, "pending")?;
                            self.db.lock().set_stage_held_same_files(&s.id, false)?;
                            budget_override = !s.held_same_files;
                        } else {
                            self.db.lock().set_run_stage_status(&s.id, "done")?;
                        }
                    } else {
                        // A FAILED stage: approving accepts the partial work.
                        // Synthesize an honest artifact so the next stage has an
                        // input and runs against the worktree as the halted agent
                        // left it — the following review stage catches any gaps
                        // and loops back (the pipeline-native recovery).
                        // One that kept its real answer (it could not save its
                        // session, or it was stopped or broke after it
                        // answered) is accepted with that, not a stub.
                        let kept = s
                            .artifact
                            .as_deref()
                            .and_then(|j| serde_json::from_str::<StageArtifact>(j).ok())
                            .filter(|a| !a.text.trim().is_empty());
                        let artifact = match kept {
                            Some(a) => a,
                            None => {
                                let kind = self.db.lock().get_role(&s.role)
                                    .ok().flatten()
                                    .map(|rd| rd.artifact_kind)
                                    .unwrap_or(ArtifactKind::Diff);
                                let refs_worktree = matches!(kind, ArtifactKind::Diff | ArtifactKind::Tests);
                                let reason = s
                                    .error
                                    .as_deref()
                                    .and_then(|e| e.lines().next())
                                    .map(str::trim)
                                    .filter(|l| !l.is_empty())
                                    .unwrap_or("stage halted");
                                // Salvage the halted attempt's narration so the next
                                // stage inherits the partial work, not an empty stub.
                                let text = match self.salvage_journal_text(&s.id) {
                                    Some(salvaged) => format!(
                                        "(accepted by the director after a halt: {reason})\n\nWhat the stage had produced before the halt:\n{salvaged}"
                                    ),
                                    None => format!("(accepted by the director after a halt: {reason})"),
                                };
                                StageArtifact {
                                    kind,
                                    text,
                                    payload: None,
                                    refs_worktree,
                                }
                            }
                        };
                        let json = serde_json::to_string(&artifact)?;
                        // Preserve the failed attempt's spend — only status/artifact
                        // change, and the ledger is NOT written again (the halted
                        // attempt's row already exists).
                        self.db.lock().accept_run_stage_partial(&s.id, &json)?;
                    }
                    self.note_decision(run_id, Some(s), if is_edit { "edit" } else { "approve" });
                }
            }
            CheckpointAction::Reject {
                feedback,
                model_override,
                max_turns_override,
            } => {
                if let Some(s) = &blocked {
                    // Archive the rejected attempt before the reset wipes it.
                    if s.artifact.is_some() || s.error.is_some() {
                        self.db.lock().archive_stage_attempt(s, feedback.as_deref())?;
                    }
                    // Retire the rejected attempt's spend onto the run BEFORE the
                    // reset zeroes the row — the tokens were really burned. Without
                    // this, `recompute_run_cost` (retired + live-stage sum) silently
                    // drops them from `runs.cost_usd` and the savings baseline, and
                    // repeated rejects can keep a run under its budget cap while
                    // real money is spent. Mirrors the Resume / loop_back / rerun arms.
                    self.db.lock().retire_stage_cost(
                        run_id,
                        s.cost_usd,
                        s.input_tokens,
                        s.output_tokens,
                    )?;
                    if let Some(mt) = max_turns_override {
                        self.db.lock().set_stage_max_iterations(&s.id, mt)?;
                    }
                    self.db.lock().set_stage_resume_pending(&s.id, false)?;
                    // Reject means "start over with feedback" — never continue
                    // the rejected attempt's conversation (and a model override
                    // would replay another model's transcript).
                    self.db.lock().set_stage_blocked_transcript(&s.id, None)?;
                    self.db.lock().reset_run_stage(
                        &s.id,
                        model_override.as_deref(),
                        feedback.as_deref(),
                    )?;
                    self.note_decision(run_id, Some(s), "reject");
                    self.recompute_run_cost(run_id)?;
                }
            }
            CheckpointAction::Resume { max_turns_override }
            | CheckpointAction::DropDeferredCall { max_turns_override } => {
                // Recover a transient/infra halt: re-run the SAME stage without
                // treating its output as wrong. Only a failed stage can resume —
                // an awaiting_checkpoint stage isn't a failure, so this is a no-op
                // there. The prior attempt is archived (evidence) and its spend
                // retired so the cost meter stays truthful, then the stage resets
                // to pending and the drive re-runs it. The worktree is untouched,
                // so a code stage picks up from the files already on disk.
                // For a CLI stage with a session id, resume_pending is set so the
                // next run uses `--resume` to continue the same Claude session.
                // An API stage that failed UNFINISHED left its conversation in
                // `blocked_transcript` (which this reset deliberately preserves;
                // consume-once in `run_stage_once` clears it) — the re-run
                // CONTINUES that conversation instead of starting over.
                // Resuming a plan-limited stage resumes EVERY plan-limited
                // stage of the run: they hit the same wall and the window that
                // reset reopens for all of them (#731).
                let targets: Vec<&crate::db::RunStageRow> = match &blocked {
                    Some(b) if plan_stage(b) => stages.iter().filter(|s| plan_stage(s)).collect(),
                    Some(b) => vec![b],
                    None => Vec::new(),
                };
                for s in targets {
                    if s.status == "failed" {
                        self.resume_failed_stage(run_id, s, max_turns_override, drop_deferred)?;
                    }
                }
            }
            CheckpointAction::ContinueOnThisAccount { max_turns_override } => {
                // Checked above: a failed stage with a resumable session.
                // The journal says the account changed mid-stage, before the
                // resumed run's own entries.
                if let Some(s) = &blocked {
                    self.resume_failed_stage_with(run_id, s, max_turns_override, false, true)?;
                    self.journal_notice(run_id, &s.id, crate::orchestrator::cli_runner::ACCOUNT_SWITCH_CONTINUED_NOTICE);
                }
            }
            CheckpointAction::StartFresh { max_turns_override } => {
                // A Re-run that keeps the feedback: what the refused resume
                // carried (an answered question's decisions, say), after what
                // the session it can't continue was given (a review's
                // findings). The fresh attempt gets it all in its prompt. The
                // worktree is kept; the refused session is not, or a Stop
                // before the new one reports would offer to resume it.
                if let Some(s) = &blocked {
                    let held = self.db.lock().get_stage_resume_feedback(&s.id)?;
                    let feedback = join_feedback(held.as_deref(), s.feedback.as_deref());
                    self.db.lock().archive_stage_attempt(s, None)?;
                    self.db.lock().retire_stage_cost(run_id, s.cost_usd, s.input_tokens, s.output_tokens)?;
                    if let Some(mt) = max_turns_override {
                        self.db.lock().set_stage_max_iterations(&s.id, mt)?;
                    }
                    self.db.lock().set_stage_session(&s.id, None)?;
                    self.db.lock().set_stage_resume_pending(&s.id, false)?;
                    self.db.lock().set_stage_account_switch(&s.id, false)?;
                    self.db.lock().set_stage_drop_deferred(&s.id, false)?;
                    self.db.lock().set_stage_blocked_transcript(&s.id, None)?;
                    self.db.lock().reset_run_stage(&s.id, None, feedback.as_deref())?;
                    self.note_decision(run_id, Some(s), "reject");
                    self.recompute_run_cost(run_id)?;
                }
            }
            CheckpointAction::Discard => {
                // Revert the worktree to the failed stage's baseline commit,
                // dropping only the changes this stage introduced. The stage
                // stays failed and the run stays paused at the same checkpoint
                // (drive_inner sees the failed stage and returns Paused immediately).
                if let Some(s) = &blocked {
                    if let Some(baseline) = s.baseline_commit.clone() {
                        let run = self.db.lock().get_run(run_id)?
                            .ok_or_else(|| crate::error::AppError::Other("run not found".into()))?;
                        let ws = self.workspace_path(&run)?;
                        match crate::orchestrator::git_baseline::restore_baseline(&ws, &baseline) {
                            Ok(()) => {
                                self.record_halt_entry(run_id, &s.id, "changes discarded — worktree reverted to the stage baseline", true);
                                // What it checked is gone with its changes.
                                self.db.lock().set_run_stage_evidence(&s.id, None)?;
                                self.note_decision(run_id, Some(s), "discard");
                            }
                            Err(e) => self.record_halt(run_id, &s.id, &format!("discard failed — {e}")),
                        }
                    }
                }
            }
            CheckpointAction::SendBack { feedback } => {
                if let Some(review) = &blocked {
                    // Only a review parked at its checkpoint can be sent back. A failed
                    // stage is recovered via Reject/re-run, not SendBack → no-op here.
                    // A budget-parked stage (never started: no started_at, no artifact)
                    // has produced nothing to send back — leave it parked; Approve is
                    // the only override and Reject re-parks.
                    let budget_parked = review.started_at.is_none() && review.artifact.is_none();
                    if review.status == "awaiting_checkpoint" && !budget_parked {
                        let can_loop = match review.loop_target_position {
                            Some(target_pos) => {
                                target_pos < review.position
                                    && review.loop_iterations < review.loop_max_iterations
                            }
                            None => false,
                        };
                        if can_loop {
                            // Forward the review's findings to the target (the reset is
                            // about to erase them), with the user's note appended.
                            let findings = review
                                .artifact
                                .as_deref()
                                .and_then(|j| serde_json::from_str::<serde_json::Value>(j).ok())
                                .and_then(|v| {
                                    v.get("text").and_then(|t| t.as_str()).map(str::to_string)
                                })
                                .filter(|t| !t.trim().is_empty());
                            let note = feedback
                                .as_deref()
                                .map(str::trim)
                                .filter(|n| !n.is_empty());
                            let composed = match (findings, note) {
                                (Some(f), Some(n)) => Some(format!("{f}\n\nDirector's note: {n}")),
                                (Some(f), None) => Some(f),
                                (None, Some(n)) => Some(n.to_string()),
                                (None, None) => None,
                            };
                            self.loop_back(run_id, review, composed.as_deref(), true)?;
                            self.note_decision(run_id, Some(review), "send_back");
                        } else if self.first_build_send_back(run_id, review, feedback.as_deref())? {
                            // A First build's last gate: Ask for changes sends
                            // the run back to First increment (#1318, F).
                            self.note_decision(run_id, Some(review), "send_back");
                        } else {
                            // No usable loop (no/invalid target or cap reached) → accept the review.
                            self.db.lock().set_run_stage_status(&review.id, "done")?;
                            // Recorded as what it did: the review was accepted.
                            self.note_decision(run_id, Some(review), "accept");
                        }
                    }
                }
            }
        }

        Ok(Some(budget_override))
    }

    /// Validate + perform the synchronous reset for a director-initiated
    /// re-run: guard checks, then archiving/retiring the target..downstream
    /// range via `archive_and_reset_stage`, clearing CLI sessions/resume
    /// flags and loop counters for that range, and reopening the run.
    /// Synchronous and fast (no agent work), so a Tauri command can surface a
    /// guard rejection to the frontend immediately, before the (potentially
    /// long) resumed drive runs in the background.
    ///
    /// On success this claims — and KEEPS claimed — this run's `active` slot:
    /// the caller is responsible for releasing it once the resumed drive
    /// finishes (see `rerun_from_stage` below and `resume_claimed_drive`,
    /// used by `commands::rerun_from_stage`). That makes "validate + reset +
    /// resume" one atomic per-run section end to end — neither a concurrent
    /// `resolve_checkpoint` nor a second `rerun_from_stage` can interleave
    /// with it (see `ActiveGuard`/`claim_active`). On failure the claim is
    /// released immediately — nothing to hand off.
    pub(crate) fn prepare_rerun(
        &self,
        run_id: &str,
        stage_id: &str,
        patch: Option<&crate::orchestrator::types::StageRerunPatch>,
    ) -> AppResult<()> {
        // `claim_active` excludes a concurrent IN-PROCESS drive, but a
        // DETACHED worker drives cross-process and never enters the `active`
        // set — so the claim alone would let a re-run reset the very stage
        // rows a live worker is writing (cross-process corruption). The lease
        // is the cross-process interlock; refuse while one is live. (Mirrors
        // the `worker_lease_fresh` guard in `commands::start_run`.)
        if self.db.lock().worker_lease_fresh(run_id)? {
            return Err(AppError::Other(
                "this run is executing in the background — stop it first".into(),
            ));
        }
        // A re-run that would put a stage on Codex in a Routine's run that
        // ships nothing (#1275).
        crate::orchestrator::launch::refuse_edit_in_ship_nothing(&self.db, run_id, stage_id, patch.and_then(|p| p.agent_model.as_deref()))?;
        let guard =
            self.claim_active(run_id, "this run is executing — stop the current stage first")?;
        let result = self.prepare_rerun_locked(run_id, stage_id, patch);
        if result.is_ok() {
            guard.forget();
        }
        result
    }

    fn prepare_rerun_locked(
        &self,
        run_id: &str,
        stage_id: &str,
        patch: Option<&crate::orchestrator::types::StageRerunPatch>,
    ) -> AppResult<()> {
        let run = self
            .db
            .lock()
            .get_run(run_id)?
            .ok_or_else(|| AppError::Other("run not found".into()))?;
        if run.status == "aborted" {
            return Err(AppError::Other(
                "this run was aborted — start a new run instead".into(),
            ));
        }
        let stages = self.db.lock().list_run_stages(run_id)?;
        let target = stages
            .iter()
            .find(|s| s.id == stage_id)
            .ok_or_else(|| AppError::Other("stage not found".into()))?;
        if !matches!(target.status.as_str(), "done" | "failed") {
            return Err(AppError::Other(
                "re-run applies to a finished stage — resolve the checkpoint or stop the stage first".into(),
            ));
        }
        // Validate the director's hot-edit BEFORE resetting anything, so a bad
        // patch (e.g. loop mode on a non-looping stage) rejects cleanly and
        // leaves every stage exactly as it was.
        if let Some(p) = patch {
            crate::db::Db::validate_stage_patch_fields(
                target.loop_target_position,
                target.loop_max_iterations,
                p.loop_mode.as_deref(),
                p.agent_model.as_deref(),
            )?;
        }

        // Downstream stages may still be parked awaiting a checkpoint (e.g. a
        // later review) — resetting them to pending invalidates that park;
        // it re-gates on its own `checkpoint`/loop config when re-reached.
        let range = downstream_of(&stages, target.position);
        for s in &range {
            self.archive_and_reset_stage(run_id, s, None, None, false)?;
            // `reset_run_stage` deliberately preserves session/resume/loop
            // state (loop-back relies on that) — a re-run wants the opposite:
            // never resume the old CLI session, start the loop fresh, and
            // never continue a stale ask_director conversation.
            self.db.lock().set_stage_session(&s.id, None)?;
            self.db.lock().set_stage_resume_pending(&s.id, false)?;
            self.db.lock().set_stage_loop_iterations(&s.id, 0)?;
            self.db.lock().set_stage_blocked_transcript(&s.id, None)?;
        }
        // The target is back to pending + un-started, so the no-guard applier
        // is safe here; the re-driven stage builds its StageSpec from this row
        // and picks the edits up. Applied before the drive resumes — the two
        // are one atomic per-run section under the caller's active-slot claim.
        if let Some(p) = patch {
            self.db.lock().apply_run_stage_patch(
                stage_id,
                p.checkpoint,
                p.instructions.as_deref(),
                p.agent_model.as_deref(),
                p.max_iterations,
                p.loop_mode.as_deref(),
            )?;
        }
        // A Claude plan park (#731) whose plan-limited stages this re-run
        // reset has nothing left to wait for: end it, or the scheduled resume
        // would claim a run that is no longer parked. The director acted, so
        // the automatic-resume allowance starts fresh either way.
        let plan_left = self.db.lock().list_run_stages(run_id)?.iter().any(|s| {
            s.status == "failed" && s.error.as_deref().is_some_and(crate::orchestrator::cli_runner::is_plan_limit)
        });
        if !plan_left {
            self.db.lock().clear_run_plan_wait(run_id)?;
        }
        self.db.lock().reset_plan_resume_count(run_id)?;
        // `archive_and_reset_stage` already retired each stage's spend onto
        // the run (append, never reset) — recompute folds that in.
        self.recompute_run_cost(run_id)?;
        self.db.lock().reopen_run(run_id)?;
        // A re-run of a first build goes step by step, and so does the rest
        // of the run (#1318): the stages it reset get their gates back,
        // whether the posture ends here or ended before.
        let posture = self.db.lock().run_posture(run_id)?;
        if posture.as_deref() == Some(first_build::POSTURE) {
            self.end_first_build(run_id, Some(stage_id), first_build::RERAN)?;
        } else if self.db.lock().is_first_build_pipeline(&run.pipeline_id)? {
            self.db.lock().gate_unfinished_stages(run_id)?;
        }
        self.emit_run_update(run_id);
        Ok(())
    }

    /// Re-run a finished stage — and everything downstream of it — in place:
    /// same pipeline row, same run, no restart, no reload. Used directly by
    /// tests (fully awaited, deterministic); the Tauri command instead calls
    /// `prepare_rerun` synchronously and resumes via `resume_claimed_drive` in
    /// the background, so a guard rejection surfaces immediately without
    /// blocking on the (possibly long) re-drive.
    pub async fn rerun_from_stage(
        &self,
        run_id: &str,
        stage_id: &str,
        patch: Option<&crate::orchestrator::types::StageRerunPatch>,
    ) -> AppResult<RunStatus> {
        self.prepare_rerun(run_id, stage_id, patch)?;
        let result = self.drive_inner(run_id, false).await;
        self.active.lock().remove(run_id);
        result
    }

    /// Spawn the resumed drive assuming the caller (`prepare_rerun`, called
    /// synchronously just before this) already holds this run's `active`
    /// claim — releases it once the drive finishes. Distinct from
    /// `start_run`, which claims for itself: the two must never be chained
    /// for the same call, or the claim would be taken twice and the second
    /// attempt would reject with "run is already executing".
    pub fn resume_claimed_drive(self: Arc<Self>, run_id: String) {
        tokio::spawn(async move {
            let result = self.drive_inner(&run_id, false).await;
            self.active.lock().remove(&run_id);
            if let Err(e) = result {
                tracing::error!(run_id = %run_id, error = %e, "rerun drive failed");
                self.events.emit(
                    "run://error",
                    serde_json::json!({ "runId": run_id, "error": e.to_string() }),
                );
            }
        });
    }

    /// Release this run's in-process `active` claim — used when a detached
    /// worker takes over the drive after an app-side preparation (re-run)
    /// that deliberately kept the claim.
    pub fn release_active(&self, run_id: &str) {
        self.active.lock().remove(run_id);
    }

    /// The shared DB handle — for the routine scheduler (`crate::routines`),
    /// which is a sibling module and can't reach the private field.
    pub(crate) fn db(&self) -> &Arc<Mutex<Db>> {
        &self.db
    }

    /// The event sink — for the routine scheduler's fire-phase events.
    pub(crate) fn events(&self) -> &Arc<dyn EventSink> {
        &self.events
    }

    /// Remember that the next park of this (detached) run was the director's
    /// own pause request — the bridge reads this to emit the checkpoint with
    /// reason "director" (never ping the user for their own hand).
    pub fn note_director_pause(&self, run_id: &str) {
        self.director_pauses.lock().insert(run_id.to_string());
    }

    /// While a batch of a Routine's run launched outside the ship-nothing
    /// posture runs, check every [`POSTURE_WATCH_SECS`] whether its workspace's
    /// mission has come to hold it (#1275, `launch::routines_ship_nothing`); if
    /// it has, raise the batch's `cancel` flag, as Stop does, and `tightened`.
    /// `None` when the batch launched in the posture already, and for a run a
    /// person started, which no mission holds (#2155). The caller aborts the
    /// task once the batch is done. Runs in the app and in the detached worker
    /// alike.
    fn watch_posture(
        &self,
        run: &crate::db::RunRow,
        cancel: &Arc<std::sync::atomic::AtomicBool>,
        tightened: &Arc<std::sync::atomic::AtomicBool>,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let ships = |db: &Mutex<Db>, ws: &str| crate::orchestrator::launch::routines_ship_nothing(&db.lock(), ws);
        // A stamp that can't be read is watched as a Routine's.
        let routine = self.db.lock().run_routine_id(&run.id).map_or(true, |id| id.is_some());
        if !routine || ships(&self.db, &run.workspace_id) {
            return None;
        }
        let (db, ws, cancel, tightened) = (Arc::clone(&self.db), run.workspace_id.clone(), Arc::clone(cancel), Arc::clone(tightened));
        Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(POSTURE_WATCH_SECS)).await;
                if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
                if ships(&db, &ws) {
                    tightened.store(true, std::sync::atomic::Ordering::Relaxed);
                    cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                    return;
                }
            }
        }))
    }

    pub async fn abort_run(&self, run_id: &str) -> AppResult<()> {
        // The director's abort is a decision on the run (#1425), recorded
        // with the stage that was waiting for them, if one was. Dropping a
        // draft that never started, or aborting an ended run, isn't. What
        // the record needs is read before the status changes, and never
        // fatally: a failed read only leaves the abort unrecorded.
        let open = self.run_is_open(run_id);
        let waiting = if open {
            self.db
                .lock()
                .list_run_stages(run_id)
                .ok()
                .and_then(|stages| stages.into_iter().find(|s| s.status == "awaiting_checkpoint" || s.status == "failed"))
        } else {
            None
        };
        self.db.lock().set_run_status(run_id, "aborted", true)?;
        self.db.lock().clear_run_plan_wait(run_id)?;
        // Aborting must kill in-flight work, not just mark the DB: the drive
        // loop only checks the status BETWEEN stages.
        self.stop_current_stage(run_id)?;
        self.emit_run_update(run_id);
        self.sync_run_history(run_id);
        // Recorded once the abort has taken effect; best-effort.
        if open {
            self.note_decision(run_id, waiting.as_ref(), "abort");
        }
        Ok(())
    }

    /// Returns `true` when another run in the same workspace is currently
    /// `running` or `paused` (i.e. executing or suspended mid-run).
    ///
    /// `draft`, `completed`, and `aborted` statuses are never considered
    /// executing. A run is never considered concurrent with itself.
    pub async fn has_concurrent_run(&self, run_id: &str) -> AppResult<bool> {
        let db = self.db.lock();
        let Some(run) = db.get_run(run_id)? else { return Ok(false) };
        drop(db);
        let peers = self.db.lock().list_runs(&run.workspace_id)?;
        let blocked = peers.iter().any(|r| {
            r.id != run_id
                && (r.status == "running" || r.status == "paused")
        });
        Ok(blocked)
    }

    /// Spawn the drive as a background task (production entry point).
    pub fn start_run(self: Arc<Self>, run_id: String) {
        self.spawn_drive(run_id, false);
    }

    /// Spawn an in-process drive segment in the background. `skip_budget_once`
    /// mirrors `run_to_pause_with` — the fallback path for a detached resolve
    /// whose worker failed to spawn still honors the budget override.
    pub fn spawn_drive(self: Arc<Self>, run_id: String, skip_budget_once: bool) {
        tokio::spawn(async move {
            if let Err(e) = self.run_to_pause_with(&run_id, skip_budget_once).await {
                tracing::error!(run_id = %run_id, error = %e, "run drive failed");
                self.events.emit(
                    "run://error",
                    serde_json::json!({ "runId": run_id, "error": e.to_string() }),
                );
            }
        });
    }

    /// Spawn a checkpoint resolution in the background, emitting run://error on
    /// failure. `stage_id` scopes the target (the escape-valve answer path passes
    /// its validated id; the plain checkpoint path passes `None`).
    pub fn spawn_resolve_checkpoint(
        self: Arc<Self>,
        run_id: String,
        stage_id: Option<String>,
        action: CheckpointAction,
    ) {
        tokio::spawn(async move {
            if let Err(e) = self
                .resolve_checkpoint_scoped(&run_id, stage_id.as_deref(), action)
                .await
            {
                tracing::error!(run_id = %run_id, error = %e, "resolve_checkpoint failed");
                self.events.emit(
                    "run://error",
                    serde_json::json!({ "runId": run_id, "error": e.to_string() }),
                );
            }
        });
    }
}

/// How a held stage reads in the journal: "the pull request", "the merge",
/// "the release", else "the <label> stage".
pub(crate) fn secret_hold_stage_label(role: &str, label: &str) -> String {
    match role {
        "pull_request" => "the pull request".into(),
        "merge" => "the merge".into(),
        "release" => "the release".into(),
        _ => format!("the {} stage", label.to_lowercase()),
    }
}
