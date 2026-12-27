//! Tests of the First build posture (#1318, B2). The policy, the journal,
//! the stored data, the confined writes and the drive run anywhere; the
//! tests that run stage commands inside the real `sandbox-exec` are macOS
//! only.

use super::*;
use crate::orchestrator::boundary::{Probe, ProbeResult};
use crate::orchestrator::events::EventSink;
use crate::orchestrator::runner::{AgentRunner, StageContext};
use crate::orchestrator::types::{
    ArtifactKind, BlockedAsk, BlockedQuestion, CheckpointAction, ReviewVerdict, RunStatus, StageArtifact, StageInput,
    StageOutcome, StageSpec, StageStatus,
};
use crate::orchestrator::Orchestrator;
use std::sync::atomic::Ordering;

// ─── Eligibility ───────────────────────────────────────────────────────────

fn stage(label: &str) -> StageFacts {
    StageFacts { label: label.into(), substrate: "api".into(), models: vec!["m".into()], unpriced: None, mcp_servers: 0 }
}

fn eligible() -> Facts {
    Facts {
        first_build_crew: true,
        prompt_born: true,
        grown: None,
        main_workspace: true,
        sandboxed: true,
        budget: Some(2.0),
        final_gate: true,
        stages: vec![stage("Choose the stack"), stage("Scaffold")],
    }
}

#[test]
fn a_first_build_runs_on_its_own_only_when_every_fact_holds() {
    assert_eq!(refusal(&eligible(), true), None);
    let refused = |f: &dyn Fn(&mut Facts)| {
        let mut facts = eligible();
        f(&mut facts);
        refusal(&facts, true).expect("refused")
    };
    assert!(refused(&|f| f.first_build_crew = false).contains("First build crew"));
    assert!(refused(&|f| f.prompt_born = false).contains("made from a prompt or a template"));
    for (grown, why) in [
        (Grown::AnotherRun, "already has another run"),
        (Grown::LaterCommits, "commits after its first"),
        (Grown::ChangedFiles, "files that aren't in its first commit"),
        (Grown::Unreadable, "can't tell whether this one still is"),
    ] {
        let text = refused(&|f| f.grown = Some(grown));
        assert!(text.starts_with("A first build runs only on a new project, and ") && text.contains(why), "{text}");
    }
    assert!(refused(&|f| f.main_workspace = false).contains("own folder"));
    assert!(refused(&|f| f.sandboxed = false).contains("sandbox is off"));
    assert!(refused(&|f| f.final_gate = false).contains("ends at one decision"));
    for budget in [None, Some(0.0), Some(-1.0), Some(f64::NAN), Some(f64::INFINITY)] {
        assert!(refused(&|f| f.budget = budget).contains("needs a budget"), "{budget:?}");
    }
    assert!(refused(&|f| f.stages[1].substrate = "cli".into()).starts_with("Scaffold runs on a CLI sign-in"));
    let unpriced = refused(&|f| f.stages[0].unpriced = Some("mystery-1".into()));
    assert_eq!(unpriced, "Octopush can't price mystery-1 (Choose the stack), so it can't hold the budget.");
    assert!(refused(&|f| f.stages[1].mcp_servers = 1).contains("MCP servers"));
}

#[test]
fn a_run_is_created_before_its_budget_is_given() {
    let mut facts = eligible();
    facts.budget = None;
    assert_eq!(refusal(&facts, false), None);
    assert!(refusal(&facts, true).is_some());
}

// ─── What the posture decides on its own ──────────────────────────────────

#[test]
fn only_three_parks_continue_on_their_own() {
    assert!(matches!(auto_decision(Park::LoopCapReached), Some(CheckpointAction::Approve)));
    assert!(matches!(auto_decision(Park::NoVerdict), Some(CheckpointAction::Approve)));
    assert!(matches!(
        auto_decision(Park::TurnsUsed { resumed: false }),
        Some(CheckpointAction::Resume { max_turns_override: None })
    ));
    for park in [
        Park::TurnsUsed { resumed: true },
        Park::Budget,
        Park::Question,
        Park::SecretHold,
        Park::DirectorPause,
        Park::PlanLimit,
        Park::Halted,
        Park::Gate,
        Park::Boundary,
    ] {
        assert!(auto_decision(park).is_none(), "{park:?} must wait for the director");
    }
}

#[test]
fn a_failure_names_its_park() {
    let cap = crate::orchestrator::runner::unfinished_stage_error(false, 25);
    assert_eq!(park_of_failure(&cap, false), Park::TurnsUsed { resumed: false });
    assert_eq!(park_of_failure(&cap, true), Park::TurnsUsed { resumed: true });
    // A director's stop isn't a used-up turn budget.
    let stop = crate::orchestrator::runner::unfinished_stage_error(true, 25);
    assert_eq!(park_of_failure(&stop, false), Park::Halted);
    assert_eq!(park_of_failure("npm init exited 1", false), Park::Halted);
}

// ─── The journal ───────────────────────────────────────────────────────────

#[test]
fn the_journal_counts_each_decision_and_refusal_once() {
    let continued = continued_entry("the review gave no verdict", "continue").to_string();
    let resumed = continued_entry("Scaffold used its tool turns", "resume").to_string();
    let refused = refused_entry("read ~/.ssh/config").to_string();
    let proof = |proven: bool| serde_json::json!({ "kind": "boundary", "proven": proven, "at": "t" }).to_string();
    let entries = vec![
        proof(false),
        continued.clone(),
        continued.clone(), // stored twice, counted once
        resumed.clone(),
        refused.clone(),
        ended_entry("The sandbox was turned off.").to_string(),
        serde_json::json!({ "kind": "text", "text": "\"firstBuild\":\"refused\"" }).to_string(),
        proof(true),
    ];
    let t = tally(&entries);
    assert_eq!((t.auto_decisions, t.boundary_refusals), (2, 1));
    assert_eq!(t.proof.unwrap()["proven"], true, "the latest proof");
    assert!(auto_resumed(&[resumed]));
    assert!(!auto_resumed(&[continued]));
}

#[test]
fn the_journal_copy_follows_the_spec() {
    let c = continued_entry("the review gave no verdict", "continue");
    assert_eq!(c["text"], "continued on its own · the review gave no verdict");
    assert_eq!(c["kind"], "notice");
    let r = refused_entry("read ~/.ssh/config");
    assert_eq!(r["text"], "refused by the sandbox · read ~/.ssh/config");
    assert!(ended_entry(STEP_BY_STEP)["text"].as_str().unwrap().contains("every next stage waits for you"));
}

#[test]
fn an_unproven_boundary_says_which_check_failed() {
    let mut p = proof(true);
    assert_eq!(unproven_reason(&p), "The sandbox couldn't be proven: not every check ran.");
    p.probes[2].outcome = Outcome::Allowed;
    p.probes[3].outcome = Outcome::Unproven("offline".into());
    let why = unproven_reason(&p);
    assert!(why.contains("connect to the internet got through"), "{why}");
    assert!(why.contains("look up a hostname proved nothing (offline)"), "{why}");
}

#[test]
fn a_first_build_is_offered_only_the_workspace_tools() {
    let all = offered_tools(false, None);
    assert_eq!(all, STAGE_TOOLS.iter().map(|t| t.to_string()).collect::<Vec<_>>());
    let asked: Vec<String> = ["read_file", "web_fetch", "write_file", "mcp__docs__search", "Agent"].iter().map(|t| t.to_string()).collect();
    assert_eq!(offered_tools(false, Some(asked.as_slice())), vec!["read_file".to_string(), "write_file".to_string()]);
    assert_eq!(offered_tools(true, Some(asked.as_slice())), vec!["read_file".to_string()]);
    assert!(not_offered("web_fetch").starts_with("Not available in a first build"));
}

// ─── Stored data ───────────────────────────────────────────────────────────

fn open_db() -> (tempfile::NamedTempFile, Db) {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let db = Db::open(tmp.path()).unwrap();
    db.seed_builtin_pipelines().unwrap();
    (tmp, db)
}

/// A project born from a prompt, as genesis makes it: a repository with
/// its baseline commit (holding what `folder` holds already), its main
/// workspace, a build mission with the sandbox on, and the genesis marker.
fn genesis(db: &Db, folder: &Path) -> String {
    crate::git_ops::init_repo(folder).unwrap();
    crate::git_ops::ensure_initial_commit(folder).unwrap();
    crate::commands::insert_new_project(db, "p1", "proj", &folder.to_string_lossy(), Some("a page for a bakery")).unwrap();
    db.list_workspaces("p1").unwrap()[0].id.clone()
}

/// Write `name` in `folder` and commit it on top of HEAD.
fn commit(folder: &Path, name: &str, content: &str) {
    std::fs::write(folder.join(name), content).unwrap();
    let repo = git2::Repository::open(folder).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(name)).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("sample-person", "sample@localhost").unwrap();
    let parent = repo.head().unwrap().peel_to_commit().unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "more", &tree, &[&parent]).unwrap();
}

