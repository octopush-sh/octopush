//! The First build posture (#1318, slice B2): the one crew that runs on its
//! own, inside the boundary slice B1 proves (`orchestrator::boundary`).
//!
//! A run carries the posture (`runs.posture = first_build`) only when it was
//! created as a First build (`Db::create_first_build_run`) and every fact
//! [`refusal`] checks holds: the First build crew, a new project born from a
//! prompt or a template, its own folder, the sandbox on, a budget, and every
//! stage on an API model Octopush can price or on a local one. The facts are
//! checked when the run is created, when it is launched
//! (`launch::launch_run`) and before every stage
//! (`Orchestrator::first_build_gate`). The first time one fails, the posture
//! ends for good (`Orchestrator::end_first_build`): every stage left gets a
//! gate, and the journal says why.
//!
//! While it holds:
//! - each drive segment proves the boundary first (`Boundary::self_test`)
//!   and writes the proof to the journal; an unproven boundary ends the
//!   posture before a stage starts;
//! - a stage's workspace tools are [`StageTools`]: commands through
//!   `Boundary::proven_command` (the profile the proof proved, or nothing),
//!   reads through `chat_engine::execute_tool_confined`, and writes and
//!   edits through one descriptor checked where the system says it is
//!   ([`open_for_write`]). No MCP tool, no peer consultation and no
//!   in-process web tool is offered ([`STAGE_TOOLS`], [`FirstBuildGate`]);
//! - the run ships nothing: `ShipNothingGate` on every call, the process
//!   barrier on every command, `launch::refuse_in_ship_nothing`;
//! - the drive decides on its own only what [`auto_decision`] lists, each
//!   decision a `continued on its own` journal entry. Everything else parks
//!   as it does in any run: the budget, a question, the secret guard, the
//!   director's pause, a plan limit, a stage that fails again.

use crate::db::{Db, RunRow, RunStageRow};
use crate::error::{AppError, AppResult};
use crate::file_seen::FileSeen;
use crate::orchestrator::agentic::ToolGate;
use crate::orchestrator::boundary::{Boundary, BoundaryProof, Outcome};
use crate::orchestrator::types::CheckpointAction;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

/// The value of `runs.posture` for a First build.
pub const POSTURE: &str = "first_build";

/// The builtin crew a First build runs.
pub const PIPELINE_NAME: &str = "First build";

/// Every tool a first-build stage may be offered: the workspace file tools
/// and `run_command`, nothing else (the loop adds `ask_director` and, on the
/// review, `submit_verdict`).
pub const STAGE_TOOLS: [&str; 7] = ["read_file", "list_files", "grep", "glob", "write_file", "edit_file", "run_command"];

/// The review stage's allowlist: [`STAGE_TOOLS`] without the file writers
/// (a review role is read-only anyway).
pub const REVIEW_TOOLS: [&str; 5] = ["read_file", "list_files", "grep", "glob", "run_command"];

/// The position Ask for changes sends a First build back to: First
/// increment, the first writer after Scaffold.
pub const CHANGES_FROM_POSITION: i64 = 2;

/// What every stage of the First build crew is told about how it runs.
pub const STAGE_RULES: &str = "How this build runs: on its own inside a sandbox, with one decision by the director at the \
     end. Where you would ask a question, take your own recommended default and say which one you took. Ask with \
     ask_director only about a credential, the network or anything outside this project. Commands have no network \
     except this Mac's localhost, so build with what the standard toolchain already provides and download nothing. \
     Never push, publish or deploy anything: the work stays in this local repository.";

/// Why a run of the First build crew can't be made without the posture.
pub const NEEDS_POSTURE: &str = "The First build crew runs only as a new project's first build. Use Greenfield to \
     direct every gate.";

/// The reason the director's "Take it step by step" gives.
pub const STEP_BY_STEP: &str = "You chose to take it step by step.";

/// The reason turning the sandbox off gives.
pub const SANDBOX_OFF: &str = "The sandbox was turned off.";

/// Where the app keeps how many review loops a run took before its
/// **Ask for changes** rounds reset the review's count (`app_meta`).
pub fn earlier_loops_key(run_id: &str) -> String {
    format!("first_build_loops:{run_id}")
}

/// The review loops run `run_id` took in rounds since sent back; 0 when
/// none, or when the count can't be read.
pub fn earlier_loops(db: &Db, run_id: &str) -> i64 {
    db.meta_get(&earlier_loops_key(run_id)).ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(0)
}

/// Why anything but keeping it or asking for changes is refused at a First
/// build's last gate (#1318, B4): the build ends at one decision.
pub const FINAL_GATE_ONLY: &str = "A first build ends at one decision: keep it, or ask for changes.";

/// Why a re-run ends the posture: a re-run is the director's own step,
/// outside the one decision a first build ends at, and once a run has begun
/// its project's newness is no longer judged (#1318).
pub const RERAN: &str = "You re-ran a stage.";

/// What a command that the sandbox refused is told, so the model stops
/// trying.
const SANDBOX_NOTE: &str = "(This command ran inside the first build's sandbox: it can write only in the project and \
     its own cache and temp folders, it can't read keys, tokens or keychains outside the project folder or any app's \
     settings, and its only network is this Mac's localhost.)";

/// Whether a refused command's text is of one that ran and met the sandbox's
/// boundary on the way, not of one that never started.
pub fn ran_in_sandbox(text: &str) -> bool {
    text.contains(SANDBOX_NOTE)
}

/// The message of `e`, without the `other: ` its display adds.
fn message(e: &AppError) -> String {
    match e {
        AppError::Other(m) => m.clone(),
        other => other.to_string(),
    }
}

/// `text`'s first line, cut short, for a journal line.
fn shown(text: &str) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    crate::chat_engine::truncate_char_safe(line, 120).to_string()
}

// ─── Eligibility ───────────────────────────────────────────────────────────

/// One stage, as the posture's eligibility reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct StageFacts {
    /// Its name, as the run shows it.
    pub label: String,
    /// `api` or `cli`.
    pub substrate: String,
    /// The models it may run on: its own, and its escalation model if any.
    pub models: Vec<String>,
    /// The first of `models` Octopush can neither price nor run locally.
    pub unpriced: Option<String>,
    /// The MCP servers it chose.
    pub mcp_servers: usize,
}

/// Why a project born from a prompt or a template is no longer new (#1318).
/// The `genesis_prompt:` marker says how a project was born and stays for
/// good, so newness is judged on what the project holds now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Grown {
    /// Another run was made in it, in any of its workspaces. Judged before
    /// every batch.
    AnotherRun,
    /// Its history goes past its first commit. Judged until the run begins.
    LaterCommits,
    /// Its folder holds a file its first commit doesn't (an ignored one
    /// too), or one changed since. Judged until the run begins.
    ChangedFiles,
    /// Its folder or history can't be read, so newness can't be told.
    Unreadable,
}

/// What the posture's eligibility is judged on.
#[derive(Debug, Clone, PartialEq)]
pub struct Facts {
    /// The run is of the First build builtin.
    pub first_build_crew: bool,
    /// Its project was born from a prompt or a template (`genesis_prompt:`).
    pub prompt_born: bool,
    /// Why its project is no longer new, if it isn't ([`Grown`]).
    pub grown: Option<Grown>,
    /// Its workspace is the project's own folder.
    pub main_workspace: bool,
    /// The workspace's mission is a build mission with the sandbox on.
    pub sandboxed: bool,
    /// The run's budget, if any.
    pub budget: Option<f64>,
    /// Its last stage keeps its gate: the one decision a First build ends at.
    pub final_gate: bool,
    pub stages: Vec<StageFacts>,
}

