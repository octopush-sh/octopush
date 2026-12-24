//! Stages at work side by side (#1944), driven through the real CLI runner
//! with a shell script standing in for `claude` (and one for `codex`).

use super::*;
use crate::db::{Db, StageDraft};
use crate::orchestrator::cli_runner::with_login_shell_env;
use crate::orchestrator::events::EventSink;
use crate::orchestrator::types::{RoleEnvironment, RunStatus};
use crate::orchestrator::{CheckpointAction, Orchestrator};
use parking_lot::Mutex;
use std::path::Path;
use std::sync::Arc;

/// The stand-in: each stage is named by its instructions (`[as a]`), or by
/// the session it resumes, and does what `<name>.sh` says, in the worktree.
const CLAUDE: &str = r#"#!/bin/sh
here=$(dirname "$0")
name=$(printf '%s' "$*" | sed -n 's/.*\[as \([a-z]*\)\].*/\1/p;s/.*--resume sess-\([a-z]*\).*/\1/p' | head -n 1)
cat > "$here/$name.in"
printf '%s\n' "$*" > "$here/$name.args"
printf '%s %s\n' "$OCTOPUSH_PORT" "$OCTOPUSH_PORT_COUNT" > "$here/$name.ports"
log() { echo "$1 $name" >> "$here/log"; }
wait_for() {
  i=0
  until grep -qx "$1" "$here/log"; do
    i=$((i+1)); [ $i -gt 200 ] && { log "gave-up"; return; }
    sleep 0.05
  done
}
result() { printf '{"type":"result","subtype":"%s","is_error":%s,"result":"%s","session_id":"sess-%s","total_cost_usd":0.01,"usage":{"input_tokens":1,"output_tokens":1}}\n' "$1" "$2" "$3" "$name"; }
ok() { log end; result success false "${1:-did $name}"; }
broke() { log end; result error_during_execution true "it broke"; }
wall() {
  log end
  printf '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":4102444800,"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false}}\n'
  result success true "You have hit your 5-hour limit"
}
log start
. "$here/$name.sh"
"#;

struct Quiet;
impl EventSink for Quiet {
    fn emit(&self, _: &str, _: serde_json::Value) {}
}

struct Crew {
    bin: tempfile::TempDir,
    ws: tempfile::TempDir,
    _data: tempfile::TempDir,
    db: Arc<Mutex<Db>>,
    run: String,
    orch: Orchestrator,
}

/// A Claude Code stage of `role` that does `[as name]`.
fn stage(name: &str, role: &str, parents: &[i64]) -> StageDraft {
    StageDraft {
        role: role.into(),
        agent_model: "claude-sonnet-5-5".into(),
        substrate: "cli".into(),
        checkpoint: false,
        loop_target_position: None,
        loop_max_iterations: 0,
        loop_mode: None,
        max_iterations: 25,
        pos_x: None,
        pos_y: None,
        parents: parents.to_vec(),
        tools: None,
        custom_name: Some(name.to_uppercase()),
        instructions: Some(format!("[as {name}]")),
        effort: None,
        escalate_model: None,
        escalate_effort: None,
        mcp_servers: vec![],
        parallel_safe: false,
    }
}

fn marked(s: StageDraft) -> StageDraft {
    StageDraft { parallel_safe: true, ..s }
}