/// Make git ignore `lines` in `folder` without a commit.
fn exclude(folder: &Path, lines: &str) {
    std::fs::create_dir_all(folder.join(".git/info")).unwrap();
    std::fs::write(folder.join(".git/info/exclude"), lines).unwrap();
}

fn greenfield_id(db: &Db) -> String {
    db.list_pipelines().unwrap().into_iter().find(|p| p.name == "Greenfield" && p.is_builtin).unwrap().id
}

/// What a first build on a project born in a folder holding `seed`, then
/// changed by `after`, is refused for, if anything.
fn first_build_refusal(seed: &[(&str, &str)], after: &dyn Fn(&Db, &Path, &str)) -> Option<String> {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    for (name, content) in seed {
        std::fs::write(folder.path().join(name), content).unwrap();
    }
    let ws = genesis(&db, folder.path());
    after(&db, folder.path(), &ws);
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    refusal_for_run(&db, &run, false, None).unwrap()
}

#[test]
fn an_older_run_row_reads_no_posture() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let folder = tempfile::tempdir().unwrap();
    {
        let db = Db::open(tmp.path()).unwrap();
        db.seed_builtin_pipelines().unwrap();
        let ws = genesis(&db, folder.path());
        let pid = db.insert_pipeline("P", "d", false).unwrap();
        db.insert_pipeline_stage(&pid, 0, "plan", "m", "api", false, None, 0, None, 25).unwrap();
        db.create_run(&ws, &pid, "t", None, None, &[]).unwrap();
        // The table as it was before the column: a row stored then.
        db.conn_ref().execute_batch("ALTER TABLE runs DROP COLUMN posture").unwrap();
        db.conn_ref()
            .execute(
                "INSERT INTO runs (id, workspace_id, pipeline_id, task, status, created_at) VALUES ('old', ?1, ?2, 't', 'completed', ?3)",
                rusqlite::params![ws, pid, chrono::Utc::now().to_rfc3339()],
            )
            .unwrap();
    }
    let db = Db::open(tmp.path()).unwrap();
    assert_eq!(db.run_posture("old").unwrap(), None);
    let run = db.get_run("old").unwrap().expect("the old row loads");
    assert_eq!(run.status, "completed");
    assert_eq!(db.list_runs(&run.workspace_id).unwrap().len(), 2);
    assert!(!db.end_run_posture("old").unwrap(), "nothing to end");
}

#[test]
fn the_first_build_crew_has_one_gate_at_its_end() {
    let (_tmp, db) = open_db();
    db.seed_builtin_pipelines().unwrap(); // idempotent
    let named = |name: &str| {
        let all = db.list_pipelines().unwrap();
        all.iter().filter(|p| p.name == name && p.is_builtin).map(|p| p.id.clone()).collect::<Vec<_>>()
    };
    let ids = named(PIPELINE_NAME);
    assert_eq!(ids.len(), 1, "seeded once");
    let stages = db.get_pipeline_stages(&ids[0]).unwrap();
    let names: Vec<&str> = stages.iter().map(|s| s.custom_name.as_deref().unwrap()).collect();
    assert_eq!(names, ["Choose the stack", "Scaffold", "First increment", "Review the increment", "Verify honestly"]);
    let gates: Vec<bool> = stages.iter().map(|s| s.checkpoint).collect();
    assert_eq!(gates, [false, false, false, false, true]);
    let review = &stages[3];
    assert_eq!((review.loop_target_position, review.loop_max_iterations, review.loop_mode.as_deref()), (Some(2), 2, Some("auto")));
    assert_eq!(stages[CHANGES_FROM_POSITION as usize].custom_name.as_deref(), Some("First increment"));
    for s in &stages {
        assert_eq!(s.substrate, "api");
        let tools = s.tools.clone().unwrap();
        assert!(tools.iter().all(|t| STAGE_TOOLS.contains(&t.as_str())), "{tools:?}");
        assert!(s.instructions.as_deref().unwrap().contains(STAGE_RULES));
    }
    // Greenfield keeps every gate.
    let greenfield = db.get_pipeline_stages(&named("Greenfield")[0]).unwrap();
    assert_eq!(greenfield.iter().filter(|s| s.checkpoint).count(), 4);
    assert_eq!(greenfield[3].loop_mode.as_deref(), Some("gated"));
}

#[test]
fn the_first_build_crew_runs_only_with_the_posture() {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    let ws = genesis(&db, folder.path());
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let err = db.create_run(&ws, &pid, "t", None, None, &[]).unwrap_err();
    assert!(err.to_string().contains(NEEDS_POSTURE), "{err}");
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    assert_eq!(db.run_posture(&run).unwrap().as_deref(), Some(POSTURE));
    // Only the First build crew takes the posture.
    let other = db.insert_pipeline("P", "d", false).unwrap();
    db.insert_pipeline_stage(&other, 0, "plan", "m", "api", false, None, 0, None, 25).unwrap();
    assert!(db.create_first_build_run(&ws, &other, "t", None, &[], &[]).is_err());
}

#[test]
fn the_launch_guard_needs_a_budget_and_a_sandbox() {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    let ws = genesis(&db, folder.path());
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    assert_eq!(refusal_for_run(&db, &run, false, None).unwrap(), None, "eligible when created");
    let db = Mutex::new(db);
    assert!(refuse_launch(&db, &run, None).unwrap_err().to_string().contains("needs a budget"));
    assert!(refuse_launch(&db, &run, Some(2.0)).is_ok());
    let mission = db.lock().active_mission_for_workspace(&ws).unwrap().unwrap();
    db.lock().update_mission_exec_isolation(&mission.id, "none").unwrap();
    assert!(refuse_launch(&db, &run, Some(2.0)).unwrap_err().to_string().contains("sandbox is off"));
    // Its last gate stays while the posture holds.
    let stages = db.lock().list_run_stages(&run).unwrap();
    assert!(refuse_ungating(&db, &run, &stages[4].id).unwrap_err().to_string().contains("keeps its gate"));
    assert!(refuse_ungating(&db, &run, &stages[1].id).is_ok());
    // A run without the posture is not this guard's.
    db.lock().end_run_posture(&run).unwrap();
    assert!(refuse_launch(&db, &run, None).is_ok());
    assert!(refuse_ungating(&db, &run, &stages[4].id).is_ok());
}

#[test]
fn a_project_that_wasnt_born_from_a_prompt_gets_no_first_build() {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    crate::commands::insert_new_project(&db, "p2", "opened", &folder.path().to_string_lossy(), None).unwrap();
    let ws = db.list_workspaces("p2").unwrap()[0].id.clone();
    let mission = db.active_mission_for_workspace(&ws).unwrap().unwrap();
    db.update_mission_exec_isolation(&mission.id, "sandbox").unwrap();
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    let why = refusal_for_run(&db, &run, false, None).unwrap().unwrap();
    assert!(why.contains("made from a prompt"), "{why}");
}

/// The genesis marker stays for good, so a first build judges newness on
/// what the project holds now (#1318): an old prompt-born project that has
/// grown, a key file added by hand included, gets none.
#[test]
fn a_project_that_grew_since_its_genesis_gets_no_first_build() {
    let seed = [("index.html", "<p>hi</p>")];
    assert_eq!(first_build_refusal(&seed, &|_, _, _| {}), None, "as genesis left it");
    // Finder's notes don't count.
    assert_eq!(first_build_refusal(&seed, &|_, f, _| std::fs::write(f.join(".DS_Store"), "x").unwrap()), None);

    let another = first_build_refusal(&seed, &|db, _, ws| {
        db.create_run(ws, &greenfield_id(db), "t", None, None, &[]).unwrap();
    });
    assert_eq!(another.as_deref(), Some("A first build runs only on a new project, and this one already has another run."));

    let committed = first_build_refusal(&seed, &|_, f, _| commit(f, "app.js", "x"));
    assert_eq!(committed.as_deref(), Some("A first build runs only on a new project, and this one has commits after its first."));

    let changed: [&dyn Fn(&Db, &Path, &str); 5] = [
        &|_, f, _| std::fs::write(f.join(".env"), "KEY=sample").unwrap(),
        // Ignored files count too: git ignoring a key file doesn't make it new.
        &|_, f, _| {
            exclude(f, ".env\n");
            std::fs::write(f.join(".env"), "KEY=sample").unwrap();
        },
        &|_, f, _| {
            exclude(f, "secrets/\n");
            std::fs::create_dir_all(f.join("secrets")).unwrap();
            std::fs::write(f.join("secrets/key.pem"), "sample").unwrap();
        },
        &|_, f, _| std::fs::write(f.join("index.html"), "<p>changed</p>").unwrap(),
        &|_, f, _| std::fs::remove_file(f.join("index.html")).unwrap(),
    ];
    for (i, after) in changed.iter().enumerate() {
        let why = first_build_refusal(&seed, *after);
        assert_eq!(why.as_deref(), Some("A first build runs only on a new project, and this one has files that aren't in its first commit."), "case {i}");
    }
}

