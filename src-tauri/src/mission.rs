//! Mission lifecycle — the single shared code path for creating and pairing
//! missions, used by both the Tauri command layer and the `octopush-mcp` binary
//! (mirrors the role of [`crate::workspace`]). A mission is a thread of intent;
//! isolation is a property it chooses on two axes (git-state × execution). The
//! worktree stops being the unit and becomes one value of the git-state axis.

use crate::db::{Db, MissionRow, WorkspaceRow};
use crate::error::{AppError, AppResult};

/// The intent taxonomy. `build`/`fix` are code missions (worktree default);
/// `review`/`probe`/`design`/`perf`/`ops` arrive with later movements but the
/// enum is validated from day one so the data model never holds a stray value.
/// `test` tests a ticket on a branch of its own and ends in a report
/// (#1238). A purpose is a preset: it picks a crew, a brief, a checkout and
/// whether a report is offered, never what an agent may do (#2155).
pub const INTENTS: &[&str] = &["build", "fix", "review", "probe", "design", "perf", "ops", "test"];
/// The git-state isolation axis.
pub const GIT_ISOLATIONS: &[&str] = &["worktree", "readonly", "ephemeral", "pr"];
/// The execution isolation axis (`cloud` reserved until M5).
pub const EXEC_ISOLATIONS: &[&str] = &["none", "sandbox", "container", "cloud"];
/// The mission status vocabulary.
pub const STATUSES: &[&str] = &["active", "done", "archived"];

/// Validate a caller-supplied mission status (the `update_mission` command uses
/// this before persisting, so a bad string can't slip a mission out of the
/// active set without the archived-at bookkeeping the archive path maintains).
pub fn validate_status(status: &str) -> AppResult<()> {
    if !STATUSES.contains(&status) {
        return Err(AppError::Other(format!("unknown mission status '{status}'")));
    }
    Ok(())
}

/// Validate the intent + git-isolation axes a caller may pass (execution
/// isolation is always `none` at creation time). Any intent takes any
/// checkout but one pair (`validate`, #2155). `create_workspace` calls this
/// BEFORE creating any workspace/worktree, so a bad axis can't strand an
/// orphaned workspace with no mission.
pub fn validate_axes(intent: &str, git_isolation: &str) -> AppResult<()> {
    validate(intent, git_isolation, "none")
}

/// Validate the execution-isolation axis (the wizard's Execution choice, applied
/// to the mission after pairing). Kept separate from `validate_axes` so its
/// callers are unaffected.
pub fn validate_exec(exec_isolation: &str) -> AppResult<()> {
    if !EXEC_ISOLATIONS.contains(&exec_isolation) {
        return Err(AppError::Other(format!("unknown exec isolation '{exec_isolation}'")));
    }
    Ok(())
}

/// Whether a mission of this intent delivers its work (pushes, opens pull
/// requests, publishes). The others read, or test, and hand back findings.
pub fn delivers(intent: &str) -> bool {
    matches!(intent, "build" | "fix" | "design" | "ops")
}

/// Whether a mission ends in a report rather than in shipped work: Talk's
/// director is offered `submit_findings` there ([`crate::findings::offered`]).
/// Derived from the stored intent and never stored itself, so it can't
/// disagree with it. It says nothing about what a person or their agents may
/// do (#2155).
pub fn reports_findings(intent: &str) -> bool {
    !delivers(intent)
}

/// Whether the runs a Routine dispatches in a mission of these axes ship
/// nothing: nobody watches them, so there the mission still holds them until
/// a Routine carries its own posture (`orchestrator::launch::run_ships_nothing`,
/// #2155). A `readonly` one confines them instead, read-only
/// (`launch::run_git_isolation`), so it isn't counted.
pub fn routines_ship_nothing(intent: &str, git_isolation: &str) -> bool {
    reports_findings(intent) && git_isolation != "readonly"
}

/// Whether moving a mission from one pair of axes to another would lift what
/// a Routine's runs are held to there: read-only (#1235), or shipping nothing.
/// Asked only where a Routine runs ([`ensure_for_workspace`]).
pub fn loosens(intent: &str, git_isolation: &str, to_intent: &str, to_git_isolation: &str) -> bool {
    (git_isolation == "readonly" && to_git_isolation != "readonly") || (routines_ship_nothing(intent, git_isolation) && delivers(to_intent))
}

