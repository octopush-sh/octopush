//! `launch_run` — the single guarded path from a `draft`/paused run to a
//! driving crew.
//!
//! Both `commands::start_run` (user pressed Begin) and the routines scheduler
//! (a schedule came due) must apply the exact same gates — same-workspace
//! concurrency, the cross-process worker lease, the monthly Direct-run quota,
//! the parallel-runs entitlement, the budget, the durable first-run marker —
//! and the same detached-spawn-with-in-process-fallback discipline. Two copies
//! would drift (and the detached routing was hard-won); this is the one code
//! path they share. It returns the SAME errors `start_run` always has, so the
//! command is a thin delegate and the scheduler simply logs+skips on refusal.

use std::sync::Arc;

use parking_lot::Mutex;

use crate::db::Db;
use crate::error::{AppError, AppResult};

use super::Orchestrator;

/// Apply every start-time guard, then drive `run_id` (detached for Pro, with
/// an in-process fallback). `run_id` must already exist as a `draft`/paused
/// run (the caller created it). Errors are the canonical ones the frontend
/// already maps to the upgrade sheet (`UpgradeRequired`) or a toast.
pub async fn launch_run(
    orch: &Arc<Orchestrator>,
    db: &Arc<Mutex<Db>>,
    run_id: &str,
    budget_usd: Option<f64>,
) -> AppResult<()> {
    // A Codex stage or an action role in a run that ships nothing (#1275).
    // The drive refuses too (`Orchestrator::drive_inner`); this says so
    // before the run is handed to a worker.
    refuse_in_ship_nothing(db, run_id)?;
    // A First build (#1318) starts only when every fact of its posture
    // holds, the budget this launch stores included; its reason is the
    // error, and the caller falls back to Greenfield.
    crate::orchestrator::first_build::refuse_launch(db, run_id, budget_usd)?;
    if orch.has_concurrent_run(run_id).await? {
        return Err(AppError::Other(
            "another run in this workspace is already executing".into(),
        ));
    }
    // A live detached worker already owns this run — the in-process `active`
    // set can't see across processes, so the lease is the guard here.
    if db.lock().worker_lease_fresh(run_id)? {
        return Err(AppError::Other(
            "this run is already executing in the background".into(),
        ));
    }
    // Entitlement gates (live). Pro is uncapped and may run many workspaces
    // concurrently; Free / signed-out is capped at FREE_DIRECT_RUNS_PER_MONTH and
    // may run only one at a time. (Same-workspace concurrency is blocked for
    // everyone above — git-worktree safety.) Both surface as UpgradeRequired.
    let detached_entitled;
    {
        let ent = crate::entitlement::Entitlement::current();
        detached_entitled = ent.has_feature(crate::entitlement::feature::RUNS_DETACHED);
        // Monthly Direct-run cap.
        let used = db.lock().count_started_runs_this_month()?;
        if let Err(denied) = ent.check_direct_run_quota(used) {
            return Err(AppError::UpgradeRequired {
                feature: denied.feature.to_string(),
                used: denied.used,
                limit: denied.limit,
            });
        }
        // Concurrency: Free runs one at a time; Pro (RUNS_PARALLEL) runs many.
        if !ent.has_feature(crate::entitlement::feature::RUNS_PARALLEL) {
            let active = db.lock().count_active_runs_excluding(run_id)?;
            if active >= 1 {
                return Err(AppError::UpgradeRequired {
                    feature: crate::entitlement::feature::RUNS_PARALLEL.to_string(),
                    used: active,
                    limit: 1,
                });
            }
        }
    }
    // Persist the optional spend cap before the drive starts. Only a finite
    // positive budget is meaningful; anything else stays NULL (no budget).
    if let Some(b) = budget_usd {
        if b.is_finite() && b > 0.0 {
            db.lock().set_run_budget(run_id, Some(b))?;
        }
    }
    // Durable first-run marker (survives workspace-delete cascades) — the
    // one-shot invite must never re-appear for a user who has run a crew.
    let _ = db.lock().mark_ever_ran();
    // Pro: hand the segment to a detached worker so the crew survives the app
    // quitting. Any spawn failure (missing sidecar in dev, exec error) falls
    // back to the in-process drive — detachment must never cost a run.
    if detached_entitled {
        match orch.spawn_detached_segment(run_id, false) {
            // Spawned OR AlreadyRunning: a worker owns the drive — never fall
            // back to in-process (that would double-drive one worktree).
            Ok(_) => return Ok(()),
            Err(e) => {
                tracing::warn!(run_id = %run_id, error = %e, "detached spawn failed — driving in-process");
            }
        }
    }
    Arc::clone(orch).start_run(run_id.to_string());
    Ok(())
}