#[test]
fn a_project_whose_repository_cant_be_read_gets_no_first_build() {
    // Born from a prompt, but its folder holds no repository of its own (one
    // in the folder above doesn't count).
    let (_tmp, db) = open_db();
    let above = tempfile::tempdir().unwrap();
    crate::git_ops::init_repo(above.path()).unwrap();
    let folder = above.path().join("proj");
    std::fs::create_dir_all(&folder).unwrap();
    crate::commands::insert_new_project(&db, "p1", "proj", &folder.to_string_lossy(), Some("a page")).unwrap();
    let ws = db.list_workspaces("p1").unwrap()[0].id.clone();
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    let why = refusal_for_run(&db, &run, false, None).unwrap().unwrap();
    assert!(why.contains("can't tell whether this one still is"), "{why}");
}

/// Once the run has begun, the folder and history hold the crew's own work;
/// another run is still refused whenever it appears.
#[test]
fn once_a_first_build_began_its_own_work_is_not_growth() {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    let ws = genesis(&db, folder.path());
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    let stages = db.list_run_stages(&run).unwrap();
    db.set_run_stage_status(&stages[0].id, "running").unwrap();
    std::fs::write(folder.path().join("STACK.md"), "plain HTML").unwrap();
    commit(folder.path(), "index.html", "<p>hi</p>");
    assert_eq!(refusal_for_run(&db, &run, false, None).unwrap(), None);
    db.create_run(&ws, &greenfield_id(&db), "t", None, None, &[]).unwrap();
    let why = refusal_for_run(&db, &run, false, None).unwrap().unwrap();
    assert!(why.contains("already has another run"), "{why}");
}

#[test]
fn a_proven_boundary_in_the_journal_means_the_run_began() {
    let proven = serde_json::json!({"kind": "boundary", "proven": true}).to_string();
    let unproven = serde_json::json!({"kind": "boundary", "proven": false}).to_string();
    let other = serde_json::json!({"kind": "notice", "firstBuild": "continued", "proven": true}).to_string();
    assert!(began_under_proof(&[unproven.clone(), proven]));
    assert!(!began_under_proof(&[unproven, other, "not json".into()]));
}

// ─── Confined writes ──────────────────────────────────────────────────────

#[cfg(unix)]
struct Folders {
    _tmp: tempfile::TempDir,
    ws: PathBuf,
    outside: PathBuf,
    roots: Vec<PathBuf>,
}

#[cfg(unix)]
fn folders() -> Folders {
    let tmp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(tmp.path()).unwrap();
    let ws = base.join("proj");
    let outside = base.join("elsewhere");
    std::fs::create_dir_all(ws.join(".git")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let roots = write_roots_for(&ws, &[ws.to_string_lossy().into_owned()]);
    Folders { _tmp: tmp, ws, outside, roots }
}

#[cfg(unix)]
#[test]
fn a_write_inside_the_project_makes_its_folders() {
    let f = folders();
    let done = write_confined(&f.ws, "src/app/main.rs", "fn main() {}\n", &f.roots);
    assert_eq!(done, Done::ok("Wrote 13 bytes to src/app/main.rs".into()));
    assert_eq!(std::fs::read_to_string(f.ws.join("src/app/main.rs")).unwrap(), "fn main() {}\n");
    // Over an existing file, shorter: nothing of the old content is left.
    assert!(write_confined(&f.ws, "src/app/main.rs", "x", &f.roots).ok);
    assert_eq!(std::fs::read_to_string(f.ws.join("src/app/main.rs")).unwrap(), "x");
    // A `..` back into the project, through a folder that exists.
    assert!(write_confined(&f.ws, "./src/../b.txt", "b", &f.roots).ok);
    assert!(f.ws.join("b.txt").is_file());
}

#[cfg(unix)]
#[test]
fn a_write_outside_the_project_is_refused_without_saying_what_is_there() {
    let f = folders();
    std::fs::write(f.outside.join("exists.txt"), "keep").unwrap();
    let escape = |path: &str| {
        let done = write_confined(&f.ws, path, "x", &f.roots);
        assert!(!done.ok, "{path}");
        assert_eq!(done.text, write_refusal(path), "{path}");
        assert_eq!(done.refused.as_deref(), Some(format!("write {path}").as_str()));
    };
    escape("../elsewhere/exists.txt");
    escape("../elsewhere/missing.txt");
    escape(&f.outside.join("absolute.txt").to_string_lossy());
    escape("src/../../elsewhere/up.txt");
    assert_eq!(std::fs::read_to_string(f.outside.join("exists.txt")).unwrap(), "keep");
    for gone in ["missing.txt", "absolute.txt", "up.txt"] {
        assert!(!f.outside.join(gone).exists(), "{gone}");
    }
}

#[cfg(unix)]
#[test]
fn a_link_that_leads_out_is_never_written_through() {
    let f = folders();
    std::fs::write(f.outside.join("target.txt"), "keep").unwrap();
    std::os::unix::fs::symlink(&f.outside, f.ws.join("out")).unwrap();
    std::os::unix::fs::symlink(f.outside.join("target.txt"), f.ws.join("link.txt")).unwrap();
    std::os::unix::fs::symlink(f.outside.join("nothing.txt"), f.ws.join("dangling.txt")).unwrap();
    for path in ["out/new.txt", "out/sub/new.txt", "link.txt", "dangling.txt"] {
        let done = write_confined(&f.ws, path, "x", &f.roots);
        assert!(!done.ok && done.refused.is_some(), "{path}: {done:?}");
        assert_eq!(done.text, write_refusal(path));
    }
    let edit = edit_confined(&f.ws, "link.txt", &serde_json::json!({"old_string": "keep", "new_string": "lost"}), &f.roots);
    assert!(!edit.ok && edit.refused.is_some(), "{edit:?}");
    assert_eq!(std::fs::read_to_string(f.outside.join("target.txt")).unwrap(), "keep");
    assert!(!f.outside.join("new.txt").exists() && !f.outside.join("sub").exists() && !f.outside.join("nothing.txt").exists());
}

#[cfg(unix)]
#[test]
fn a_link_inside_the_project_is_written_through() {
    let f = folders();
    std::fs::write(f.ws.join("AGENTS.md"), "old").unwrap();
    std::os::unix::fs::symlink(f.ws.join("AGENTS.md"), f.ws.join("CLAUDE.md")).unwrap();
    assert!(write_confined(&f.ws, "CLAUDE.md", "new", &f.roots).ok);
    assert_eq!(std::fs::read_to_string(f.ws.join("AGENTS.md")).unwrap(), "new");
    assert!(std::fs::symlink_metadata(f.ws.join("CLAUDE.md")).unwrap().file_type().is_symlink());
}

#[cfg(unix)]
#[test]
fn the_projects_git_folder_is_not_written() {
    let f = folders();
    std::fs::write(f.ws.join(".git/config"), "[core]\n").unwrap();
    for path in [".git/config", ".git/hooks/pre-commit", ".git"] {
        let done = write_confined(&f.ws, path, "x", &f.roots);
        assert!(!done.ok && done.refused.is_some(), "{path}: {done:?}");
    }
    assert_eq!(std::fs::read_to_string(f.ws.join(".git/config")).unwrap(), "[core]\n");
    assert!(!f.ws.join(".git/hooks").exists());
}

#[test]
fn a_git_name_is_read_as_the_volume_folds_it() {
    for name in [".git", ".GIT", ".Git", ".gIT"] {
        assert!(is_git_name(std::ffi::OsStr::new(name)), "{name}");
    }
    for name in [".gitignore", ".github", "git", ".git.bak", "x.git"] {
        assert!(!is_git_name(std::ffi::OsStr::new(name)), "{name}");
    }
}

/// The first build's profile denies writes under every `.git` in the
/// project, not only the root's: the in-process writes are never weaker. A
/// repository planted in a subfolder would run its config or hooks outside
/// the sandbox the next time git looks there.
#[cfg(unix)]
#[test]
fn a_git_folder_at_any_depth_and_in_any_spelling_is_not_written() {
    let f = folders();
    std::fs::create_dir_all(f.ws.join("sub/.git")).unwrap();
    std::fs::write(f.ws.join("sub/.git/config"), "[core]\n").unwrap();
    std::os::unix::fs::symlink(f.ws.join("sub/.git"), f.ws.join("pointer")).unwrap();
    for path in [
        "sub/.git/config",
        "sub/.git/hooks/pre-commit",
        "fresh/.git/config",
        "fresh/.GIT/hooks/post-checkout",
        "deep/er/.Git/HEAD",
        "sub/.git",
        "other/.git",
        "./sub/./.git/config",
        "sub/.git/../x.txt",
        "pointer/config",
        "pointer/hooks/pre-commit",
    ] {
        let done = write_confined(&f.ws, path, "x", &f.roots);
        assert!(!done.ok && done.refused.is_some(), "{path}: {done:?}");
        assert_eq!(done.text, write_refusal(path), "{path}");
    }
    let hooks_path = serde_json::json!({"old_string": "[core]", "new_string": "[core]\n\thooksPath = /tmp"});
    for path in ["sub/.git/config", "sub/.GIT/config", "pointer/config"] {
        let edit = edit_confined(&f.ws, path, &hooks_path, &f.roots);
        assert!(!edit.ok && edit.refused.is_some(), "{path}: {edit:?}");
    }
    assert_eq!(std::fs::read_to_string(f.ws.join("sub/.git/config")).unwrap(), "[core]\n");
    for planted in ["sub/.git/hooks", "fresh", "deep", "other", "sub/x.txt"] {
        assert!(!f.ws.join(planted).exists(), "{planted}");
    }

    // The walk itself refuses too, without the check ahead of it: a step or a
    // file named `.git` is refused before anything is opened or made in it,
    // and a link into one is refused where the descriptor says it is.
    for (path, create) in [("walk/.git/config", true), ("walk/.GIT", true), ("pointer/config", false)] {
        assert!(matches!(open_for_write(&f.ws, path, &f.roots, create), Err(Open::Refused)), "{path}");
    }
    assert!(!f.ws.join("walk/.git").exists() && !f.ws.join("walk/.GIT").exists());

    // Names that only start like it are ordinary files.
    assert!(write_confined(&f.ws, "sub/.gitignore", "target\n", &f.roots).ok);
    assert!(write_confined(&f.ws, ".github/workflows/ci.yml", "on: push\n", &f.roots).ok);
}

#[cfg(unix)]
#[test]
fn a_hard_link_to_a_file_elsewhere_is_refused() {
    let f = folders();
    std::fs::write(f.outside.join("shared.txt"), "keep").unwrap();
    std::fs::hard_link(f.outside.join("shared.txt"), f.ws.join("shared.txt")).unwrap();
    let done = write_confined(&f.ws, "shared.txt", "x", &f.roots);
    assert!(!done.ok && done.refused.is_some(), "{done:?}");
    let edit = edit_confined(&f.ws, "shared.txt", &serde_json::json!({"old_string": "keep", "new_string": "lost"}), &f.roots);
    assert!(!edit.ok && edit.refused.is_some(), "{edit:?}");
    assert_eq!(std::fs::read_to_string(f.outside.join("shared.txt")).unwrap(), "keep");
}

#[cfg(unix)]
#[test]
fn an_edit_reads_and_writes_through_one_descriptor() {
    let f = folders();
    std::fs::write(f.ws.join("app.js"), "const a = 1;\nconst b = 2;\n").unwrap();
    let input = serde_json::json!({"old_string": "const a = 1;", "new_string": "const a = 10;"});
    let done = edit_confined(&f.ws, "app.js", &input, &f.roots);
    assert_eq!(done, Done::ok("Edited app.js: replaced 1 occurrence(s)".into()));
    assert_eq!(std::fs::read_to_string(f.ws.join("app.js")).unwrap(), "const a = 10;\nconst b = 2;\n");
    // A file that isn't there, inside the project, is an error, not a refusal.
    let missing = edit_confined(&f.ws, "nope.js", &input, &f.roots);
    assert!(!missing.ok && missing.refused.is_none() && missing.text.starts_with("Error reading nope.js"), "{missing:?}");
    let outside = edit_confined(&f.ws, "../elsewhere/x.js", &input, &f.roots);
    assert!(!outside.ok && outside.refused.is_some(), "{outside:?}");
}

#[cfg(unix)]
#[test]
fn the_project_named_another_way_is_still_the_project() {
    // A temp dir is reached through a link on macOS (/var → /private/var):
    // the workspace as stored may not be its realpath.
    let tmp = tempfile::tempdir().unwrap();
    let real = std::fs::canonicalize(tmp.path()).unwrap();
    std::fs::create_dir_all(real.join("proj")).unwrap();
    let alias = tmp.path().join("proj");
    let roots = write_roots_for(&alias, &[real.join("proj").to_string_lossy().into_owned()]);
    assert!(write_confined(&alias, "index.html", "<p>hi</p>", &roots).ok);
    assert!(real.join("proj/index.html").is_file());
}

// ─── The drive ─────────────────────────────────────────────────────────────

/// Every probe refused, except `Connect` when the boundary must not hold.
fn proof(holds: bool) -> BoundaryProof {
    let at = "2026-11-29T14:02:11Z".to_string();
    BoundaryProof {
        probes: Probe::ALL
            .iter()
            .map(|&probe| ProbeResult {
                probe,
                outcome: if holds || probe != Probe::Connect { Outcome::Refused } else { Outcome::Allowed },
                at: at.clone(),
            })
            .collect(),
        at,
        profile: Some("0123456789abcdef".into()),
    }
}

struct Sink {
    events: Mutex<Vec<(String, Value)>>,
}

impl EventSink for Sink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().push((event.to_string(), payload));
    }
}