/// Why a run with `facts` may not run on its own, or `None` (#1318). The
/// budget is judged only when `need_budget` (a run is created before its
/// budget is given). A plain sentence, for the user and the journal. Pure.
pub fn refusal(facts: &Facts, need_budget: bool) -> Option<String> {
    if !facts.first_build_crew {
        return Some("A first build runs only the First build crew.".into());
    }
    if !facts.prompt_born {
        return Some("A first build runs only on a new project made from a prompt or a template.".into());
    }
    if let Some(grown) = facts.grown {
        let why = match grown {
            Grown::AnotherRun => "this one already has another run",
            Grown::LaterCommits => "this one has commits after its first",
            Grown::ChangedFiles => "this one has files that aren't in its first commit",
            Grown::Unreadable => "Octopush can't tell whether this one still is",
        };
        return Some(format!("A first build runs only on a new project, and {why}."));
    }
    if !facts.main_workspace {
        return Some("A first build runs only in the new project's own folder.".into());
    }
    if !facts.sandboxed {
        return Some("A first build runs only with the sandbox on, and this project's sandbox is off.".into());
    }
    if need_budget && !facts.budget.is_some_and(|b| b.is_finite() && b > 0.0) {
        return Some("A first build needs a budget.".into());
    }
    if !facts.final_gate {
        return Some("A first build ends at one decision, and its last stage no longer has its gate.".into());
    }
    for s in &facts.stages {
        if s.substrate != "api" {
            return Some(format!(
                "{} runs on a CLI sign-in. A first build runs on an API key or a local model, so this one goes step by step.",
                s.label
            ));
        }
        if let Some(model) = &s.unpriced {
            return Some(format!("Octopush can't price {model} ({}), so it can't hold the budget.", s.label));
        }
        if s.mcp_servers > 0 {
            return Some(format!("{} uses MCP servers, which a first build doesn't offer.", s.label));
        }
    }
    None
}

/// A stage's name as the run shows it.
fn stage_label(s: &RunStageRow) -> String {
    match s.custom_name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
        Some(name) => name.to_string(),
        None => {
            let words = s.role.replace('_', " ");
            let mut chars = words.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().chain(chars).collect(),
                None => words,
            }
        }
    }
}

/// Whether two folder paths name the same folder.
fn same_folder(a: &str, b: &str) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a.trim_end_matches('/') == b.trim_end_matches('/'),
    }
}

/// The [`Facts`] of run `run_id`, with `priced` saying whether Octopush can
/// price a model or runs it locally. `None` when the run isn't there.
pub fn facts(db: &Db, run_id: &str, priced: &dyn Fn(&str) -> bool) -> AppResult<Option<Facts>> {
    let Some(run) = db.get_run(run_id)? else { return Ok(None) };
    let first_build_crew = db.is_first_build_pipeline(&run.pipeline_id)?;
    let rows = db.list_run_stages(run_id)?;
    let began = rows.iter().any(|s| s.started_at.is_some()) || began_under_proof(&db.first_build_journal(run_id)?);
    let (prompt_born, grown, main_workspace) = match db.get_workspace(&run.workspace_id)? {
        Some(ws) => {
            let born = db.meta_get(&format!("genesis_prompt:{}", ws.project_id))?.is_some();
            let project = db.get_project(&ws.project_id)?;
            let main = match (project.as_ref(), ws.worktree_path.as_deref()) {
                (Some(project), Some(path)) => same_folder(&project.path, path),
                _ => false,
            };
            // Once the run has begun, its folder and history hold the crew's
            // own work; another run is refused whenever it appears.
            let grown = if db.project_has_other_run(&ws.project_id, run_id)? {
                Some(Grown::AnotherRun)
            } else if began {
                None
            } else {
                match &project {
                    Some(project) => grown_since_genesis(Path::new(&project.path)),
                    None => Some(Grown::Unreadable),
                }
            };
            (born, grown, main)
        }
        None => (false, None, false),
    };
    let sandboxed = db
        .active_mission_for_workspace(&run.workspace_id)?
        .is_some_and(|m| m.intent == "build" && m.git_isolation == "worktree" && m.exec_isolation == "sandbox");
    let final_gate = rows.iter().max_by_key(|s| s.position).is_some_and(|s| s.checkpoint);
    let mut stages = Vec::new();
    for s in rows {
        let mut models = vec![s.agent_model.clone()];
        models.extend(s.escalate_model.clone().filter(|m| !m.trim().is_empty()));
        let unpriced = models.iter().find(|m| !priced(m)).cloned();
        stages.push(StageFacts {
            label: stage_label(&s),
            substrate: s.substrate.clone(),
            models,
            unpriced,
            mcp_servers: db.get_stage_mcp_servers(&s.id)?.len(),
        });
    }
    Ok(Some(Facts { first_build_crew, prompt_born, grown, main_workspace, sandboxed, budget: run.budget_usd, final_gate, stages }))
}

/// Whether the journal holds a boundary that was proven: one is recorded
/// right before a stage starts under it, so the run has begun. Pure.
fn began_under_proof(entries: &[String]) -> bool {
    entries.iter().filter_map(|raw| serde_json::from_str::<Value>(raw).ok()).any(|v| {
        v.get("kind").and_then(Value::as_str) == Some("boundary") && v.get("proven").and_then(Value::as_bool) == Some(true)
    })
}

/// Whether the project in `folder` is still as its genesis left it (#1318):
/// one commit, and a folder that holds nothing that commit doesn't, ignored
/// files included, and nothing changed since. `None` when it is. A folder
/// git can't read, or whose repository isn't its own, is
/// [`Grown::Unreadable`]: the posture fails closed. Finder's `.DS_Store`
/// notes don't count (Finder writes them whenever the folder is looked at).
pub fn grown_since_genesis(folder: &Path) -> Option<Grown> {
    // `open` doesn't look in the folders above: the repository is the
    // folder's own or there is none.
    let Ok(repo) = git2::Repository::open(folder) else { return Some(Grown::Unreadable) };
    let own = repo.workdir().is_some_and(|w| same_folder(&w.to_string_lossy(), &folder.to_string_lossy()));
    if !own {
        return Some(Grown::Unreadable);
    }
    let head = match repo.head().and_then(|h| h.peel_to_commit()) {
        Ok(head) => head,
        Err(_) => return Some(Grown::Unreadable),
    };
    if head.parent_count() > 0 {
        return Some(Grown::LaterCommits);
    }
    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(true)
        .include_ignored(true)
        .recurse_untracked_dirs(false)
        .recurse_ignored_dirs(false)
        .exclude_submodules(false);
    let statuses = match repo.statuses(Some(&mut opts)) {
        Ok(statuses) => statuses,
        Err(_) => return Some(Grown::Unreadable),
    };
    let finder_note = |path: &str| path.trim_end_matches('/').rsplit('/').next() == Some(".DS_Store");
    statuses.iter().any(|entry| !entry.path().is_ok_and(finder_note)).then_some(Grown::ChangedFiles)
}