/// Whether run `run` ships nothing (#2155). A run nobody watches is held by
/// what it is, never by its mission alone: a First build by its posture
/// (#1318), whatever its mission, and a Routine's run, known by the
/// `routine_id` stamped at dispatch, by the mission of the workspace it runs
/// in ([`routines_ship_nothing`]). A run a person started is never held. `Err`
/// when the run's own row can't be read: nothing starts on a guess.
pub(crate) fn run_ships_nothing(db: &Db, run: &crate::db::RunRow) -> AppResult<bool> {
    let first_build = db.run_posture(&run.id)?.as_deref() == Some(crate::orchestrator::first_build::POSTURE);
    Ok(first_build || routine_run_ships_nothing(db, run)?)
}

/// [`run_ships_nothing`] for a Routine's run alone.
fn routine_run_ships_nothing(db: &Db, run: &crate::db::RunRow) -> AppResult<bool> {
    Ok(db.run_routine_id(&run.id)?.is_some() && routines_ship_nothing(db, &run.workspace_id))
}

/// Whether the runs a Routine dispatches in workspace `workspace_id` ship
/// nothing: its active mission is one that reports instead of delivering
/// ([`crate::mission::routines_ship_nothing`]). One that can't be read counts
/// as one, since nobody is watching.
pub(crate) fn routines_ship_nothing(db: &Db, workspace_id: &str) -> bool {
    match db.active_mission_for_workspace(workspace_id) {
        Ok(mission) => mission.is_some_and(|m| crate::mission::routines_ship_nothing(&m.intent, &m.git_isolation)),
        Err(_) => true,
    }
}

/// The git axis run `run`'s stages are confined by, in a workspace whose
/// active mission is `mission`: a read-only mission confines a Routine's run
/// (its sandbox forced on with no folder to write, `sandbox::stage_isolation`)
/// and no other (#2155). A crew a person starts follows its roles and the
/// mission's own sandbox choice.
pub(crate) fn run_git_isolation(db: &Db, run: &crate::db::RunRow, mission: Option<&crate::db::MissionRow>) -> AppResult<String> {
    let unheld = crate::orchestrator::sandbox::UNHELD_GIT;
    let git = mission.map_or(unheld, |m| m.git_isolation.as_str());
    let keeps = git != "readonly" || db.run_routine_id(&run.id)?.is_some();
    Ok(if keeps { git } else { unheld }.to_string())
}

/// Why a stage of a crew doesn't run in a run that ships nothing
/// (#1275), or `None`. Its API stages run behind `ShipNothingGate` and its
/// Claude Code stages behind the ship-nothing guard hook, both behind the
/// process barrier; Octopush can't check what a Codex stage's commands send,
/// and an action role (`pull_request`, `merge`, `release`, or any role whose
/// environment is `action`) commits, pushes or publishes by design. A role
/// that can't be read refuses too. Pure but for the role lookup.
pub(crate) fn ship_nothing_stage_refusal(
    stage: &crate::db::RunStageRow,
    role: &AppResult<Option<crate::orchestrator::roles::RoleDef>>,
) -> Option<String> {
    let codex = |model: &str| {
        matches!(crate::orchestrator::cli_runner::dialect_for_model(model), crate::orchestrator::cli_runner::CliDialect::Codex)
    };
    let on_codex = std::iter::once(stage.agent_model.as_str()).chain(stage.escalate_model.as_deref()).any(codex);
    if stage.substrate == "cli" && on_codex {
        return Some(format!(
            "The {} stage runs on Codex, which doesn't start in a run that ships nothing: Octopush can't check \
             what its commands send. Use a Claude Code or API stage, or begin the crew yourself.",
            stage.role
        ));
    }
    match role {
        Ok(Some(def)) if def.environment == crate::orchestrator::types::RoleEnvironment::Action => Some(format!(
            "The {} stage doesn't start in a run that ships nothing: it commits, pushes or publishes by design. \
             Remove it from the crew, or begin the crew yourself.",
            stage.role
        )),
        Ok(Some(_)) => None,
        _ => Some(format!(
            "The {} stage's role couldn't be read, so it doesn't start in a run that ships nothing.",
            stage.role
        )),
    }
}

/// A run that ships nothing ([`run_ships_nothing`]) drives only when every
/// stage can (#1275, [`ship_nothing_stage_refusal`]); the first that can't
/// refuses the drive. Asked where every crew drive starts
/// (`Orchestrator::drive_inner`: Begin, a Routine, a re-run, a checkpoint
/// decision, the detached and unattended worker) and by `launch_run`.
pub(crate) fn refuse_in_ship_nothing(db: &Mutex<Db>, run_id: &str) -> AppResult<()> {
    let db = db.lock();
    let Some(run) = db.get_run(run_id)? else { return Ok(()) };
    if !run_ships_nothing(&db, &run)? {
        return Ok(());
    }
    for stage in db.list_run_stages(run_id)? {
        let role = db.get_role(&stage.role);
        if let Some(why) = ship_nothing_stage_refusal(&stage, &role) {
            return Err(AppError::Other(why));
        }
    }
    Ok(())
}