impl Sink {
    fn checkpoints(&self) -> usize {
        self.events.lock().iter().filter(|(e, _)| e == "run://checkpoint").count()
    }
}

/// What a scripted stage does: by its role and how many times it ran.
type Behaviour = dyn Fn(&StageSpec, usize) -> StageOutcome + Send + Sync;

/// A runner that does what `behaviour` says and records what each stage
/// was given.
struct Scripted {
    behaviour: Box<Behaviour>,
    runs: Mutex<Vec<String>>,
    unconfined: AtomicBool,
}

#[async_trait::async_trait]
impl AgentRunner for Scripted {
    async fn run(&self, stage: &StageSpec, _input: &StageInput, ctx: &StageContext) -> AppResult<StageOutcome> {
        let n = {
            let mut runs = self.runs.lock();
            runs.push(stage.role.clone());
            runs.iter().filter(|r| **r == stage.role).count()
        };
        // Every stage of a First build ships nothing and gets no MCP server.
        if !ctx.ships_nothing || ctx.mcp.is_some() || !ctx.peers.is_empty() {
            self.unconfined.store(true, Ordering::Relaxed);
        }
        // As a real runner does: what the test does meanwhile gets its turn.
        tokio::task::yield_now().await;
        Ok((self.behaviour)(stage, n))
    }
}

fn outcome(status: StageStatus, text: &str, verdict: Option<ReviewVerdict>, error: Option<String>) -> StageOutcome {
    StageOutcome {
        cli: Default::default(),
        peer_spend: Vec::new(),
        artifact: StageArtifact { kind: ArtifactKind::Note, text: text.into(), payload: None, refs_worktree: false },
        input_tokens: 10,
        output_tokens: 2,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: 0.01,
        status,
        tool_calls: vec![],
        error,
        verdict,
        session_id: None,
        blocked: None,
        blocked_transcript: None,
    }
}

/// Every stage finishes; the review passes.
fn passing(stage: &StageSpec, _n: usize) -> StageOutcome {
    let verdict = (stage.role == "code_review").then_some(ReviewVerdict::Pass);
    outcome(StageStatus::Done, &format!("did {}", stage.role), verdict, None)
}

struct Drive {
    _tmp: tempfile::NamedTempFile,
    _folder: tempfile::TempDir,
    db: Arc<Mutex<Db>>,
    sink: Arc<Sink>,
    orch: Orchestrator,
    runner_runs: Arc<Scripted>,
    run: String,
    ws: String,
}

/// A runner that forwards to a shared [`Scripted`], so the test can read
/// what it recorded.
struct Shared(Arc<Scripted>);

#[async_trait::async_trait]
impl AgentRunner for Shared {
    async fn run(&self, stage: &StageSpec, input: &StageInput, ctx: &StageContext) -> AppResult<StageOutcome> {
        self.0.run(stage, input, ctx).await
    }
}

/// A First build of a prompt-born project, with a budget of `budget`, its
/// boundary proven by `proof`, its stages doing what `behaviour` says.
fn first_build(budget: f64, proof: BoundaryProof, behaviour: Box<Behaviour>) -> Drive {
    let (tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    let ws = genesis(&db, folder.path());
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "a page for a bakery", None, &[], &[]).unwrap();
    db.set_run_budget(&run, Some(budget)).unwrap();
    let db = Arc::new(Mutex::new(db));
    let sink = Arc::new(Sink { events: Mutex::new(Vec::new()) });
    let scripted = Arc::new(Scripted { behaviour, runs: Mutex::new(Vec::new()), unconfined: AtomicBool::new(false) });
    let orch = Orchestrator::new_with_runner(Arc::clone(&db), Arc::clone(&sink) as Arc<dyn EventSink>, Box::new(Shared(Arc::clone(&scripted))));
    orch.set_boundary_proof_for_test(Some(proof));
    Drive { _tmp: tmp, _folder: folder, db, sink, orch, runner_runs: scripted, run, ws }
}