/// [`refusal`] for run `run_id` as stored now, priced by the model catalog.
/// `budget` replaces the run's stored budget when given (a launch passes
/// the budget it is about to store). A run that isn't there is refused.
pub fn refusal_for_run(db: &Db, run_id: &str, need_budget: bool, budget: Option<f64>) -> AppResult<Option<String>> {
    let router = crate::token_engine::catalog();
    let priced = |model: &str| crate::token_engine::prices_in(router.as_deref(), model).is_some();
    let Some(mut facts) = facts(db, run_id, &priced)? else {
        return Ok(Some("The run wasn't found.".into()));
    };
    if budget.is_some() {
        facts.budget = budget;
    }
    Ok(refusal(&facts, need_budget))
}

/// The launch guard (#1318): a run that carries the posture starts only
/// when [`refusal_for_run`] finds nothing, with `budget` (the one the launch
/// stores) or the run's own. Its reason is the error. A run without the
/// posture passes.
pub fn refuse_launch(db: &Mutex<Db>, run_id: &str, budget: Option<f64>) -> AppResult<()> {
    let db = db.lock();
    if db.run_posture(run_id)?.as_deref() != Some(POSTURE) {
        return Ok(());
    }
    match refusal_for_run(&db, run_id, true, budget)? {
        Some(why) => Err(AppError::Other(why)),
        None => Ok(()),
    }
}

/// A First build keeps its last gate (#1318): a hot edit that would turn
/// it off is refused while the posture holds. (Were it turned off another
/// way, the next stage boundary ends the posture and gates every stage.)
pub fn refuse_ungating(db: &Mutex<Db>, run_id: &str, stage_id: &str) -> AppResult<()> {
    let db = db.lock();
    if db.run_posture(run_id)?.as_deref() != Some(POSTURE) {
        return Ok(());
    }
    let stages = db.list_run_stages(run_id)?;
    if stages.iter().max_by_key(|s| s.position).is_some_and(|s| s.id == stage_id) {
        return Err(AppError::Other("A first build ends at one decision: its last stage keeps its gate.".into()));
    }
    Ok(())
}

// ─── What the posture decides on its own ──────────────────────────────────

/// Why a stage of a First build would stop and wait.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Park {
    /// The automatic review loop reached its cap with changes still asked.
    LoopCapReached,
    /// The review gave no verdict a machine can read.
    NoVerdict,
    /// A stage used its tool turns without finishing; `resumed` when it
    /// already had its one automatic resume.
    TurnsUsed { resumed: bool },
    /// The run's budget, a scope budget, or a Claude Code budget stop.
    Budget,
    /// The crew asked a question (`ask_director`).
    Question,
    /// The secret guard holds a stage.
    SecretHold,
    /// The director asked to pause.
    DirectorPause,
    /// A Claude plan limit.
    PlanLimit,
    /// A stage failed another way.
    Halted,
    /// A gate the crew sets: the last stage's.
    Gate,
    /// The boundary couldn't be set up or proven.
    Boundary,
}

/// What a First build decides on its own at `park` (#1318), or `None`: the
/// park waits for the director as in any run. Only three: a review loop at
/// its cap and a review with no verdict continue (Approve), and a stage
/// that used its tool turns resumes once with a fresh turn budget. Pure.
pub fn auto_decision(park: Park) -> Option<CheckpointAction> {
    match park {
        Park::LoopCapReached | Park::NoVerdict => Some(CheckpointAction::Approve),
        Park::TurnsUsed { resumed: false } => Some(CheckpointAction::Resume { max_turns_override: None }),
        Park::TurnsUsed { resumed: true }
        | Park::Budget
        | Park::Question
        | Park::SecretHold
        | Park::DirectorPause
        | Park::PlanLimit
        | Park::Halted
        | Park::Gate
        | Park::Boundary => None,
    }
}

/// The park a stage that failed with `error` makes; `resumed` when it
/// already had its automatic resume. Pure.
pub fn park_of_failure(error: &str, resumed: bool) -> Park {
    if crate::orchestrator::runner::is_turn_cap_error(error) {
        Park::TurnsUsed { resumed }
    } else if crate::orchestrator::cli_runner::is_plan_limit(error) {
        Park::PlanLimit
    } else if crate::orchestrator::cli_runner::is_budget_stop(error) {
        Park::Budget
    } else {
        Park::Halted
    }
}

// ─── The journal ───────────────────────────────────────────────────────────

/// A first-build journal notice: `kind` its `firstBuild` tag, with an id of
/// its own so it counts once however often it is stored.
fn notice(kind: &str, text: String) -> Value {
    json!({ "kind": "notice", "text": text, "firstBuild": kind, "id": uuid::Uuid::new_v4().to_string() })
}

/// A decision the posture made on its own (`decision`: `continue` or
/// `resume`).
pub fn continued_entry(reason: &str, decision: &str) -> Value {
    let mut entry = notice("continued", format!("continued on its own · {reason}"));
    entry["decision"] = Value::String(decision.to_string());
    entry
}

/// Something the boundary refused (`action`: `read ~/.ssh/config`).
pub fn refused_entry(action: &str) -> Value {
    notice("refused", format!("refused by the sandbox · {action}"))
}

/// The posture ended, and why (a sentence).
pub fn ended_entry(reason: &str) -> Value {
    notice("ended", format!("{reason} This build no longer runs on its own: every next stage waits for you."))
}

/// Why a proof doesn't prove the boundary, as a sentence. Pure.
pub fn unproven_reason(proof: &BoundaryProof) -> String {
    let failed: Vec<String> = proof
        .probes
        .iter()
        .filter_map(|r| match &r.outcome {
            Outcome::Refused => None,
            Outcome::Allowed => Some(format!("{} got through", r.probe.label())),
            Outcome::Unproven(why) => Some(format!("{} proved nothing ({why})", r.probe.label())),
        })
        .collect();
    if failed.is_empty() {
        "The sandbox couldn't be proven: not every check ran.".into()
    } else {
        format!("The sandbox couldn't be proven: {}.", failed.join("; "))
    }
}

/// What a run's journal says about its First build: the decisions it made
/// on its own, the refusals of its boundary, each counted once, and its
/// latest boundary proof.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Tally {
    pub auto_decisions: usize,
    pub boundary_refusals: usize,
    pub proof: Option<Value>,
}

/// The [`Tally`] of `entries` (stored journal entries, oldest first,
/// `Db::first_build_journal`). Pure.
pub fn tally(entries: &[String]) -> Tally {
    let mut continued = std::collections::HashSet::new();
    let mut refused = std::collections::HashSet::new();
    let mut proof = None;
    for raw in entries {
        let Ok(v) = serde_json::from_str::<Value>(raw) else { continue };
        if v.get("kind").and_then(Value::as_str) == Some("boundary") {
            proof = Some(v);
            continue;
        }
        let id = v.get("id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| raw.clone());
        match v.get("firstBuild").and_then(Value::as_str) {
            Some("continued") => {
                continued.insert(id);
            }
            Some("refused") => {
                refused.insert(id);
            }
            _ => {}
        }
    }
    Tally { auto_decisions: continued.len(), boundary_refusals: refused.len(), proof }
}

/// Whether a stage's journal holds its automatic resume. Pure.
pub fn auto_resumed(entries: &[String]) -> bool {
    entries.iter().filter_map(|raw| serde_json::from_str::<Value>(raw).ok()).any(|v| {
        v.get("firstBuild").and_then(Value::as_str) == Some("continued")
            && v.get("decision").and_then(Value::as_str) == Some("resume")
    })
}

/// How many files the project at `path` holds (its own `.gitignore`
/// respected, `.git` left out), counted up to `cap`: `None` past it.
pub fn project_files(path: &Path, cap: usize) -> Option<usize> {
    let files = crate::project_contents::walk(path).build().flatten().filter(|e| e.file_type().is_some_and(|t| t.is_file()));
    Some(files.take(cap + 1).count()).filter(|n| *n <= cap)
}

// ─── A first-build stage's tools ──────────────────────────────────────────

/// What a first-build tool call did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Done {
    pub text: String,
    pub ok: bool,
    /// What the boundary refused, in a few words, for the journal.
    pub refused: Option<String>,
    /// The exit code of a command that ended by itself, when it is its own.
    pub exit: Option<i32>,
}