/// What the error of a stage [`refuse_what_came_back`] stops ends with, on a
/// line of its own: the run view offers "Run with these" beside it
/// (`stageHalt.ts`).
pub const REPO_HOOKS_ON: &str = "(halt: repo_hooks_on)";

/// Whether a stage error is such a stop: no retry or stronger model lifts it.
pub fn is_repo_hooks_on(error: &str) -> bool {
    error.lines().any(|l| l == REPO_HOOKS_ON)
}

/// A Claude Code stage of a run that began with repo hooks or skill shell
/// commands off by the user's own settings (`pinned`, #1822) stops where its
/// `--settings` can't keep them off any more, unless the user has approved
/// all that runs there by now: a run that ships nothing turns hooks on
/// for its guard, and a managed setting outranks `--settings`. Nobody was
/// asked about them, since the run said they wouldn't run. Config that can't
/// be read in full stops it too. The reason, or `None` when it can start.
pub(crate) async fn refuse_what_came_back(
    db: &Mutex<Db>,
    switches: &crate::repo_hooks::SwitchSource,
    run: &crate::db::RunRow,
    pinned: crate::repo_hooks::UserOff,
    ships_nothing: bool,
    workspace: &std::path::Path,
) -> AppResult<Option<String>> {
    if !pinned.any() {
        return Ok(None);
    }
    let held = pinned.held(ships_nothing, switches.managed().await.as_deref());
    if held == pinned {
        return Ok(None);
    }
    let (hooks_back, shells_back) = (pinned.hooks && !held.hooks, pinned.skill_shells && !held.skill_shells);
    let stop = |what: &str, then: &str| {
        let why = if ships_nothing && hooks_back && !shells_back {
            "This run ships nothing now, which turns hooks on."
        } else {
            "A managed Claude Code policy on this Mac decides about them now, or can't be read."
        };
        Some(format!(
            "This run began with the repo's {what} off, as your own Claude Code settings had them, so you weren't asked \
             about them. {why} {then}\n{REPO_HOOKS_ON}"
        ))
    };
    let checkout = workspace.to_path_buf();
    let read = crate::repo_hooks::bounded(crate::repo_hooks::READ_BOUND, move || crate::repo_hooks::read_strict(&checkout)).await;
    let hooks = match read {
        Ok(None) => return Ok(None),
        Ok(Some(hooks)) => hooks.turned_off(held),
        Err(why) => return Ok(stop("hooks", &format!("Octopush can't read them to ask you: {why}."))),
    };
    let what = match (hooks_back && !hooks.hooks.is_empty(), shells_back && !hooks.skill_shells.is_empty()) {
        (false, false) => return Ok(None),
        (true, false) => "hooks",
        (false, true) => "skill shell commands",
        (true, true) => "hooks and skill shell commands",
    };
    let db = db.lock();
    let project = db.get_workspace(&run.workspace_id)?.map(|ws| ws.project_id);
    let approved = match project {
        Some(id) => db.repo_hooks_ack(&id, &hooks)?.acknowledged,
        None => false,
    };
    Ok(if approved { None } else { stop(what, "Approve them, then re-run the stage.") })
}

/// An edit that gives stage `stage_id` of run `run_id` the model
/// `agent_model` (the director's hot edit, a re-run's patch) is refused in a
/// Routine's run that ships nothing when the stage then couldn't run there
/// ([`ship_nothing_stage_refusal`]: a model that runs on Codex), with that
/// reason (#1275). A First build's isn't: its re-run ends the posture. The
/// stage is checked again right before it launches.
pub(crate) fn refuse_edit_in_ship_nothing(db: &Mutex<Db>, run_id: &str, stage_id: &str, agent_model: Option<&str>) -> AppResult<()> {
    let Some(model) = agent_model else { return Ok(()) };
    let db = db.lock();
    let Some(run) = db.get_run(run_id)? else { return Ok(()) };
    if !routine_run_ships_nothing(&db, &run)? {
        return Ok(());
    }
    let Some(mut stage) = db.list_run_stages(run_id)?.into_iter().find(|s| s.id == stage_id) else { return Ok(()) };
    stage.agent_model = model.to_string();
    let role = db.get_role(&stage.role);
    match ship_nothing_stage_refusal(&stage, &role) {
        Some(why) => Err(AppError::Other(why)),
        None => Ok(()),
    }
}