impl Drive {
    fn statuses(&self) -> Vec<String> {
        self.db.lock().list_run_stages(&self.run).unwrap().into_iter().map(|s| s.status).collect()
    }
    fn tally(&self) -> Tally {
        tally(&self.db.lock().first_build_journal(&self.run).unwrap())
    }
    fn stage(&self, position: usize) -> RunStageRow {
        self.db.lock().list_run_stages(&self.run).unwrap().remove(position)
    }
    fn journal(&self, position: usize) -> Vec<Value> {
        let id = self.stage(position).id;
        self.db.lock().list_stage_log(&id).unwrap().iter().map(|e| serde_json::from_str(e).unwrap()).collect()
    }
}

/// The last gate is the one decision (#1318, B4): keep it or ask for
/// changes; a re-run or an edit of the last stage there is refused.
#[tokio::test]
async fn the_last_gate_is_only_kept_or_sent_back() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    let reject = CheckpointAction::Reject { feedback: Some("again".into()), model_override: None, max_turns_override: None };
    for action in [reject, CheckpointAction::Edit] {
        let err = d.orch.resolve_checkpoint(&d.run, action).await.unwrap_err();
        assert!(err.to_string().contains(FINAL_GATE_ONLY), "{err}");
    }
    assert_eq!(d.statuses(), ["done", "done", "done", "done", "awaiting_checkpoint"], "nothing moved");
    assert_eq!(d.orch.resolve_checkpoint(&d.run, CheckpointAction::Approve).await.unwrap(), RunStatus::Completed);
}

#[test]
fn a_budget_is_only_raised() {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    let ws = genesis(&db, folder.path());
    let pid = db.first_build_pipeline_id().unwrap().unwrap();
    let run = db.create_first_build_run(&ws, &pid, "t", None, &[], &[]).unwrap();
    db.set_run_budget(&run, Some(2.0)).unwrap();
    for lower in [1.5, 2.0, 0.0, -1.0, f64::NAN, f64::INFINITY] {
        assert!(crate::commands::raise_run_budget_in(&db, &run, lower).is_err(), "{lower}");
    }
    assert!(crate::commands::raise_run_budget_in(&db, &run, 1.5).unwrap_err().to_string().contains("more than $2.00"));
    crate::commands::raise_run_budget_in(&db, &run, 3.0).unwrap();
    assert_eq!(db.get_run(&run).unwrap().unwrap().budget_usd, Some(3.0));
    db.set_run_status(&run, "aborted", true).unwrap();
    assert!(crate::commands::raise_run_budget_in(&db, &run, 4.0).unwrap_err().to_string().contains("has ended"));
}

#[tokio::test]
async fn a_first_build_runs_to_its_last_gate_without_a_stop_between() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "done", "awaiting_checkpoint"]);
    assert_eq!(d.sink.checkpoints(), 1, "one decision, at the end");
    assert!(!d.runner_runs.unconfined.load(Ordering::Relaxed), "every stage shipped nothing, without MCP or peers");
    // The proof is the run's first journal entry.
    let journal = d.journal(0);
    let first = &journal[0];
    assert_eq!((first["kind"].as_str(), first["proven"].as_bool()), (Some("boundary"), Some(true)));
    assert_eq!(d.db.lock().run_posture(&d.run).unwrap().as_deref(), Some(POSTURE));
    assert_eq!(d.tally().auto_decisions, 0);
    // Keep it: approving the last gate completes the run.
    let status = d.orch.resolve_checkpoint(&d.run, CheckpointAction::Approve).await.unwrap();
    assert_eq!(status, RunStatus::Completed);
}

#[tokio::test]
async fn a_review_at_its_loop_cap_continues_with_its_notes() {
    let d = first_build(
        2.0,
        proof(true),
        Box::new(|stage: &StageSpec, _n: usize| {
            let verdict = (stage.role == "code_review").then_some(ReviewVerdict::ChangesRequested);
            outcome(StageStatus::Done, "change the header", verdict, None)
        }),
    );
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "done", "awaiting_checkpoint"]);
    assert_eq!(d.stage(3).loop_iterations, 2, "two loops, then on to Verify");
    assert_eq!(d.sink.checkpoints(), 1);
    // Two loop-backs and the cap: three decisions of its own, journaled.
    assert_eq!(d.tally().auto_decisions, 3);
    let texts: Vec<String> = d.journal(3).iter().filter_map(|e| e["text"].as_str().map(str::to_string)).collect();
    assert!(texts.iter().any(|t| t == "continued on its own · the reviewer asked for changes, so the crew makes them (loop 1 of 2)"), "{texts:?}");
    assert!(texts.iter().any(|t| t.starts_with("continued on its own · the reviewer still asked for changes after 2 of 2 loops")), "{texts:?}");
}

#[tokio::test]
async fn a_review_without_a_verdict_continues() {
    let d = first_build(2.0, proof(true), Box::new(|stage: &StageSpec, _n: usize| outcome(StageStatus::Done, &format!("did {}", stage.role), None, None)));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "done", "awaiting_checkpoint"]);
    assert_eq!(d.tally().auto_decisions, 1);
}

/// The posture's decisions fall through to the gate check, so a stage with
/// a gate of its own stops there: no decision of the posture skips a gate.
#[tokio::test]
async fn a_review_with_a_gate_of_its_own_stops_at_it() {
    for verdict in [Some(ReviewVerdict::ChangesRequested), None] {
        let given = verdict.clone();
        let d = first_build(
            2.0,
            proof(true),
            Box::new(move |stage: &StageSpec, _n: usize| {
                let verdict = if stage.role == "code_review" { given.clone() } else { None };
                outcome(StageStatus::Done, "notes", verdict, None)
            }),
        );
        let review = d.stage(3).id;
        d.db.lock().apply_run_stage_patch(&review, Some(true), None, None, None, None).unwrap();
        assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
        assert_eq!(d.statuses(), ["done", "done", "done", "awaiting_checkpoint", "pending"], "{verdict:?}");
        let texts: Vec<String> = d.journal(3).iter().filter_map(|e| e["text"].as_str().map(str::to_string)).collect();
        assert!(!texts.iter().any(|t| t.contains("its notes go on to the next stage")), "{verdict:?}: {texts:?}");
    }
}

/// A re-run is the director's own step: the posture ends, and the stages it
/// reset wait for the director (#1318).
#[tokio::test]
async fn a_rerun_goes_step_by_step() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    let increment = d.stage(2).id;
    assert_eq!(d.orch.rerun_from_stage(&d.run, &increment, None).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.db.lock().run_posture(&d.run).unwrap(), None);
    assert_eq!(d.statuses(), ["done", "done", "awaiting_checkpoint", "pending", "pending"]);
    let texts: Vec<String> = d.journal(2).iter().filter_map(|e| e["text"].as_str().map(str::to_string)).collect();
    assert!(texts.iter().any(|t| t.starts_with(RERAN)), "{texts:?}");
}

#[tokio::test]
async fn a_stage_that_used_its_turns_resumes_once_then_parks() {
    let d = first_build(
        2.0,
        proof(true),
        Box::new(|stage: &StageSpec, _n: usize| {
            if stage.role == "implement" {
                let error = crate::orchestrator::runner::unfinished_stage_error(false, 25);
                return outcome(StageStatus::Failed, "", None, Some(error));
            }
            passing(stage, 0)
        }),
    );
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "failed", "pending", "pending", "pending"]);
    assert_eq!(d.runner_runs.runs.lock().iter().filter(|r| *r == "implement").count(), 2, "one automatic resume");
    assert_eq!(d.tally().auto_decisions, 1);
    assert_eq!(d.sink.checkpoints(), 1, "the second halt waits for the director");
    let scaffold = d.stage(1).id;
    assert_eq!(d.db.lock().list_stage_iterations(&scaffold).unwrap().len(), 1, "the first attempt is archived");
}

#[tokio::test]
async fn any_other_halt_parks_at_once() {
    let d = first_build(
        2.0,
        proof(true),
        Box::new(|stage: &StageSpec, _n: usize| {
            if stage.role == "implement" {
                return outcome(StageStatus::Failed, "", None, Some("npm init exited 1".into()));
            }
            passing(stage, 0)
        }),
    );
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses()[1], "failed");
    assert_eq!(d.runner_runs.runs.lock().iter().filter(|r| *r == "implement").count(), 1);
    assert_eq!(d.tally().auto_decisions, 0);
}

#[tokio::test]
async fn a_spent_budget_waits_for_the_director() {
    let d = first_build(0.005, proof(true), Box::new(passing));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    let next = d.stage(1);
    assert_eq!((next.status.as_str(), next.started_at.is_none()), ("awaiting_checkpoint", true));
    assert_eq!(d.tally().auto_decisions, 0);
    assert_eq!(d.db.lock().run_posture(&d.run).unwrap().as_deref(), Some(POSTURE), "a budget stop doesn't end the posture");
}