impl Done {
    fn ok(text: String) -> Self {
        Self { text, ok: true, refused: None, exit: None }
    }
    fn failed(text: String) -> Self {
        Self { text, ok: false, refused: None, exit: None }
    }
    fn refused(text: String, action: String) -> Self {
        Self { text, ok: false, refused: Some(action), exit: None }
    }
    /// `cmd` came to its end, and printed `out`: it ran ([`Self::ran`]), unless
    /// `never_ran` says of what it printed that its sandbox didn't start it.
    /// The boundary refused nothing then, so its receipt counts nothing.
    fn ended(cmd: &str, out: String, exit: Option<i32>, never_ran: impl FnOnce(&str) -> Option<String>) -> Self {
        match (exit != Some(0)).then(|| never_ran(&out)).flatten() {
            Some(why) => Self::failed(why),
            None => Self::ran(cmd, out, exit),
        }
    }
    /// `cmd` ran, and printed `out`. One that met the boundary on the way has
    /// no exit of its own: it may be the boundary's.
    fn ran(cmd: &str, mut out: String, exit: Option<i32>) -> Self {
        let ok = exit == Some(0);
        let refused = !ok && out.contains("Operation not permitted");
        if refused {
            if !out.ends_with('\n') {
                out.push('\n');
            }
            out.push_str(SANDBOX_NOTE);
        }
        let text = crate::chat_history::command_excerpt(&out, crate::chat_history::COMMAND_SHOWN_BYTES, !ok, "");
        Self { text, ok, refused: refused.then(|| format!("run {}", shown(cmd))), exit: exit.filter(|_| !refused) }
    }
}

/// The answer to a tool a first build doesn't offer.
pub fn not_offered(name: &str) -> String {
    format!("Not available in a first build: `{name}`. This build can use only the workspace file tools and run_command.")
}

/// The refusal a confined write gives (#1318): it names the path as asked
/// and nothing else, not what is there and not whether anything is.
pub fn write_refusal(path: &str) -> String {
    format!("Refused by the sandbox: {path} is outside what this stage can write (the project folder, apart from any .git in it).")
}

/// The roots a confined write checks against: `roots` as given and as
/// realpaths, and `workspace` as named when it is one of them.
fn write_roots_for(workspace: &Path, roots: &[String]) -> Vec<PathBuf> {
    let mut all = crate::chat_engine::confined_roots(roots);
    if let Ok(real) = std::fs::canonicalize(workspace) {
        if all.contains(&real) && !all.iter().any(|r| r == workspace) {
            all.push(workspace.to_path_buf());
        }
    }
    all
}

/// Whether `name` is `.git` as the volume compares names
/// (`name_fold::fold`, #1270): `.GIT`, `.Git` and every other spelling that
/// folds the same name the same entry.
fn is_git_name(name: &std::ffi::OsStr) -> bool {
    crate::name_fold::fold(&name.to_string_lossy()) == ".git"
}

/// Whether `path`, below a root of `roots` that holds it, passes through a
/// `.git` at any depth (#1318). The first build's profile denies writes
/// under every `.git` in the project, nested ones too: a repository planted
/// in a subfolder (`sub/.git/config`, `sub/.git/hooks/…`, or a `sub/.git`
/// file pointing elsewhere) would run its config or hooks unsandboxed the
/// next time git looks there. The in-process writes refuse the same paths,
/// so they are never weaker than the proven profile.
fn in_git(path: &Path, roots: &[PathBuf]) -> bool {
    use std::path::Component;
    roots.iter().any(|r| {
        path.strip_prefix(r)
            .is_ok_and(|rest| rest.components().any(|c| matches!(c, Component::Normal(n) if is_git_name(n))))
    })
}

/// Whether a write of `path` (joined to `workspace` unless absolute) names
/// no `.git` on the way and lands, as far as it exists, inside `roots` and
/// outside every `.git` in them. Metadata only, nothing is made; the open
/// that follows checks again.
fn write_target_inside(workspace: &Path, path: &str, roots: &[PathBuf]) -> bool {
    if in_git(&workspace.join(path), roots) {
        return false;
    }
    match crate::chat_engine::confined_read_target(workspace, path, roots) {
        Ok(target) => !in_git(&target, roots),
        Err(_) => false,
    }
}

/// Why a confined write didn't open its file.
#[derive(Debug)]
pub enum Open {
    /// Outside the roots, in or named a `.git` (at any depth), behind a link that leads out or
    /// doesn't resolve, or a file with other names too (a hard link).
    Refused,
    /// Inside, but it failed: a folder where a file was asked, a file to
    /// edit that isn't there, a permission.
    Failed(std::io::Error),
}

#[cfg(unix)]
fn c_name(name: &std::ffi::OsStr) -> std::io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(name.as_bytes())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "the path holds a NUL byte"))
}

/// `openat(dir, name, flags | O_CLOEXEC, mode)`.
#[cfg(unix)]
fn open_at(dir: &std::fs::File, name: &std::ffi::OsStr, flags: libc::c_int, mode: libc::c_uint) -> std::io::Result<std::fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let name = c_name(name)?;
    // SAFETY: `dir` is an open descriptor and `name` a NUL-terminated string
    // that outlives the call.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags | libc::O_CLOEXEC, mode) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `fd` was just opened here, and nothing else owns it.
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// Whether `name` in `dir` is a link (not followed).
#[cfg(unix)]
fn is_link_at(dir: &std::fs::File, name: &std::ffi::OsStr) -> bool {
    use std::os::fd::AsRawFd;
    let Ok(name) = c_name(name) else { return false };
    // SAFETY: `stat` is plain data; all zeroes is a valid value of it.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: `dir` is an open descriptor, `name` NUL-terminated and `st` a
    // writable `stat`.
    let rc = unsafe { libc::fstatat(dir.as_raw_fd(), name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) };
    rc == 0 && (st.st_mode & libc::S_IFMT) == libc::S_IFLNK
}

/// `mkdirat(dir, name, 0755)`; a folder made meanwhile counts as made.
#[cfg(unix)]
fn make_folder_at(dir: &std::fs::File, name: &std::ffi::OsStr) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let name = c_name(name)?;
    // SAFETY: `dir` is an open descriptor and `name` NUL-terminated.
    if unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o755) } == 0 {
        return Ok(());
    }
    let e = std::io::Error::last_os_error();
    if e.raw_os_error() == Some(libc::EEXIST) {
        Ok(())
    } else {
        Err(e)
    }
}