fn validate(intent: &str, git_isolation: &str, exec_isolation: &str) -> AppResult<()> {
    if !INTENTS.contains(&intent) {
        return Err(AppError::Other(format!("unknown mission intent '{intent}'")));
    }
    if !GIT_ISOLATIONS.contains(&git_isolation) {
        return Err(AppError::Other(format!("unknown git isolation '{git_isolation}'")));
    }
    // A purpose picks no checkout (#2155), with one exception that a Routine
    // rests on: its runs in a test mission ship nothing, and a `readonly`
    // mission only keeps them from writing files (`routines_ship_nothing`,
    // `launch::run_git_isolation`). New missions only: a stored row loads.
    if intent == "test" && git_isolation == "readonly" {
        return Err(AppError::Other(
            "a 'test' mission can't be 'readonly': a Routine's runs in one ship nothing, which 'readonly' doesn't hold them to. \
             Use 'worktree', 'pr' or 'ephemeral'."
                .into(),
        ));
    }
    if !EXEC_ISOLATIONS.contains(&exec_isolation) {
        return Err(AppError::Other(format!("unknown exec isolation '{exec_isolation}'")));
    }
    Ok(())
}

/// Create a mission. Validates the two isolation axes; a workspace's one
/// active mission, or its several on `readonly`, is kept by the partial unique
/// index and surfaced as a legible error from `insert_mission`.
#[allow(clippy::too_many_arguments)]
pub fn create(
    db: &Db,
    project_id: &str,
    intent: &str,
    title: &str,
    git_isolation: &str,
    exec_isolation: &str,
    workspace_id: Option<&str>,
    linked_issue_key: Option<&str>,
) -> AppResult<MissionRow> {
    validate(intent, git_isolation, exec_isolation)?;
    // One workspace, one git state. A workspace may have several active
    // missions only when they are all on `readonly`, and what a Routine's run
    // there is held to is read from any one of them
    // (`active_mission_for_workspace`), so they must agree: a mix is refused
    // here. This says nothing of who writes: `readonly` confines a Routine's
    // runs alone (#2155), and a person's agents may write the checkout from
    // each of those missions.
    if let Some(ws) = workspace_id {
        if let Some(other) = db.conflicting_active_isolation(ws, git_isolation)? {
            return Err(AppError::Other(format!(
                "this workspace already has an active '{other}' mission — a checkout can't mix \
                 '{other}' and '{git_isolation}' isolation (start '{intent}' in its own workspace)"
            )));
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    db.insert_mission(
        &id,
        workspace_id,
        project_id,
        intent,
        title,
        "active",
        linked_issue_key,
        git_isolation,
        exec_isolation,
        "{}",
    )?;
    db.get_mission(&id)?
        .ok_or_else(|| AppError::Other("mission vanished right after insert".into()))
}

/// Idempotent pairing for a code workspace: return the existing active mission
/// if one already owns the workspace, else create one with the given `intent`
/// and `git_isolation` (the wizard's Step-1 intent + isolation choice).
/// Guarantees the invariant "no workspace without a mission" from day one, and
/// stays a no-op when a workspace is reused/restored/adopted (create is
/// idempotent on `(project_id, branch)` upstream, so callers may call this on
/// every outcome).
pub fn ensure_for_workspace(
    db: &Db,
    ws: &WorkspaceRow,
    intent: &str,
    git_isolation: &str,
) -> AppResult<MissionRow> {
    if let Some(existing) = db.active_mission_for_workspace(&ws.id)? {
        // Honor the wizard's latest choice on reuse: re-running the wizard for
        // an existing branch (a collision the UI surfaces) with a different
        // intent/isolation updates the mission in place, so the picked values
        // are never silently discarded. Idempotent when nothing changed.
        if existing.intent != intent || existing.git_isolation != git_isolation {
            // Every re-pair comes through here (the app's wizard and the MCP
            // binary's `create_workspace`). A person's work isn't held by
            // the pair, so it changes freely (#2155), except where a Routine
            // runs: its runs are held through it and nobody watches them.
            if loosens(&existing.intent, &existing.git_isolation, intent, git_isolation) && db.routine_runs_in(&ws.id)? {
                return Err(AppError::Other(format!(
                    "a Routine runs in this workspace, and its '{}' mission on '{}' holds what its runs may do, so it \
                     can't become '{intent}' on '{git_isolation}'. Start that mission on a branch of its own, or move \
                     the Routine first.",
                    existing.intent, existing.git_isolation
                )));
            }
            db.update_mission_axes(&existing.id, intent, git_isolation)?;
            return Ok(db.get_mission(&existing.id)?.unwrap_or(existing));
        }
        return Ok(existing);
    }
    let title = if ws.task.trim().is_empty() { ws.name.as_str() } else { ws.task.as_str() };
    create(
        db,
        &ws.project_id,
        intent,
        title,
        git_isolation,
        "none",
        Some(&ws.id),
        ws.linked_issue_key.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every (intent, git-state) pair: whether it delivers or ends in a report,
    /// whether a Routine's runs ship nothing there, and whether a new mission
    /// may take it.
    #[test]
    fn what_every_intent_and_git_state_is() {
        for intent in INTENTS {
            for git in GIT_ISOLATIONS {
                let delivering = matches!(*intent, "build" | "fix" | "design" | "ops");
                assert_eq!(delivers(intent), delivering, "{intent}");
                assert_eq!(reports_findings(intent), !delivering, "{intent}");
                assert_eq!(routines_ship_nothing(intent, git), !delivering && *git != "readonly", "{intent} on {git}");
                // A purpose picks no checkout (#2155), but for the one pair
                // that would let a Routine's run in a test mission ship.
                let allowed = (*intent, *git) != ("test", "readonly");
                let result = validate_axes(intent, git);
                assert_eq!(result.is_ok(), allowed, "{intent} on {git}: {result:?}");
                if let Err(e) = result {
                    assert!(e.to_string().contains(&format!("'{intent}' mission")), "the error names the intent: {e}");
                }
                if *intent == "test" && allowed {
                    assert!(routines_ship_nothing(intent, git), "every test mission holds a Routine's run: {git}");
                }
            }
        }
        assert!(routines_ship_nothing("test", "ephemeral") && !routines_ship_nothing("build", "ephemeral"));
    }

    /// A `review` on a worktree of its own ends in a report, and a Routine's
    /// runs there ship nothing, as on `ephemeral`: made now, or stored by a
    /// version that had no such rule. So does a stored `test` on `readonly`
    /// load, which a new mission can't be.
    #[test]
    fn a_review_on_a_worktree_still_reports() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "P", "/tmp/octo-mission-posture").unwrap();
        db.insert_mission("m1", None, "p1", "review", "Old review", "active", None, "worktree", "none", "{}").unwrap();
        let m = db.get_mission("m1").unwrap().expect("the old row loads");
        assert!(reports_findings(&m.intent) && routines_ship_nothing(&m.intent, &m.git_isolation));
        let new = create(&db, "p1", "review", "New review", "worktree", "none", None, None).unwrap();
        assert!(reports_findings(&new.intent) && routines_ship_nothing(&new.intent, &new.git_isolation));
        db.insert_mission("m2", None, "p1", "test", "Old test", "active", None, "readonly", "none", "{}").unwrap();
        assert_eq!(db.get_mission("m2").unwrap().expect("the old row loads").git_isolation, "readonly");
        assert!(create(&db, "p1", "test", "New test", "readonly", "none", None, None).is_err(), "a new one is refused");
    }

    /// A purpose is a preset (#2155): whatever a mission is for, and one made
    /// as read-only before too, its conversation runs in the mode it was
    /// given (one never chosen is Edit freely, as anywhere), with the switch
    /// live, its commands under no sandbox but the one the person chose, and
    /// nothing held to shipping nothing.
    #[test]
    fn no_purpose_decides_what_a_conversation_may_do() {
        use crate::permissions::{thread_mode_state, Mode, ThreadModeState};
        let missions = [("test", "ephemeral"), ("probe", "ephemeral"), ("review", "readonly"), ("perf", "readonly"), ("review", "worktree"), ("build", "worktree")];
        for (intent, git) in missions {
            let tmp = tempfile::NamedTempFile::new().unwrap();
            let db = parking_lot::Mutex::new(Db::open(tmp.path()).unwrap());
            let thread = {
                let d = db.lock();
                d.insert_project("p1", "P", "/tmp/octo-mission-preset").unwrap();
                d.insert_workspace("w1", "p1", "sample", "Try it", "sample/try-it", None, "", None).unwrap();
                d.insert_mission("m1", Some("w1"), "p1", intent, "Try it", "active", None, git, "none", "{}").unwrap();
                d.create_chat_thread("w1", "Sample").unwrap().id
            };
            let state = |mode: Mode| ThreadModeState { stored: mode, effective: mode, forced: false };
            assert_eq!(thread_mode_state(&db, &thread), state(Mode::Edit), "{intent} on {git}: never chosen");
            for mode in [Mode::Plan, Mode::Ask, Mode::Edit] {
                db.lock().set_thread_permission_mode(&thread, mode).unwrap();
                assert_eq!(thread_mode_state(&db, &thread), state(mode), "{intent} on {git}");
            }
            let posture = crate::chat_engine::thread_posture(&db, &thread);
            assert_eq!((posture.ships_nothing, posture.sandboxed), (false, false), "{intent} on {git}");
            db.lock().update_mission_exec_isolation("m1", "sandbox").unwrap();
            assert!(crate::chat_engine::thread_posture(&db, &thread).sandboxed, "{intent} on {git}: the person's own sandbox");
        }
    }

    /// Re-pairing a workspace's mission, on the one path the app's wizard and
    /// `octopush-mcp`'s `create_workspace` share: a person's mission becomes
    /// what they choose (#2155), and one a Routine runs in never lifts what
    /// its runs are held to.
    #[test]
    fn a_re_pair_loosens_a_mission_only_where_no_routine_runs() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "P", "/tmp/octo-mission-repair").unwrap();
        let pipeline = db.insert_pipeline("Sample crew", "d", false).unwrap();
        db.insert_pipeline_stage(&pipeline, 0, "plan", "m", "api", false, None, 0, None, 25).unwrap();
        let loosening = [
            (("review", "readonly"), ("build", "worktree")),
            (("probe", "readonly"), ("test", "ephemeral")),
            (("perf", "readonly"), ("fix", "pr")),
            (("test", "ephemeral"), ("build", "worktree")),
            (("test", "ephemeral"), ("fix", "ephemeral")),
            (("review", "worktree"), ("build", "worktree")),
        ];
        let others = [
            (("build", "worktree"), ("fix", "worktree")),
            (("build", "worktree"), ("test", "ephemeral")),
            (("test", "ephemeral"), ("review", "readonly")),
            (("test", "ephemeral"), ("review", "ephemeral")),
        ];
        /// What runs in the workspace.
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Runs {
            Nothing,
            PersonsRun,
            Routine,
            RoutinesRun,
            RoutinesEndedRun,
        }
        let mut n = 0;
        for runs in [Runs::Nothing, Runs::PersonsRun, Runs::Routine, Runs::RoutinesRun, Runs::RoutinesEndedRun] {
            for (i, ((from_i, from_g), (to_i, to_g))) in loosening.iter().chain(others.iter()).enumerate() {
                n += 1;
                let ws = format!("w{n}");
                db.insert_workspace(&ws, "p1", &ws, "t", &format!("b{n}"), None, "", None).unwrap();
                db.insert_mission(&format!("m{n}"), Some(ws.as_str()), "p1", from_i, "t", "active", None, from_g, "none", "{}").unwrap();
                match runs {
                    Runs::Nothing => {}
                    Runs::Routine => {
                        let input = serde_json::json!({
                            "name": "Sample", "projectId": "p1", "pipelineId": pipeline, "scheduleKind": "interval",
                            "scheduleSpec": "3600", "workspaceMode": "fixed", "fixedWorkspaceId": ws,
                        });
                        db.insert_routine(&format!("r{n}"), &serde_json::from_value(input).unwrap(), None, false).unwrap();
                    }
                    Runs::PersonsRun | Runs::RoutinesRun | Runs::RoutinesEndedRun => {
                        let run = db.create_run(&ws, &pipeline, "t", None, None, &[]).unwrap();
                        if runs != Runs::PersonsRun {
                            db.stamp_run_routine(&run, "deleted-since").unwrap();
                        }
                        let ended = runs == Runs::RoutinesEndedRun;
                        db.set_run_status(&run, if ended { "completed" } else { "paused" }, ended).unwrap();
                    }
                }
                let row = db.get_workspace(&ws).unwrap().unwrap();
                let result = ensure_for_workspace(&db, &row, to_i, to_g);
                let m = db.active_mission_for_workspace(&ws).unwrap().unwrap();
                let now = (m.intent.as_str(), m.git_isolation.as_str());
                if i < loosening.len() && matches!(runs, Runs::Routine | Runs::RoutinesRun) {
                    let err = result.expect_err(&format!("{runs:?}: {from_i}/{from_g} → {to_i}/{to_g}")).to_string();
                    assert!(err.contains("a Routine runs in this workspace"), "{err}");
                    assert_eq!(now, (*from_i, *from_g), "the mission is untouched");
                } else {
                    result.unwrap();
                    assert_eq!(now, (*to_i, *to_g), "{runs:?}");
                }
            }
        }
        // The app's command pairs through the same function.
        assert!(include_str!("commands.rs").contains("crate::mission::ensure_for_workspace(&db, &ws, intent, git_isolation)?;"));
    }
}