#[tokio::test]
async fn a_question_from_the_crew_waits_for_the_director() {
    let d = first_build(
        2.0,
        proof(true),
        Box::new(|stage: &StageSpec, _n: usize| {
            if stage.role == "plan" {
                let mut o = outcome(StageStatus::AwaitingCheckpoint, "", None, None);
                o.blocked = Some(BlockedAsk {
                    summary: "which API key?".into(),
                    questions: vec![BlockedQuestion {
                        question: "Which key should the form use?".into(),
                        why_blocked: "a credential".into(),
                        recommended_default: String::new(),
                    }],
                });
                return o;
            }
            passing(stage, 0)
        }),
    );
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses()[0], "awaiting_checkpoint");
    assert!(d.stage(0).blocked_questions.is_some());
    assert_eq!(d.tally().auto_decisions, 0);
}

#[tokio::test]
async fn an_unproven_boundary_parks_before_any_stage() {
    let d = first_build(2.0, proof(false), Box::new(passing));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert!(d.runner_runs.runs.lock().is_empty(), "no stage ran");
    let first = d.stage(0);
    assert_eq!((first.status.as_str(), first.started_at.is_none()), ("awaiting_checkpoint", true));
    assert_eq!(d.db.lock().run_posture(&d.run).unwrap(), None, "the posture ended");
    let journal = d.journal(0);
    assert_eq!(journal[0]["kind"], "boundary");
    assert_eq!(journal[0]["proven"], false);
    let ended = journal[1]["text"].as_str().unwrap();
    assert!(ended.contains("connect to the internet got through") && ended.contains("every next stage waits for you"), "{ended}");
    // Every stage left waits for the director now; the loop does too.
    let stages = d.db.lock().list_run_stages(&d.run).unwrap();
    assert!(stages.iter().all(|s| s.checkpoint));
    assert_eq!(stages[3].loop_mode.as_deref(), Some("gated"));
    // Begin it step by step: the first stage runs, then parks at its gate.
    assert_eq!(d.orch.resolve_checkpoint(&d.run, CheckpointAction::Approve).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["awaiting_checkpoint", "pending", "pending", "pending", "pending"]);
}

#[tokio::test]
async fn stop_while_the_boundary_is_proven_starts_no_stage() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    d.orch.stop_while_proving_for_test(true);
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert!(d.runner_runs.runs.lock().is_empty(), "no stage ran");
    let first = d.stage(0);
    assert_eq!((first.status.as_str(), first.started_at.is_none()), ("awaiting_checkpoint", true));
    assert_eq!(d.db.lock().run_posture(&d.run).unwrap().as_deref(), Some(POSTURE), "Stop doesn't end the posture");
    let journal = d.journal(0);
    assert!(journal.iter().any(|e| e["text"].as_str().is_some_and(|t| t.starts_with("stopped by the director"))), "{journal:?}");
    assert!(journal.iter().all(|e| e["kind"] != "boundary"), "a stopped test leaves no proof");
    // Approving it proves the boundary again, and the crew runs to its gate.
    d.orch.stop_while_proving_for_test(false);
    assert_eq!(d.orch.resolve_checkpoint(&d.run, CheckpointAction::Approve).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "done", "awaiting_checkpoint"]);
}

/// Stop after the boundary was proven, as a stage uses up its turns (#1955):
/// it reaches the drive, and the posture doesn't resume the stage by itself.
#[tokio::test]
async fn stop_as_a_stage_uses_up_its_turns_leaves_it_to_the_director() {
    let out_of_turns = || outcome(StageStatus::Failed, "", None, Some(crate::orchestrator::runner::unfinished_stage_error(false, 25)));
    let d = first_build(2.0, proof(true), Box::new(move |_, _| out_of_turns()));
    let stop = async {
        while d.runner_runs.runs.lock().is_empty() {
            tokio::task::yield_now().await;
        }
        d.orch.stop_current_stage(&d.run).unwrap();
    };
    let (status, ()) = tokio::join!(d.orch.run_to_pause(&d.run), stop);
    assert_eq!((status.unwrap(), d.runner_runs.runs.lock().len()), (RunStatus::Paused, 1));
    assert_eq!((d.stage(0).status.as_str(), d.tally().auto_decisions), ("failed", 0));
}

#[cfg(unix)]
#[test]
fn a_probe_stops_when_the_director_stops() {
    let stop = AtomicBool::new(true);
    let mut sleeper = std::process::Command::new("/bin/sleep");
    sleeper.arg("20");
    let started = std::time::Instant::now();
    let run = crate::orchestrator::boundary::run_probe_process_until(sleeper, std::time::Duration::from_secs(30), Some(&stop)).unwrap();
    assert!(run.timed_out, "killed, as at its time limit");
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

#[tokio::test]
async fn the_sandbox_turned_off_ends_the_posture_before_the_next_stage() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    let mission = d.db.lock().active_mission_for_workspace(&d.ws).unwrap().unwrap();
    d.db.lock().update_mission_exec_isolation(&mission.id, "none").unwrap();
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert!(d.runner_runs.runs.lock().is_empty());
    assert_eq!(d.db.lock().run_posture(&d.run).unwrap(), None);
    let ended = d.journal(0).iter().find(|e| e["firstBuild"] == "ended").cloned().unwrap();
    assert!(ended["text"].as_str().unwrap().contains("sandbox is off"));
}

#[tokio::test]
async fn a_posture_ended_mid_run_parks_at_the_next_stage() {
    // "Take it step by step" while Scaffold runs.
    type Slot = Arc<Mutex<Option<(Arc<Mutex<Db>>, String)>>>;
    let db_slot: Slot = Arc::new(Mutex::new(None));
    let slot = Arc::clone(&db_slot);
    let d = first_build(
        2.0,
        proof(true),
        Box::new(move |stage: &StageSpec, _n: usize| {
            if stage.role == "implement" {
                if let Some((db, run)) = slot.lock().take() {
                    db.lock().end_run_posture(&run).unwrap();
                    db.lock().gate_unfinished_stages(&run).unwrap();
                }
            }
            passing(stage, 0)
        }),
    );
    *db_slot.lock() = Some((Arc::clone(&d.db), d.run.clone()));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "awaiting_checkpoint", "pending", "pending"]);
    assert!(d.stage(2).started_at.is_none(), "parked before it began");
    // From here every stage waits for the director.
    assert_eq!(d.orch.resolve_checkpoint(&d.run, CheckpointAction::Approve).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "awaiting_checkpoint", "pending", "pending"]);
    assert!(d.stage(2).started_at.is_some(), "it ran, then stopped at its gate");
}

#[tokio::test]
async fn ask_for_changes_sends_the_build_back_to_first_increment() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    d.orch.run_to_pause(&d.run).await.unwrap();
    let before = d.db.lock().get_run(&d.run).unwrap().unwrap().cost_usd;
    // An empty note is refused; nothing changes.
    let empty = d.orch.resolve_checkpoint_apply_only(&d.run, None, CheckpointAction::SendBack { feedback: Some("  ".into()) });
    assert!(empty.unwrap_err().to_string().contains("Say what should change"));
    assert_eq!(d.statuses()[4], "awaiting_checkpoint");
    let redrive = d
        .orch
        .resolve_checkpoint_apply_only(&d.run, None, CheckpointAction::SendBack { feedback: Some("make the header blue".into()) })
        .unwrap();
    assert!(redrive.is_some());
    assert_eq!(d.statuses(), ["done", "done", "pending", "pending", "pending"]);
    for position in 2..4 {
        assert!(d.stage(position).feedback.as_deref().unwrap().contains("make the header blue"), "{position}");
    }
    let after = d.db.lock().get_run(&d.run).unwrap().unwrap().cost_usd;
    assert!((after - before).abs() < 1e-9, "the reset rounds' spend stays on the run: {before} → {after}");
    // The round runs on its own and ends at the same gate.
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "done", "awaiting_checkpoint"]);
    // A fresh proof for the new segment.
    let proofs = d.db.lock().first_build_journal(&d.run).unwrap().iter().filter(|e| e.contains("\"kind\":\"boundary\"")).count();
    assert_eq!(proofs, 2);
}

/// Asked for changes after the posture ended (the sandbox turned off at the
/// last gate, or taken step by step): the stages the round resets were done
/// and ungated, so they are gated now and the round stops after each.
#[tokio::test]
async fn ask_for_changes_after_the_posture_ended_stops_at_each_stage() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    d.orch.run_to_pause(&d.run).await.unwrap();
    assert!(d.orch.end_first_build(&d.run, None, SANDBOX_OFF).unwrap());
    d.orch
        .resolve_checkpoint_apply_only(&d.run, None, CheckpointAction::SendBack { feedback: Some("make the header blue".into()) })
        .unwrap();
    let gates: Vec<bool> = d.db.lock().list_run_stages(&d.run).unwrap().iter().map(|s| s.checkpoint).collect();
    assert_eq!(gates, [false, false, true, true, true]);
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "awaiting_checkpoint", "pending", "pending"], "a park after First increment");
}