/// `unlinkat(dir, name, 0)`.
#[cfg(unix)]
fn unlink_at(dir: &std::fs::File, name: &std::ffi::OsStr) {
    use std::os::fd::AsRawFd;
    if let Ok(name) = c_name(name) {
        // SAFETY: `dir` is an open descriptor and `name` NUL-terminated.
        unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) };
    }
}

/// The folder at `path`, open.
#[cfg(unix)]
fn open_folder(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY).open(path)
}

/// Refused unless where the system says the open `dir` is lies inside
/// `roots` and outside every `.git` in them.
#[cfg(unix)]
fn check_folder(dir: &std::fs::File, roots: &[PathBuf]) -> Result<(), Open> {
    match crate::chat_engine::opened_path(dir) {
        Ok(real) if crate::chat_engine::under_roots(&real, roots) && !in_git(&real, roots) => Ok(()),
        _ => Err(Open::Refused),
    }
}

/// The folder `name` in `dir`: opened without following a link; a link is
/// followed only to a folder (the caller checks where it is); a missing one
/// is made when `create`.
#[cfg(unix)]
fn step_into(dir: &std::fs::File, name: &std::ffi::OsStr, create: bool) -> Result<std::fs::File, Open> {
    let folder = libc::O_RDONLY | libc::O_DIRECTORY;
    match open_at(dir, name, folder | libc::O_NOFOLLOW, 0) {
        Ok(next) => Ok(next),
        Err(_) if is_link_at(dir, name) => open_at(dir, name, folder, 0).map_err(|_| Open::Refused),
        Err(e) if create && e.raw_os_error() == Some(libc::ENOENT) => {
            make_folder_at(dir, name).map_err(Open::Failed)?;
            open_at(dir, name, folder | libc::O_NOFOLLOW, 0).map_err(Open::Failed)
        }
        Err(e) => Err(Open::Failed(e)),
    }
}

/// Refused unless the open `file` is inside `roots`, outside every `.git`
/// in them, and has no other name (a hard link would write a file elsewhere); it must
/// be a regular file.
#[cfg(unix)]
fn check_file(file: &std::fs::File, roots: &[PathBuf]) -> Result<(), Open> {
    use std::os::unix::fs::MetadataExt;
    let real = crate::chat_engine::opened_path(file).map_err(|_| Open::Refused)?;
    if !crate::chat_engine::under_roots(&real, roots) || in_git(&real, roots) {
        return Err(Open::Refused);
    }
    let meta = file.metadata().map_err(Open::Failed)?;
    if !meta.is_file() {
        return Err(Open::Failed(std::io::Error::other("it isn't a regular file")));
    }
    if meta.nlink() > 1 {
        return Err(Open::Refused);
    }
    Ok(())
}

/// The existing file `name` in `dir`, for reading and writing. A link is
/// followed only when where it leads is inside `roots` (and that is opened
/// without following another link).
#[cfg(unix)]
fn open_existing(dir: &std::fs::File, name: &std::ffi::OsStr, roots: &[PathBuf]) -> Result<std::fs::File, Open> {
    use std::os::unix::fs::OpenOptionsExt;
    match open_at(dir, name, libc::O_RDWR | libc::O_NONBLOCK | libc::O_NOFOLLOW, 0) {
        Ok(file) => Ok(file),
        Err(_) if is_link_at(dir, name) => {
            let here = crate::chat_engine::opened_path(dir).map_err(|_| Open::Refused)?;
            let real = std::fs::canonicalize(here.join(name)).map_err(|_| Open::Refused)?;
            if !crate::chat_engine::under_roots(&real, roots) || in_git(&real, roots) {
                return Err(Open::Refused);
            }
            std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(&real)
                .map_err(|_| Open::Refused)
        }
        Err(e) => Err(Open::Failed(e)),
    }
}

/// The file `name` in `dir`, made when missing and `create`, checked
/// ([`check_file`]). A file this made and then refused is removed.
#[cfg(unix)]
fn open_leaf(dir: &std::fs::File, name: &std::ffi::OsStr, roots: &[PathBuf], create: bool) -> Result<std::fs::File, Open> {
    let (file, made) = if create {
        match open_at(dir, name, libc::O_RDWR | libc::O_NONBLOCK | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW, 0o644) {
            Ok(file) => (file, true),
            Err(e) if e.raw_os_error() == Some(libc::EEXIST) => (open_existing(dir, name, roots)?, false),
            Err(e) => return Err(Open::Failed(e)),
        }
    } else {
        (open_existing(dir, name, roots)?, false)
    };
    if let Err(refused) = check_file(&file, roots) {
        drop(file);
        if made {
            unlink_at(dir, name);
        }
        return Err(refused);
    }
    Ok(file)
}

/// Open `path` (joined to `workspace` unless absolute) to write it, confined
/// to `roots` (#1318, B2): the same one-descriptor rule B1's reads follow.
/// The walk starts at the root the path is under and opens each folder
/// relative to the last one; after every step the system says where the
/// descriptor is (`F_GETPATH`), and the walk is refused the moment that is
/// outside `roots` or inside a `.git` at any depth (a step or a file named
/// `.git`, in any spelling the volume folds to it, is refused before it is
/// opened or made). Missing folders are made (when
/// `create`) only inside a folder already checked, never through a link. The
/// file is made new or opened without following a link (a link inside the
/// roots is followed to its target only when that is inside too), then
/// checked the same way and refused when it has other names. The caller
/// reads and writes only through the descriptor this returns, so a link
/// swapped in after a check can't lead the write out.
#[cfg(unix)]
pub fn open_for_write(workspace: &Path, path: &str, roots: &[PathBuf], create: bool) -> Result<std::fs::File, Open> {
    use std::path::Component;
    let full = workspace.join(path);
    let Some((root, rest)) = roots.iter().find_map(|r| full.strip_prefix(r).ok().map(|rest| (r, rest.to_path_buf()))) else {
        return Err(Open::Refused);
    };
    let mut dir = open_folder(root).map_err(Open::Failed)?;
    check_folder(&dir, roots)?;
    let mut parts: Vec<Component<'_>> = rest.components().collect();
    let name = match parts.pop() {
        Some(Component::Normal(name)) => name.to_os_string(),
        _ => {
            return Err(Open::Failed(std::io::Error::new(std::io::ErrorKind::InvalidInput, "it names a folder, not a file")));
        }
    };
    for part in parts {
        let next = match part {
            Component::CurDir => continue,
            Component::ParentDir => {
                open_at(&dir, std::ffi::OsStr::new(".."), libc::O_RDONLY | libc::O_DIRECTORY, 0).map_err(|_| Open::Refused)?
            }
            // A `.git` is refused by name before anything is opened or made
            // in it, so a refused walk never leaves an empty one behind.
            Component::Normal(name) if is_git_name(name) => return Err(Open::Refused),
            Component::Normal(name) => step_into(&dir, name, create)?,
            Component::RootDir | Component::Prefix(_) => return Err(Open::Refused),
        };
        check_folder(&next, roots)?;
        dir = next;
    }
    if is_git_name(&name) {
        return Err(Open::Refused);
    }
    open_leaf(&dir, &name, roots, create)
}