/// `root`, then `stages` (from position 1) in one worktree; every script
/// that isn't given just finishes.
fn crew(stages: Vec<StageDraft>, scripts: &[(&str, &str)]) -> Crew {
    use std::os::unix::fs::PermissionsExt;
    let (bin, ws, data) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    crate::git_ops::init_repo(ws.path()).unwrap();
    let commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "start"];
    assert!(std::process::Command::new("git").args(commit).current_dir(ws.path()).status().unwrap().success());
    let put = |name: &str, text: &str| std::fs::write(bin.path().join(name), text).unwrap();
    put("claude", CLAUDE);
    put("codex", "#!/bin/sh\nhere=$(dirname \"$0\")\ncat > /dev/null\n. \"$here/codex.sh\"\n");
    for cli in ["claude", "codex"] {
        std::fs::set_permissions(bin.path().join(cli), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let all: Vec<StageDraft> = std::iter::once(stage("root", "implement", &[])).chain(stages).collect();
    for s in &all {
        let name = s.custom_name.as_deref().unwrap().to_lowercase();
        put(&format!("{name}.sh"), scripts.iter().find(|(n, _)| *n == name).map_or("ok", |(_, t)| t));
    }
    put("codex.sh", scripts.iter().find(|(n, _)| *n == "codex").map_or("", |(_, t)| t));
    let db = Db::open(&data.path().join("o.db")).unwrap();
    db.conn_ref()
        .execute_batch(&format!(
            "INSERT INTO projects (id,name,path,created_at,last_opened) VALUES ('p1','P','/tmp/p','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
             INSERT INTO workspaces (id,project_id,name,branch,worktree_path,created_at,last_active)
             VALUES ('w1','p1','W','main','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
            ws.path().display()
        ))
        .unwrap();
    let pipeline = db.save_pipeline(None, "Side by side", "d", &all).unwrap();
    let run = db.create_run("w1", &pipeline, "t", None, None, &[]).unwrap();
    let db = Arc::new(Mutex::new(db));
    let orch = Orchestrator::new(Arc::clone(&db), Arc::new(Quiet)).with_transcripts_root(data.path().join("projects"));
    Crew { bin, ws, _data: data, db, run, orch }
}

impl Crew {
    /// Runs `f` with the stand-ins first on the stages' PATH.
    fn on<R>(&self, f: impl std::future::Future<Output = R>) -> R {
        let path = format!("{}:/usr/bin:/bin", self.bin.path().display());
        with_login_shell_env(&[("PATH", &path)], || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
        })
    }
    fn drive(&self) -> RunStatus {
        self.on(self.orch.run_to_pause(&self.run)).unwrap()
    }
    fn decide(&self, position: usize, action: CheckpointAction) -> crate::error::AppResult<RunStatus> {
        let id = self.stages()[position].id.clone();
        self.on(self.orch.resolve_checkpoint_scoped(&self.run, Some(&id), action))
    }
    fn stages(&self) -> Vec<RunStageRow> {
        self.db.lock().list_run_stages(&self.run).unwrap()
    }
    fn statuses(&self) -> Vec<String> {
        self.stages().into_iter().map(|s| s.status).collect()
    }
    fn read(&self, file: &str) -> String {
        std::fs::read_to_string(self.bin.path().join(file)).unwrap_or_default()
    }
    /// What the stand-ins did, in order, without `root`.
    fn log(&self) -> Vec<String> {
        self.read("log").lines().filter(|l| !l.ends_with(" root")).map(str::to_string).collect()
    }
    fn times(&self, line: &str) -> usize {
        self.log().iter().filter(|l| *l == line).count()
    }
    fn journal(&self, position: usize) -> String {
        let id = self.stages()[position].id.clone();
        self.db.lock().list_stage_log(&id).unwrap().join("\n")
    }
    fn has(&self, file: &str) -> bool {
        self.ws.path().join(file).exists()
    }
}

/// Each waits for the other to have started: only stages that overlap finish.
const MEET: [(&str, &str); 2] = [("a", "wait_for 'start b'; ok"), ("b", "wait_for 'start a'; ok")];

#[test]
fn two_marked_siblings_overlap_and_each_knows_it() {
    let c = crew(vec![marked(stage("a", "implement", &[0])), marked(stage("b", "implement", &[0]))], &MEET);
    c.db.lock().set_run_budget(&c.run, Some(1.01)).unwrap();
    assert_eq!(c.drive(), RunStatus::Completed);
    assert_eq!(c.times("gave-up a") + c.times("gave-up b"), 0, "{:?}", c.log());
    let rows = c.stages();
    let co = |i: usize| rows[i].co_writers.iter().map(|w| (w.name.as_str(), w.beside)).collect::<Vec<_>>();
    assert_eq!((co(0), co(1), co(2)), (vec![], vec![("B", true)], vec![("A", true)]));
    // Its own session, spend and journal each.
    assert_eq!((rows[1].session_id.as_deref(), rows[2].session_id.as_deref()), (Some("sess-a"), Some("sess-b")));
    assert_eq!((rows[1].cost_usd, rows[2].cost_usd), (0.01, 0.01));
    assert!((c.db.lock().get_run(&c.run).unwrap().unwrap().cost_usd - 0.03).abs() < 1e-9);
    assert!(c.journal(1).contains("side by side with B (stage 3)") && c.journal(2).contains("side by side with A (stage 2)"));
    // The agent is told, the budget left is split, and so are the ports.
    assert!(c.read("a.in").contains("you share this worktree right now with B (stage 3)"));
    assert!(c.read("a.args").contains("--max-budget-usd 0.50") && c.read("b.args").contains("--max-budget-usd 0.50"));
    let ports = |f: &str| c.read(f).split_whitespace().map(|n| n.parse::<u16>().unwrap()).collect::<Vec<_>>();
    let (a, b, whole) = (ports("a.ports"), ports("b.ports"), ports("root.ports"));
    assert_eq!((a, b), (vec![whole[0], 5], vec![whole[0] + 5, 5]));
}

#[test]
fn two_unmarked_siblings_run_in_series_as_before() {
    let slow = "sleep 0.2; ok";
    let c = crew(vec![stage("a", "implement", &[0]), stage("b", "implement", &[0])], &[("a", slow), ("b", slow)]);
    assert_eq!(c.drive(), RunStatus::Completed);
    assert_eq!(c.log(), ["start a", "end a", "start b", "end b"]);
    assert!(c.stages().iter().all(|s| s.co_writers.is_empty()));
    assert!(!c.journal(1).contains("side by side") && !c.read("a.in").contains("share this worktree"));
    assert_eq!(c.read("a.ports"), c.read("root.ports"), "the workspace's whole block");
}

#[test]
fn a_marked_stage_runs_beside_the_one_ordinary_writer() {
    let stages = vec![stage("a", "implement", &[0]), stage("c", "implement", &[0]), marked(stage("b", "implement", &[0]))];
    let c = crew(stages, &MEET);
    assert_eq!(c.drive(), RunStatus::Completed);
    let log = c.log();
    assert_eq!(c.times("gave-up a") + c.times("gave-up b"), 0, "{log:?}");
    assert_eq!(log[4..], ["start c", "end c"], "the second ordinary writer waits for its turn");
}

#[test]
fn an_action_stage_never_overlaps_a_writer() {
    let slow = "sleep 0.2; ok";
    // The role ships only since the run was made: the run's copy keeps the
    // mark, and the drive doesn't follow it.
    let c = {
        let c = crew(
            vec![marked(stage("a", "implement", &[0])), marked(stage("ship", "implement", &[0])), stage("b", "implement", &[0])],
            &[("a", slow), ("ship", slow), ("b", slow)],
        );
        let mut role = c.db.lock().get_role("implement").unwrap().unwrap();
        (role.key, role.is_builtin, role.environment) = ("deploy".into(), false, RoleEnvironment::Action);
        c.db.lock().upsert_role(&role).unwrap();
        c.db.lock().conn_ref().execute("UPDATE run_stages SET role = 'deploy' WHERE position = 2", []).unwrap();
        c
    };
    assert!(c.stages()[2].parallel_safe);
    assert_eq!(c.drive(), RunStatus::Completed, "{}", c.journal(2));
    let log = c.log();
    let at = |l: &str| log.iter().position(|x| x == l).unwrap();
    assert_eq!(at("end ship"), at("start ship") + 1, "nothing else ran meanwhile: {log:?}");
    assert!(at("start b") < at("end a"), "the marked stage and the ordinary one did: {log:?}");
    assert!(c.stages()[2].co_writers.is_empty());
}

#[test]
fn a_loop_back_of_one_leaves_its_marked_sibling_done() {
    let review = "if [ -f \"$here/seen\" ]; then ok 'VERDICT: PASS'; else touch \"$here/seen\"; ok 'VERDICT: CHANGES_REQUESTED'; fi";
    let run = |mark: bool| {
        let mut r = stage("review", "code_review", &[1, 2]);
        (r.loop_target_position, r.loop_max_iterations, r.loop_mode) = (Some(1), 2, Some("auto".into()));
        let b = stage("b", "implement", &[0]);
        let c = crew(vec![stage("a", "implement", &[0]), if mark { marked(b) } else { b }, r], &[("review", review)]);
        assert_eq!(c.drive(), RunStatus::Completed, "{}", c.journal(3));
        (c.times("start a"), c.times("start b"), c.times("start review"))
    };
    assert_eq!(run(true), (2, 1, 2));
    assert_eq!(run(false), (2, 2, 2), "without a mark both run again, as before");
}

#[test]
fn stop_ends_both() {
    let hang = "exec sleep 60";
    let c = crew(vec![marked(stage("a", "implement", &[0])), marked(stage("b", "implement", &[0]))], &[("a", hang), ("b", hang)]);
    let started = std::time::Instant::now();
    let status = c.on(async {
        let stop = async {
            while c.log().len() < 2 && started.elapsed().as_secs() < 20 {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            // A decision on one of them waits for the batch; Abort doesn't.
            let act = |a| c.orch.check_stages_at_work(&c.run, None, &a);
            assert!(act(CheckpointAction::Approve).unwrap_err().to_string().contains("still at work"));
            act(CheckpointAction::Abort).unwrap();
            c.orch.stop_current_stage(&c.run).unwrap();
        };
        tokio::join!(c.orch.run_to_pause(&c.run), stop).0.unwrap()
    });
    assert_eq!(status, RunStatus::Paused);
    assert!(started.elapsed().as_secs() < 40);
    assert_eq!(c.statuses(), ["done", "failed", "failed"]);
    assert!(c.stages()[1..].iter().all(|s| s.error.as_deref().unwrap().contains("stopped by the director")));
}

#[test]
fn one_on_the_plan_limit_parks_alone_and_resumes_its_own_session() {
    let a = "if [ -f \"$here/hit\" ]; then ok; else touch \"$here/hit\"; wait_for 'start b'; wall; fi";
    let c = crew(vec![marked(stage("a", "implement", &[0])), marked(stage("b", "implement", &[0]))], &[("a", a), MEET[1]]);
    assert_eq!(c.drive(), RunStatus::Paused);
    assert_eq!(c.statuses(), ["done", "failed", "done"], "{}", c.journal(1));
    assert!(crate::orchestrator::cli_runner::is_plan_limit(c.stages()[1].error.as_deref().unwrap()));
    assert!(c.db.lock().get_run(&c.run).unwrap().unwrap().plan_wait.is_some());
    assert_eq!(c.decide(1, CheckpointAction::Resume { max_turns_override: None }).unwrap(), RunStatus::Completed);
    assert!(c.read("a.args").contains("--resume sess-a"));
    assert_eq!((c.times("start a"), c.times("start b")), (2, 1));
}

#[test]
fn a_discard_after_a_parallel_batch_is_refused_and_keeps_the_siblings_files() {
    let a = "echo x >> \"$(ls a.txt 2>/dev/null || echo a.txt)\"; [ -f second ] || { [ -f \"$here/again\" ] && touch second; }; touch \"$here/again\"; broke";
    let c = crew(
        vec![marked(stage("a", "implement", &[0])), marked(stage("b", "implement", &[0]))],
        &[("a", &format!("[ -f \"$here/again\" ] || wait_for 'end b'; {a}")), ("b", "echo b > b.txt; ok")],
    );
    assert_eq!(c.drive(), RunStatus::Paused);
    assert_eq!(c.statuses(), ["done", "failed", "done"]);
    let early = c.orch.check_stages_at_work(&c.run, Some(&c.stages()[1].id), &CheckpointAction::Discard).unwrap_err().to_string();
    let late = c.decide(1, CheckpointAction::Discard).unwrap_err().to_string();
    assert!(early == late && late.contains("B (stage 3) worked in the same worktree"), "{late}");
    assert!(c.has("a.txt") && c.has("b.txt"));
    // Run again on its own, it is the only one since its new baseline.
    let again = CheckpointAction::Reject { feedback: None, model_override: None, max_turns_override: None };
    assert_eq!(c.decide(1, again).unwrap(), RunStatus::Paused);
    assert!(c.has("second") && c.stages()[1].co_writers.is_empty());
    let id = c.stages()[1].id.clone();
    assert_eq!(c.db.lock().list_stage_iterations(&id).unwrap()[0].co_writers.len(), 1, "the archive keeps it");
    c.decide(1, CheckpointAction::Discard).unwrap();
    assert!(!c.has("second") && c.has("b.txt") && c.has("a.txt"));
    // With no baseline of its own, an earlier attempt's isn't left to use.
    std::fs::rename(c.ws.path().join(".git"), c.ws.path().join("git-aside")).unwrap();
    let again = CheckpointAction::Reject { feedback: None, model_override: None, max_turns_override: None };
    c.decide(1, again).unwrap();
    let mut row = c.stages()[1].clone();
    assert_eq!((row.status.as_str(), row.baseline_commit.as_deref(), discard_refusal(&row)), ("failed", None, None));
    // Nor by a stage that stopped before it started.
    row.started_at = None;
    assert!(discard_refusal(&row).unwrap().contains("stopped before it started"));
}

/// Unmarked crews could lose work this way before: a read-only stage that
/// halts beside the one writer, and a halted stage a sibling ran after.
#[test]
fn a_discard_never_takes_an_unmarked_siblings_files_either() {
    let review = StageDraft { agent_model: "gpt-5.5".into(), ..stage("review", "code_review", &[0]) };
    let c = crew(vec![review, stage("b", "implement", &[0])], &[("codex", "name=x; exit 1"), ("b", "sleep 0.3; echo b > b.txt; ok")]);
    assert_eq!(c.drive(), RunStatus::Paused);
    assert_eq!(c.statuses(), ["done", "failed", "done"], "{}", c.journal(1));
    assert!(c.stages()[1].baseline_commit.is_some());
    assert!(c.decide(1, CheckpointAction::Discard).is_err());
    assert!(c.has("b.txt"));

    let c = crew(vec![stage("a", "implement", &[0]), stage("b", "implement", &[0])], &[("a", "echo a > a.txt; broke"), ("b", "echo b > b.txt; ok")]);
    assert_eq!(c.drive(), RunStatus::Paused);
    // Its own work goes, and the crew goes on with the sibling.
    c.decide(1, CheckpointAction::Discard).unwrap();
    assert_eq!((c.statuses()[2].as_str(), c.has("a.txt"), c.has("b.txt")), ("done", false, true));
    assert!(c.decide(1, CheckpointAction::Discard).unwrap_err().to_string().contains("B (stage 3)"));
    assert!(c.has("b.txt"));
}

#[test]
fn a_commit_beside_a_sibling_is_blamed_on_neither() {
    let commit = "wait_for 'start b'; echo a > a.txt; git add a.txt; git -c user.name=t -c user.email=t@example.com commit -qm x; ok";
    let c = crew(vec![marked(stage("a", "implement", &[0])), marked(stage("b", "implement", &[0]))], &[("a", commit), ("b", "wait_for 'end a'; sleep 0.2; ok")]);
    assert_eq!(c.drive(), RunStatus::Completed);
    for (i, other) in [(1, "B (stage 3)"), (2, "A (stage 2)")] {
        let j = c.journal(i);
        assert!(j.contains(&format!("git commit(s) appeared while this stage ran side by side with {other}")), "{j}");
        assert!(!j.contains("this stage created git commit(s)"));
    }
}

/// Without a mark a batch is what it always was: every read-only stage and
/// the first other one.
#[test]
fn an_unmarked_batch_is_every_read_only_stage_and_one_other() {
    let kinds = [(Lane::ReadOnly, false), (Lane::Writer, false), (Lane::Writer, true), (Lane::Ships, false), (Lane::Ships, true)];
    for n in 0..kinds.len().pow(4) {
        let ready: Vec<(Lane, bool)> = (0..4).map(|i| kinds[n / kinds.len().pow(i) % kinds.len()]).collect();
        let first = ready.iter().position(|(l, _)| *l != Lane::ReadOnly);
        let before: Vec<usize> = (0..4).filter(|i| ready[*i].0 == Lane::ReadOnly || Some(*i) == first).collect();
        assert_eq!(batch(&ready), before, "{ready:?}");
    }
}

#[test]
fn a_marked_batch_never_ships_beside_a_writer_nor_runs_two_codex_writers() {
    use Lane::*;
    let claude = |l: &[Lane]| batch(&l.iter().map(|l| (*l, false)).collect::<Vec<_>>());
    assert_eq!(claude(&[Marked, Writer, Marked, Writer, ReadOnly]), [0, 1, 2, 4]);
    assert_eq!(claude(&[Marked, Ships, ReadOnly]), [0, 2]);
    assert_eq!(claude(&[Ships, Marked, Writer, ReadOnly]), [0, 3]);
    assert_eq!(batch(&[(Marked, true), (Marked, true), (Writer, true), (Writer, false), (Marked, false)]), [0, 3, 4]);
}

#[test]
fn a_port_block_is_split_without_overlap() {
    let block = crate::workspace_ports::PortBlock::new(40020);
    let part = |at, of| (block.share(at, of).base, block.share(at, of).count);
    assert_eq!(part(0, 1), (40020, 10));
    assert_eq!([part(0, 3), part(1, 3), part(2, 3)], [(40020, 3), (40023, 3), (40026, 3)]);
    assert_eq!(part(11, 12), (40021, 1), "more stages than ports: never outside the block");
}

/// Every path that copies a stage keeps the mark, and none keeps one on a
/// role that ships.
#[test]
fn the_mark_survives_every_copy_of_a_stage() {
    let c = crew(vec![marked(stage("a", "implement", &[0])), stage("b", "implement", &[0])], &[]);
    let db = c.db.lock();
    let saved = |id: &str| db.get_pipeline_stages(id).unwrap().iter().map(|s| s.parallel_safe).collect::<Vec<_>>();
    let pid = db.list_pipelines().unwrap().into_iter().find(|p| p.name == "Side by side").unwrap().id;
    let want = vec![false, true, false];
    assert_eq!(saved(&pid), want);
    // The run has its own copy: editing the crew later doesn't reach it.
    let drafts = db.pipeline_stage_drafts(&pid).unwrap();
    let off: Vec<StageDraft> = drafts.iter().cloned().map(|s| StageDraft { parallel_safe: false, ..s }).collect();
    db.save_pipeline(Some(pid.clone()), "Side by side", "d", &off).unwrap();
    assert_eq!(saved(&pid), vec![false; 3]);
    assert_eq!(db.list_run_stages(&c.run).unwrap().iter().map(|s| s.parallel_safe).collect::<Vec<_>>(), want);
    // Saved again, exported and imported, and synced to another Mac.
    db.save_pipeline(Some(pid.clone()), "Side by side", "d", &drafts).unwrap();
    assert_eq!(saved(&pid), want);
    let file = crate::crew::parse(&crate::crew::to_json(&crate::crew::export(&db, &pid).unwrap()).unwrap()).unwrap();
    assert_eq!(crate::crew::preview(&db, &file, &[]).unwrap().stages.iter().map(|s| s.parallel_safe).collect::<Vec<_>>(), want);
    assert_eq!(saved(&crate::crew::import(&db, &file, &[]).unwrap()), want);
    let mut item = db.list_custom_pipelines_for_sync().unwrap().into_iter().find(|p| p.id == pid).unwrap();
    item = serde_json::from_value(serde_json::to_value(&item).unwrap()).unwrap();
    (item.id, item.updated_at) = ("other-mac".into(), "2099-01-01T00:00:00Z".into());
    assert!(db.upsert_pipeline_from_sync(&item).unwrap());
    assert_eq!(saved("other-mac"), want);

    // An Action role refuses it, and a role that becomes one drops it: the
    // crew still loads, saves, exports and syncs.
    let ship = [stage("a", "implement", &[]), marked(stage("b", "pull_request", &[0]))];
    let why = db.save_pipeline(None, "Ship", "d", &ship).unwrap_err().to_string();
    assert!(why.contains("stage 2 can't run side by side with other writers: its role commits or ships"), "{why}");
    item.stages[1].role = "pull_request".into();
    item.updated_at = "2099-01-02T00:00:00Z".into();
    assert!(db.upsert_pipeline_from_sync(&item).unwrap(), "never skipped for good");
    assert_eq!(saved("other-mac"), vec![false; 3]);
    let mut role = db.get_role("implement").unwrap().unwrap();
    (role.key, role.is_builtin) = ("build".into(), false);
    db.upsert_role(&role).unwrap();
    let id = db.save_pipeline(None, "Later", "d", &[marked(stage("a", "build", &[]))]).unwrap();
    role.environment = RoleEnvironment::Action;
    db.upsert_role(&role).unwrap();
    assert_eq!(saved(&id), [false]);
    db.save_pipeline(Some(id.clone()), "Later", "d", &db.pipeline_stage_drafts(&id).unwrap()).unwrap();
}

/// A database from before the mark reads it as off, and a stage without it
/// is written to a crew file or the sync service exactly as before.
#[test]
fn an_older_database_reads_the_mark_as_off() {
    let dir = tempfile::tempdir().unwrap();
    let open = |p: &Path| Db::open(p).unwrap();
    let file = dir.path().join("o.db");
    let old = open(&file);
    let id = old.save_pipeline(None, "Old", "d", &[stage("a", "implement", &[])]).unwrap();
    for (table, column) in [("pipeline_stages", "parallel_safe"), ("run_stages", "parallel_safe"), ("run_stages", "co_writers"), ("stage_iterations", "co_writers")] {
        old.conn_ref().execute(&format!("ALTER TABLE {table} DROP COLUMN {column}"), []).unwrap();
    }
    drop(old);
    let db = open(&file);
    assert!(!db.get_pipeline_stages(&id).unwrap()[0].parallel_safe);
    let json = serde_json::to_value(&db.pipeline_stage_drafts(&id).unwrap()[0]).unwrap();
    assert!(json.get("parallelSafe").is_none());
    assert!(!serde_json::from_value::<StageDraft>(json).unwrap().parallel_safe);
}