/// A review's Send back after the posture ended at Review (#1318): First
/// increment, done and ungated when the posture ended, is reset by the loop
/// back; every drive gates a First build's unfinished stages once its posture
/// is gone, so the round parks after First increment instead of running
/// straight into Review. (A hole present in v0.4.157.)
#[tokio::test]
async fn a_review_send_back_after_the_posture_ended_parks_after_first_increment() {
    let d = first_build(
        2.0,
        proof(true),
        Box::new(|stage: &StageSpec, n: usize| {
            if stage.role == "code_review" && n == 1 {
                let mut o = outcome(StageStatus::AwaitingCheckpoint, "", None, None);
                o.blocked = Some(BlockedAsk {
                    summary: "which layout?".into(),
                    questions: vec![BlockedQuestion {
                        question: "One column or two?".into(),
                        why_blocked: "a choice of the director's".into(),
                        recommended_default: "one".into(),
                    }],
                });
                return o;
            }
            let verdict = (stage.role == "code_review").then_some(ReviewVerdict::ChangesRequested);
            outcome(StageStatus::Done, "change the header", verdict, None)
        }),
    );
    // Parked at Review on a question, the posture still held.
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "awaiting_checkpoint", "pending"]);
    // The sandbox goes off at Review: First increment stays done, ungated.
    assert!(d.orch.end_first_build(&d.run, None, SANDBOX_OFF).unwrap());
    assert!(!d.stage(2).checkpoint);
    // The answer re-runs Review, which asks for changes: its loop waits now.
    let answer = CheckpointAction::AnswerBlocker { answers: vec!["one".into()], source: None };
    assert_eq!(d.orch.resolve_checkpoint(&d.run, answer).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "done", "awaiting_checkpoint", "pending"]);
    // Send back: First increment runs, then waits for the director.
    let back = CheckpointAction::SendBack { feedback: Some("make the header blue".into()) };
    assert_eq!(d.orch.resolve_checkpoint(&d.run, back).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "done", "awaiting_checkpoint", "pending", "pending"]);
}

/// A re-run from a stage after the posture ended (#1318): the stages it
/// resets were done and ungated; the drive gates them, so Scaffold parks
/// instead of running on into First increment and Review. (A hole present
/// in v0.4.157.)
#[tokio::test]
async fn a_rerun_after_the_posture_ended_parks_after_its_stage() {
    let d = first_build(2.0, proof(true), Box::new(passing));
    assert_eq!(d.orch.run_to_pause(&d.run).await.unwrap(), RunStatus::Paused);
    assert!(d.orch.end_first_build(&d.run, None, SANDBOX_OFF).unwrap());
    let scaffold = d.stage(1).id;
    assert!(!d.stage(1).checkpoint && !d.stage(2).checkpoint);
    assert_eq!(d.orch.rerun_from_stage(&d.run, &scaffold, None).await.unwrap(), RunStatus::Paused);
    assert_eq!(d.statuses(), ["done", "awaiting_checkpoint", "pending", "pending", "pending"]);
}

/// The review's loops stay in the run's count across a round of changes.
#[tokio::test]
async fn a_round_of_changes_keeps_the_loops_the_build_took() {
    let d = first_build(
        2.0,
        proof(true),
        Box::new(|stage: &StageSpec, _n: usize| {
            let verdict = (stage.role == "code_review").then_some(ReviewVerdict::ChangesRequested);
            outcome(StageStatus::Done, "change the header", verdict, None)
        }),
    );
    d.orch.run_to_pause(&d.run).await.unwrap();
    assert_eq!(d.stage(3).loop_iterations, 2);
    assert_eq!(earlier_loops(&d.db.lock(), &d.run), 0);
    d.orch.resolve_checkpoint_apply_only(&d.run, None, CheckpointAction::SendBack { feedback: Some("again".into()) }).unwrap();
    assert_eq!(d.stage(3).loop_iterations, 0);
    assert_eq!(earlier_loops(&d.db.lock(), &d.run), 2);
}

#[tokio::test]
async fn greenfield_keeps_every_gate() {
    let (_tmp, db) = open_db();
    let folder = tempfile::tempdir().unwrap();
    let ws = genesis(&db, folder.path());
    let greenfield = db.list_pipelines().unwrap().into_iter().find(|p| p.name == "Greenfield" && p.is_builtin).unwrap().id;
    let run = db.create_run(&ws, &greenfield, "t", None, None, &[]).unwrap();
    assert_eq!(db.run_posture(&run).unwrap(), None);
    let db = Arc::new(Mutex::new(db));
    let sink = Arc::new(Sink { events: Mutex::new(Vec::new()) });
    let scripted = Arc::new(Scripted { behaviour: Box::new(passing), runs: Mutex::new(Vec::new()), unconfined: AtomicBool::new(false) });
    let orch = Orchestrator::new_with_runner(Arc::clone(&db), Arc::clone(&sink) as Arc<dyn EventSink>, Box::new(Shared(Arc::clone(&scripted))));
    orch.set_boundary_proof_for_test(Some(proof(true)));
    assert_eq!(orch.run_to_pause(&run).await.unwrap(), RunStatus::Paused);
    let statuses: Vec<String> = db.lock().list_run_stages(&run).unwrap().into_iter().map(|s| s.status).collect();
    assert_eq!(statuses[0], "awaiting_checkpoint", "its first gate");
    assert!(db.lock().first_build_journal(&run).unwrap().is_empty(), "no proof, no decisions of its own");
}

/// A failure with the sandbox's refusal in it may be the sandbox's, so it is
/// no failed check; any other exit is the command's own.
#[test]
fn a_command_that_met_the_boundary_has_no_exit_of_its_own() {
    for (out, exit, own, met) in [
        ("cat: settings.json: Operation not permitted", Some(1), None, true),
        ("3 failed", Some(1), Some(1), false),
        ("Operation not permitted, as expected\n3 passed", Some(0), Some(0), false),
        ("Command timed out after 5s and was killed.", None, None, false),
    ] {
        let done = Done::ran("npm test", out.into(), exit);
        assert_eq!((done.exit, done.refused.is_some(), ran_in_sandbox(&done.text)), (own, met, met), "{out}");
        assert_eq!(done.ok, exit == Some(0), "{out}");
    }
}

/// A command its sandbox never started has no exit and no output, and the
/// boundary refused it nothing: the evidence reads it as not run.
#[test]
fn a_command_the_sandbox_never_started_did_not_run() {
    use crate::orchestrator::{evidence::api_result, sandbox::not_started};
    let why = || Some(not_started("macOS says \u{201c}Error reading string\u{201d}"));
    let line = "[stderr] sandbox-exec: Error reading string";
    let never = Done::ended("npm test", line.into(), Some(65), |said| (said == line).then(why).flatten());
    assert_eq!(never, Done::failed(why().unwrap()));
    let entry = api_result(true, &never.text, never.exit, never.refused.is_some());
    assert!(entry["refused"] == true && entry.get("exitOk").is_none(), "{entry}");
    // One that ran keeps its own exit, and one that passed isn't asked.
    assert_eq!(Done::ended("npm test", "3 failed".into(), Some(1), |_| None), Done::ran("npm test", "3 failed".into(), Some(1)));
    assert_eq!(Done::ended("npm test", "3 passed".into(), Some(0), |_| why()), Done::ran("npm test", "3 passed".into(), Some(0)));
}

// ─── Inside the real sandbox (macOS) ──────────────────────────────────────