#[cfg(not(unix))]
pub fn open_for_write(_workspace: &Path, _path: &str, _roots: &[PathBuf], _create: bool) -> Result<std::fs::File, Open> {
    Err(Open::Refused)
}

/// Replace what `file` holds with `content`.
fn replace_contents(mut file: std::fs::File, content: &str) -> std::io::Result<()> {
    use std::io::{Seek, SeekFrom, Write};
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(content.as_bytes())?;
    file.flush()
}

/// `write_file` of `content` to `path`, confined to `roots`
/// ([`open_for_write`]).
pub fn write_confined(workspace: &Path, path: &str, content: &str, roots: &[PathBuf]) -> Done {
    if path.trim().is_empty() {
        return Done::failed("write_file needs a `path`".into());
    }
    let refused = || Done::refused(write_refusal(path), format!("write {}", shown(path)));
    if !write_target_inside(workspace, path, roots) {
        return refused();
    }
    match open_for_write(workspace, path, roots, true) {
        Ok(file) => match replace_contents(file, content) {
            Ok(()) => Done::ok(format!("Wrote {} bytes to {path}", content.len())),
            Err(e) => Done::failed(format!("Error writing {path}: {e}")),
        },
        Err(Open::Refused) => refused(),
        Err(Open::Failed(e)) => Done::failed(format!("Error writing {path}: {e}")),
    }
}

/// `edit_file` of `path` as `input` says, confined to `roots`: read, edited
/// and written back through the one descriptor [`open_for_write`] opened.
pub fn edit_confined(workspace: &Path, path: &str, input: &Value, roots: &[PathBuf]) -> Done {
    use std::io::Read;
    if let Some(problem) = crate::chat_engine::edit_input_problem(input) {
        return Done::failed(problem);
    }
    let refused = || Done::refused(write_refusal(path), format!("edit {}", shown(path)));
    if !write_target_inside(workspace, path, roots) {
        return refused();
    }
    match open_for_write(workspace, path, roots, false) {
        Ok(mut file) => {
            let mut content = String::new();
            if let Err(e) = file.read_to_string(&mut content) {
                return Done::failed(format!("Error reading {path}: {e}"));
            }
            let (updated, replaced) = match crate::chat_engine::apply_edit(&content, input, path) {
                Ok(edit) => edit,
                Err(problem) => return Done::failed(problem),
            };
            match replace_contents(file, &updated) {
                Ok(()) => Done::ok(format!("Edited {path}: replaced {replaced} occurrence(s)")),
                Err(e) => Done::failed(format!("Error writing {path}: {e}")),
            }
        }
        Err(Open::Refused) => refused(),
        Err(Open::Failed(e)) => Done::failed(format!("Error reading {path}: {e}")),
    }
}

/// The tools of a first-build stage (#1318, B2), bound to the proof of its
/// boundary: what the API loop runs instead of `execute_tool_checked` when
/// its gate is a [`FirstBuildGate`].
pub struct StageTools {
    boundary: Arc<Boundary>,
    proof: BoundaryProof,
    read_roots: Vec<String>,
    write_roots: Vec<String>,
}

impl StageTools {
    /// The tools of `boundary`, bound to `proof`. Errors unless `proof`
    /// proved it, or when its read roots can't be set up.
    pub fn new(boundary: Arc<Boundary>, proof: BoundaryProof) -> AppResult<Self> {
        if !proof.proven() {
            return Err(AppError::Other("The first-build boundary wasn't proven, so its tools can't be used.".into()));
        }
        let read_roots = boundary.read_roots()?;
        let write_roots = boundary.write_roots();
        Ok(Self { boundary, proof, read_roots, write_roots })
    }

    /// The proof the tools are bound to.
    pub fn proof(&self) -> &BoundaryProof {
        &self.proof
    }

    /// Run the tool `name` with `input` in `workspace`. Only
    /// [`STAGE_TOOLS`] run. `seen` is the loop's record of what it read,
    /// so a `write_file` never overwrites a file blind (`file_seen`).
    pub fn execute(&self, workspace: &Path, name: &str, input: &Value, cancel: &Arc<AtomicBool>, seen: &Mutex<FileSeen>) -> Done {
        if !STAGE_TOOLS.contains(&name) {
            return Done::failed(not_offered(name));
        }
        match name {
            "run_command" => self.run_command(input, cancel),
            "write_file" => {
                let path = input.get("path").and_then(Value::as_str).unwrap_or("");
                let content = input.get("content").and_then(Value::as_str).unwrap_or("");
                let roots = write_roots_for(workspace, &self.write_roots);
                if !path.trim().is_empty() && !write_target_inside(workspace, path, &roots) {
                    return Done::refused(write_refusal(path), format!("write {}", shown(path)));
                }
                if let Some(refusal) = crate::file_seen::refusal(seen, workspace, name, input) {
                    return Done::failed(refusal);
                }
                let done = write_confined(workspace, path, content, &roots);
                crate::file_seen::note(seen, workspace, name, input, done.ok);
                done
            }
            "edit_file" => {
                let path = input.get("path").and_then(Value::as_str).unwrap_or("");
                let done = edit_confined(workspace, path, input, &write_roots_for(workspace, &self.write_roots));
                crate::file_seen::note(seen, workspace, name, input, done.ok);
                done
            }
            _ => self.read_tool(workspace, name, input, cancel, seen),
        }
    }

    /// `run_command` under the proven profile (`Boundary::proven_command`):
    /// a command the profile doesn't match never runs.
    fn run_command(&self, input: &Value, cancel: &Arc<AtomicBool>) -> Done {
        if crate::talk_procs::keeps_running(input) {
            return Done::failed(crate::talk_procs::NOT_HERE.to_string());
        }
        let cmd = input.get("command").and_then(Value::as_str).unwrap_or("");
        let timeout = crate::chat_engine::run_command_timeout(input);
        let command = match self.boundary.proven_command(cmd, &self.proof) {
            Ok(command) => command,
            Err(e) => return Done::refused(message(&e), format!("run {}", shown(cmd))),
        };
        let profile = crate::orchestrator::boundary::profile_of(&command);
        let (out, exit) = crate::chat_engine::wait_command_bounded(command, timeout, Some(cancel));
        Done::ended(cmd, out, exit, |said| crate::orchestrator::sandbox::never_ran(&profile?, said))
    }

    /// `read_file`, `list_files`, `grep` and `glob`, confined to the read
    /// roots (`chat_engine::execute_tool_confined`).
    fn read_tool(&self, workspace: &Path, name: &str, input: &Value, cancel: &Arc<AtomicBool>, seen: &Mutex<FileSeen>) -> Done {
        let (text, ok) = crate::chat_engine::execute_tool_confined(
            workspace,
            name,
            input,
            None,
            Some(self.read_roots.as_slice()),
            Some(cancel),
            None,
            true,
        );
        if name == "read_file" {
            crate::file_seen::note(seen, workspace, name, input, ok);
        }
        let default = if matches!(name, "list_files" | "grep") { "." } else { "" };
        let path = input.get("path").and_then(Value::as_str).unwrap_or(default);
        if !ok && text == crate::chat_engine::read_refusal(path) {
            let verb = match name {
                "list_files" => "list",
                "grep" => "search",
                _ => "read",
            };
            return Done { text, ok, refused: Some(format!("{verb} {}", shown(path))), exit: None };
        }
        Done { text, ok, refused: None, exit: None }
    }
}

/// The tools a first-build stage is offered: its own allowlist (all of
/// [`STAGE_TOOLS`] when it has none) within [`STAGE_TOOLS`], without the
/// file writers for a read-only role. Pure.
pub fn offered_tools(read_only: bool, tools: Option<&[String]>) -> Vec<String> {
    let base: Vec<String> = match tools {
        Some(t) => t.to_vec(),
        None => STAGE_TOOLS.iter().map(|t| t.to_string()).collect(),
    };
    base.into_iter()
        .filter(|t| STAGE_TOOLS.contains(&t.as_str()))
        .filter(|t| !read_only || !crate::orchestrator::read_only::WRITE_TOOLS.contains(&t.as_str()))
        .collect()
}

/// The gate of a first-build API stage: a tool outside [`STAGE_TOOLS`] is
/// refused, every other call meets the ship-nothing rules
/// (`ShipNothingGate`), and the calls it lets through run on its
/// [`StageTools`].
pub struct FirstBuildGate {
    pub ship: crate::orchestrator::read_only::ShipNothingGate,
    pub tools: Arc<StageTools>,
}

#[async_trait::async_trait]
impl ToolGate for FirstBuildGate {
    async fn check(&self, name: &str, input: &Value) -> Option<String> {
        if !STAGE_TOOLS.contains(&name) {
            return Some(not_offered(name));
        }
        self.ship.check(name, input).await
    }

    fn ships_nothing(&self) -> bool {
        true
    }

    fn first_build(&self) -> Option<Arc<StageTools>> {
        Some(Arc::clone(&self.tools))
    }
}

// ─── The drive ─────────────────────────────────────────────────────────────

/// What the drive does after [`Orchestrator::first_build_gate`].
///
/// [`Orchestrator::first_build_gate`]: super::Orchestrator::first_build_gate
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    /// Start the batch.
    Go,
    /// A stage was parked: the run is paused.
    Parked,
    /// The run was aborted meanwhile.
    Aborted,
}

/// A drive segment's proven boundary: the proof, and the stage tools bound
/// to it. `tools` is `None` only for a drive test's stand-in proof.
pub struct Session {
    pub proof: BoundaryProof,
    pub tools: Option<Arc<StageTools>>,
}

impl super::Orchestrator {
    /// Whether run `run_id` carries the First build posture now.
    pub(crate) fn first_build_posture(&self, run_id: &str) -> AppResult<bool> {
        Ok(self.db.lock().run_posture(run_id)?.as_deref() == Some(POSTURE))
    }

    /// Store a first-build journal entry on stage `stage_id` and show it
    /// live (once: stored here, shown through the unwrapped sink).
    pub(crate) fn first_build_note(&self, run_id: &str, stage_id: &str, entry: &Value) {
        if let Err(e) = self.db.lock().append_stage_log(run_id, stage_id, &entry.to_string()) {
            tracing::warn!(stage_id = %stage_id, "first-build journal write failed: {e}");
        }
        crate::orchestrator::events::EventSink::emit(
            self.raw_events.as_ref(),
            crate::orchestrator::live::RUN_LOG_EVENT,
            json!({ "runId": run_id, "stageId": stage_id, "entry": entry }),
        );
    }

    /// End run `run_id`'s First build posture for good (#1318): cleared,
    /// every stage that hasn't finished gated (and its automatic loop made
    /// to wait), and `reason` journaled on `stage_id` (else the first stage
    /// not done). `false` when the run had no posture.
    pub(crate) fn end_first_build(&self, run_id: &str, stage_id: Option<&str>, reason: &str) -> AppResult<bool> {
        if !self.db.lock().end_run_posture(run_id)? {
            return Ok(false);
        }
        self.db.lock().gate_unfinished_stages(run_id)?;
        let stage = match stage_id {
            Some(id) => Some(id.to_string()),
            None => {
                let stages = self.db.lock().list_run_stages(run_id)?;
                stages.iter().find(|s| s.status != "done").or(stages.last()).map(|s| s.id.clone())
            }
        };
        if let Some(stage) = stage {
            self.first_build_note(run_id, &stage, &ended_entry(reason));
        }
        self.emit_run_update(run_id);
        Ok(true)
    }

    /// Park the never-started stage `stage_id` for the director, with the
    /// checkpoint's `reason` (approving it begins the stage).
    fn park_for_first_build(&self, run_id: &str, stage_id: &str, reason: &str) -> AppResult<()> {
        self.db.lock().set_run_stage_status(stage_id, "awaiting_checkpoint")?;
        self.db.lock().set_run_status(run_id, "paused", false)?;
        self.emit_run_update(run_id);
        self.emit_checkpoint(run_id, stage_id, reason);
        Ok(())
    }

    /// Whether run `run_id` was aborted.
    fn first_build_aborted(&self, run_id: &str) -> AppResult<bool> {
        Ok(self.db.lock().get_run(run_id)?.is_some_and(|r| r.status == "aborted"))
    }

    /// Before each batch of a drive that began in the posture: whether the
    /// posture still holds for `carrier`, the next stage to start, and the
    /// boundary is proven for this segment (`session`, proved once per
    /// segment, so again after every park). It parks instead when the
    /// posture ended meanwhile, a fact no longer holds (the posture ends
    /// with its reason), the boundary couldn't be set up or proven (the
    /// same, with the proof in the journal), or the director pressed Stop
    /// while it was being proven (the posture holds; nothing ran). An abort
    /// meanwhile wins over all of it.
    pub(crate) async fn first_build_gate(
        &self,
        run: &RunRow,
        carrier: &RunStageRow,
        session: &mut Option<Arc<Session>>,
    ) -> AppResult<Gate> {
        if !self.first_build_posture(&run.id)? {
            // Ended while this drive ran (the sandbox turned off, or Take
            // it step by step): the next stage waits.
            self.park_for_first_build(&run.id, &carrier.id, "decision")?;
            return Ok(Gate::Parked);
        }
        let refused = {
            let db = self.db.lock();
            refusal_for_run(&db, &run.id, true, None)?
        };
        if let Some(why) = refused {
            self.end_first_build(&run.id, Some(&carrier.id), &why)?;
            self.park_for_first_build(&run.id, &carrier.id, "decision")?;
            return Ok(Gate::Parked);
        }
        if session.is_some() {
            return Ok(Gate::Go);
        }
        let workspace = self.workspace_path(run)?;
        // The drive's stop flag: Stop and Abort (`stop_current_stage`, in the
        // app or the detached worker) cancel the self-test.
        let stop = self.cancels.lock().get(&run.id).cloned().unwrap_or_default();
        let proven = self.prove_boundary(&run.id, &workspace, &stop).await;
        if self.first_build_aborted(&run.id)? {
            return Ok(Gate::Aborted);
        }
        if stop.load(std::sync::atomic::Ordering::Relaxed) {
            let entry = json!({ "kind": "notice", "text": "stopped by the director while the sandbox was being proven; no stage started" });
            self.first_build_note(&run.id, &carrier.id, &entry);
            self.park_for_first_build(&run.id, &carrier.id, "director")?;
            return Ok(Gate::Parked);
        }
        match proven {
            Ok((tools, proof)) => {
                crate::orchestrator::boundary::record_proof(&self.db, self.raw_events.as_ref(), &run.id, &carrier.id, &proof);
                if proof.proven() {
                    *session = Some(Arc::new(Session { proof, tools }));
                    return Ok(Gate::Go);
                }
                self.end_first_build(&run.id, Some(&carrier.id), &unproven_reason(&proof))?;
            }
            Err(why) => {
                self.end_first_build(&run.id, Some(&carrier.id), &format!("The sandbox couldn't be set up: {why}"))?;
            }
        }
        self.park_for_first_build(&run.id, &carrier.id, "decision")?;
        Ok(Gate::Parked)
    }