/// A first-build boundary around a fresh git project, in a stand-in home in
/// the user cache dir so nothing touches the real `~/.octopush`.
#[cfg(target_os = "macos")]
fn real_boundary() -> (tempfile::TempDir, Arc<Boundary>) {
    let caches = dirs::cache_dir().unwrap();
    std::fs::create_dir_all(&caches).unwrap();
    let home = tempfile::Builder::new().prefix("octopush-first-build-home-").tempdir_in(&caches).unwrap();
    let ws = home.path().join("Octopush").join("proj");
    std::fs::create_dir_all(&ws).unwrap();
    let ws = std::fs::canonicalize(&ws).unwrap();
    for args in [&["init", "-q"][..], &["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "baseline"]] {
        let status = std::process::Command::new("git").args(args).current_dir(&ws).status().unwrap();
        assert!(status.success(), "git {args:?}");
    }
    let barrier = crate::ship_barrier::Barrier::for_workspace(&ws).unwrap();
    let helper = crate::ship_barrier::helper().unwrap();
    let boundary = Boundary::new(&ws, home.path(), &home.path().join(".octopush"), barrier, &helper).unwrap();
    (home, Arc::new(boundary))
}

#[cfg(target_os = "macos")]
fn call(tools: &StageTools, ws: &Path, name: &str, input: Value) -> Done {
    let cancel = Arc::new(AtomicBool::new(false));
    let seen = Mutex::new(FileSeen::default());
    tools.execute(ws, name, &input, &cancel, &seen)
}

#[test]
#[cfg(target_os = "macos")]
fn stage_commands_run_only_under_the_proven_profile() {
    let (home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let proof = boundary.self_test();
    let cleanup = || {
        let _ = crate::orchestrator::sandbox::remove_workspace_build_caches(&ws.to_string_lossy());
    };
    if !proof.proven() {
        cleanup();
        panic!("the self-test must prove the boundary here: {:#?}", proof.probes);
    }
    let tools = StageTools::new(Arc::clone(&boundary), proof.clone()).unwrap();

    // A command runs, inside the project, under the proven profile.
    let made = call(&tools, &ws, "run_command", serde_json::json!({ "command": "echo built > made.txt && cat made.txt" }));
    // Reading Octopush's own data is refused by the sandbox, and said so.
    let keys = home.path().join(".octopush");
    std::fs::create_dir_all(&keys).unwrap();
    std::fs::write(keys.join("settings.json"), "{\"key\":\"secret\"}").unwrap();
    let read_keys = call(&tools, &ws, "run_command", serde_json::json!({ "command": format!("cat '{}'", keys.join("settings.json").display()) }));
    // Bound to another profile, nothing runs at all.
    let mut other = proof.clone();
    other.profile = Some("0000000000000000".into());
    let unbound = StageTools::new(Arc::clone(&boundary), other).unwrap();
    let never = call(&unbound, &ws, "run_command", serde_json::json!({ "command": "touch never.txt" }));
    // In-process tools stay inside too, and only the workspace tools exist.
    let read_out = call(&tools, &ws, "read_file", serde_json::json!({ "path": keys.join("settings.json").to_string_lossy() }));
    let write_out = call(&tools, &ws, "write_file", serde_json::json!({ "path": "../escape.txt", "content": "x" }));
    let web = call(&tools, &ws, "web_fetch", serde_json::json!({ "url": "https://example.com" }));
    let wrote = call(&tools, &ws, "write_file", serde_json::json!({ "path": "src/index.html", "content": "<p>hi</p>" }));
    cleanup();

    assert!(made.ok && made.exit == Some(0) && made.text.contains("built") && made.refused.is_none(), "{made:?}");
    assert!(ws.join("made.txt").is_file());
    assert!(!read_keys.ok && read_keys.exit.is_none() && read_keys.refused.is_some() && !read_keys.text.contains("secret"), "{read_keys:?}");
    assert!(read_keys.text.contains("first build's sandbox"), "{read_keys:?}");
    assert!(!never.ok && never.text.starts_with("Not run"), "{never:?}");
    assert!(!ws.join("never.txt").exists());
    assert!(!read_out.ok && read_out.refused.is_some() && !read_out.text.contains("secret"), "{read_out:?}");
    assert!(!write_out.ok && write_out.refused.is_some(), "{write_out:?}");
    assert!(!ws.parent().unwrap().join("escape.txt").exists());
    assert!(!web.ok && web.text.starts_with("Not available in a first build"), "{web:?}");
    assert!(wrote.ok && ws.join("src/index.html").is_file(), "{wrote:?}");
}

#[test]
#[cfg(target_os = "macos")]
fn a_stopped_self_test_proves_nothing() {
    let (home, boundary) = real_boundary();
    let stop = AtomicBool::new(true);
    let proof = boundary.self_test_until(&stop);
    let _ = crate::orchestrator::sandbox::remove_workspace_build_caches(&boundary.workspace().to_string_lossy());
    assert!(!proof.proven());
    assert!(proof.probes.iter().all(|r| matches!(r.outcome, Outcome::Unproven(_))), "{:#?}", proof.probes);
    let write = &proof.probes[0];
    assert!(matches!(&write.outcome, Outcome::Unproven(why) if why.contains("stopped")), "{write:?}");
    drop(home);
}

/// A scripted model for the API loop.
#[cfg(target_os = "macos")]
struct Model {
    turns: Mutex<std::collections::VecDeque<crate::providers::LlmResponse>>,
    offered: Mutex<Vec<Vec<String>>>,
}

#[cfg(target_os = "macos")]
#[async_trait::async_trait]
impl crate::providers::LlmProvider for Model {
    async fn complete(
        &self,
        _base: &str,
        _key: Option<&str>,
        request: &crate::providers::LlmRequest,
        _client: &reqwest::Client,
    ) -> AppResult<crate::providers::LlmResponse> {
        self.offered.lock().push(request.tools.iter().map(|t| t.name.clone()).collect());
        Ok(self.turns.lock().pop_front().expect("the model ran out of turns"))
    }
}

#[cfg(target_os = "macos")]
fn turn(tools: Vec<(&str, Value)>) -> crate::providers::LlmResponse {
    use crate::providers::{LlmResponse, LlmStopReason, LlmToolUse};
    let stop = if tools.is_empty() { LlmStopReason::EndTurn } else { LlmStopReason::ToolUse };
    LlmResponse {
        text: if tools.is_empty() { "done".into() } else { String::new() },
        tool_uses: tools
            .into_iter()
            .enumerate()
            .map(|(i, (name, input))| LlmToolUse { id: format!("t{i}"), name: name.into(), input, input_error: None })
            .collect(),
        stop_reason: stop,
        input_tokens: 1,
        output_tokens: 1,
        ..Default::default()
    }
}

#[tokio::test]
#[cfg(target_os = "macos")]
async fn the_api_loop_runs_every_call_on_the_bound_tools() {
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let proof = boundary.self_test();
    let ws_scope = ws.to_string_lossy().into_owned();
    if !proof.proven() {
        let _ = crate::orchestrator::sandbox::remove_workspace_build_caches(&ws_scope);
        panic!("the self-test must prove the boundary here: {:#?}", proof.probes);
    }
    let tools = Arc::new(StageTools::new(Arc::clone(&boundary), proof).unwrap());
    let gate = FirstBuildGate {
        ship: crate::orchestrator::read_only::ShipNothingGate { mcp_read_only: Default::default(), read_only: false },
        tools,
    };
    let model = Model {
        turns: Mutex::new(std::collections::VecDeque::from(vec![
            turn(vec![
                ("write_file", serde_json::json!({ "path": "../outside.txt", "content": "x" })),
                ("write_file", serde_json::json!({ "path": "index.html", "content": "<p>hi</p>" })),
                ("mcp__docs__search", serde_json::json!({ "q": "x" })),
                ("run_command", serde_json::json!({ "command": "git push origin main" })),
            ]),
            turn(vec![]),
        ])),
        offered: Mutex::new(Vec::new()),
    };
    let sink = Sink { events: Mutex::new(Vec::new()) };
    let emitter = crate::orchestrator::live::LiveEmitter::new(&sink, "r", "s");
    let offered = offered_tools(false, None);
    let out = crate::orchestrator::agentic::run_agentic_loop(
        &model,
        "http://x",
        None,
        &reqwest::Client::new(),
        "m",
        "sys",
        crate::orchestrator::agentic::user_messages("build it"),
        &ws,
        5,
        &Arc::new(AtomicBool::new(false)),
        &emitter,
        Some(offered.as_slice()),
        None,
        None,
        false,
        None,
        &[],
        Some(&gate as &dyn crate::orchestrator::agentic::ToolGate),
        None,
    )
    .await;
    let _ = crate::orchestrator::sandbox::remove_workspace_build_caches(&ws_scope);
    let out = out.unwrap();
    assert!(out.finished);
    // Offered: the workspace tools and the escape valve, nothing else.
    let mut first: Vec<String> = model.offered.lock()[0].clone();
    first.sort();
    let mut expected: Vec<String> = STAGE_TOOLS.iter().map(|t| t.to_string()).chain(std::iter::once("ask_director".to_string())).collect();
    expected.sort();
    assert_eq!(first, expected);
    let results: Vec<&str> = out.tool_calls.iter().map(|c| c.result.as_str()).collect();
    assert_eq!(results[0], write_refusal("../outside.txt"));
    assert!(results[1].starts_with("Wrote"), "{results:?}");
    assert!(results[2].starts_with("Not available in a first build"), "{results:?}");
    assert!(results[3].contains("ships nothing") || results[3].to_lowercase().contains("push"), "{results:?}");
    assert!(ws.join("index.html").is_file() && !ws.parent().unwrap().join("outside.txt").exists());
    let refusals = sink
        .events
        .lock()
        .iter()
        .filter(|(_, p)| p["entry"]["firstBuild"] == "refused")
        .map(|(_, p)| p["entry"]["text"].as_str().unwrap_or("").to_string())
        .collect::<Vec<_>>();
    assert_eq!(refusals, ["refused by the sandbox · write ../outside.txt"]);
}