    /// Prove the boundary of the project at `workspace` (on the blocking
    /// pool: the probes are processes) and, when it holds, bind the stage
    /// tools to the proof. `stop` cancels it. `Err` when the boundary can't
    /// be set up.
    async fn prove_boundary(
        &self,
        run_id: &str,
        workspace: &Path,
        stop: &Arc<AtomicBool>,
    ) -> Result<(Option<Arc<StageTools>>, BoundaryProof), String> {
        if let Some(proof) = self.stand_in_proof(run_id) {
            return Ok((None, proof));
        }
        let (workspace, stop) = (workspace.to_path_buf(), Arc::clone(stop));
        tokio::task::spawn_blocking(move || -> Result<(Option<Arc<StageTools>>, BoundaryProof), String> {
            let boundary = Arc::new(Boundary::for_workspace(&workspace).map_err(|e| message(&e))?);
            let proof = boundary.self_test_until(&stop);
            if !proof.proven() {
                return Ok((None, proof));
            }
            let tools = StageTools::new(Arc::clone(&boundary), proof.clone()).map_err(|e| message(&e))?;
            Ok((Some(Arc::new(tools)), proof))
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// Drive tests: prove every boundary with `proof` instead of the real
    /// self-test (`None`: the real one).
    #[cfg(test)]
    pub(crate) fn set_boundary_proof_for_test(&self, proof: Option<BoundaryProof>) {
        *self.test_boundary_proof.lock() = proof;
    }

    /// Drive tests: the director presses Stop while the stand-in proof is
    /// being taken.
    #[cfg(test)]
    pub(crate) fn stop_while_proving_for_test(&self, stop: bool) {
        self.test_stop_while_proving.store(stop, std::sync::atomic::Ordering::Relaxed);
    }

    /// The proof a drive test stands in for the self-test, if any (pressing
    /// Stop first when the test asks for it).
    #[cfg(test)]
    fn stand_in_proof(&self, run_id: &str) -> Option<BoundaryProof> {
        let proof = self.test_boundary_proof.lock().clone()?;
        if self.test_stop_while_proving.load(std::sync::atomic::Ordering::Relaxed) {
            let _ = self.stop_current_stage(run_id);
        }
        Some(proof)
    }

    /// Outside tests there is none: every boundary is proven for real.
    #[cfg(not(test))]
    fn stand_in_proof(&self, _run_id: &str) -> Option<BoundaryProof> {
        None
    }

    /// The posture's own decision on a stage that failed (#1318): a stage
    /// that used its tool turns resumes once with a fresh turn budget
    /// ([`auto_decision`]). `true` when it resumed.
    pub(crate) fn first_build_auto_resume(&self, run_id: &str, stage: &RunStageRow) -> AppResult<bool> {
        let fresh = self.db.lock().list_run_stages(run_id)?.into_iter().find(|s| s.id == stage.id);
        let Some(fresh) = fresh.filter(|s| s.status == "failed") else { return Ok(false) };
        let resumed = auto_resumed(&self.db.lock().list_stage_log(&fresh.id)?);
        let park = park_of_failure(fresh.error.as_deref().unwrap_or(""), resumed);
        let Some(CheckpointAction::Resume { max_turns_override }) = auto_decision(park) else { return Ok(false) };
        self.resume_failed_stage(run_id, &fresh, max_turns_override, false)?;
        let reason = format!("{} used its tool turns without finishing, so it continues once with a fresh turn budget", stage_label(&fresh));
        self.first_build_note(run_id, &fresh.id, &continued_entry(&reason, "resume"));
        self.emit_run_update(run_id);
        Ok(true)
    }

    /// The posture's own decision on a finished review that would park
    /// (`park`: its loop at the cap, or no verdict): it continues to the
    /// next stage, and the journal says why (`reason`). `true` when it did.
    pub(crate) fn first_build_continue(&self, run_id: &str, stage: &RunStageRow, park: Park, reason: &str) -> bool {
        if !matches!(auto_decision(park), Some(CheckpointAction::Approve)) {
            return false;
        }
        self.first_build_note(run_id, &stage.id, &continued_entry(reason, "continue"));
        true
    }

    /// Ask for changes at a First build's last gate (#1318, F): `last` (the
    /// last stage, parked at its gate) sends the run back to First increment
    /// with the director's note. First increment through `last` are
    /// archived and reset, each with the note as its feedback (the inner
    /// review gets a fresh loop budget), and their cost is retired onto the
    /// run, so the round spends from the same budget. `false` when this
    /// isn't a First build's last gate; an empty note is refused.
    pub(crate) fn first_build_send_back(&self, run_id: &str, last: &RunStageRow, feedback: Option<&str>) -> AppResult<bool> {
        let run = self.db.lock().get_run(run_id)?;
        let Some(run) = run else { return Ok(false) };
        if !self.db.lock().is_first_build_pipeline(&run.pipeline_id)? {
            return Ok(false);
        }
        let stages = self.db.lock().list_run_stages(run_id)?;
        let is_last = stages.iter().map(|s| s.position).max() == Some(last.position);
        let from = stages.iter().find(|s| s.position == CHANGES_FROM_POSITION);
        if !is_last || !last.checkpoint || from.is_none_or(|f| f.position >= last.position) {
            return Ok(false);
        }
        let note = feedback
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .ok_or_else(|| AppError::Other("Say what should change.".into()))?;
        let feedback = format!("The director looked at the first build and asked for changes:\n{note}");
        let mut loops_so_far = 0;
        for s in stages.iter().filter(|s| s.position >= CHANGES_FROM_POSITION && s.position <= last.position) {
            let (closing, reset) = if s.id == last.id { (Some(feedback.as_str()), None) } else { (None, Some(feedback.as_str())) };
            self.archive_and_reset_stage(run_id, s, closing, reset, false)?;
            if s.id != last.id && s.loop_target_position.is_some() && s.loop_iterations > 0 {
                loops_so_far += s.loop_iterations;
                self.db.lock().set_stage_loop_iterations(&s.id, 0)?;
            }
        }
        // The review's fresh loop budget forgets the loops it took: the
        // run keeps their count for its summary.
        if loops_so_far > 0 {
            let db = self.db.lock();
            let earlier = earlier_loops(&db, run_id);
            db.meta_set(&earlier_loops_key(run_id), &(earlier + loops_so_far).to_string())?;
        }
        // Once the posture ended (the sandbox turned off, or taken step by
        // step), the stages this reset run with no boundary of their own:
        // each waits for the director, as every unfinished stage did when it
        // ended. The reset ones were done then, so they are gated now.
        let posture_held = self.db.lock().run_posture(run_id)?.as_deref() == Some(POSTURE);
        if !posture_held {
            self.db.lock().gate_unfinished_stages(run_id)?;
        }
        self.recompute_run_cost(run_id)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests;
