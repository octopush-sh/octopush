//! Stop at every moment of a stage that can start again by itself (#1955),
//! driven through the real CLI and API runners: shell scripts stand in for
//! `claude` and `codex`, a local server for the model. Stop is pressed on an
//! event the drive emits at that moment, never after a wait.

use super::*;
use crate::db::{Db, StageDraft};
use crate::orchestrator::cli_runner::with_login_shell_env;
use crate::orchestrator::events::EventSink;
use crate::orchestrator::CheckpointAction;
use parking_lot::Mutex;
use serde_json::json;
use std::io::{Read, Write};
use std::sync::OnceLock;

const BASE: &str = "claude-haiku-4-5";
const STRONG: &str = "claude-sonnet-5-5";
const STOPPED: &str = "stopped by the director — review the work journal, then accept, re-run, or abort";

/// Stands in for `claude`: its `n`th start is logged with its model, its
/// arguments and what it read, then does what `n.sh` says. `work` answers
/// once and goes on until stopped.
const CLAUDE: &str = r#"#!/bin/sh
here=$(dirname "$0")
[ "$1" = --version ] && exit 1
n=$(( $(cat "$here/starts" 2>/dev/null | wc -l) + 1 ))
model=$(printf '%s\n' "$@" | sed -n '/^--model$/{n;p;}')
echo "$model" >> "$here/starts"
printf '%s\n' "$@" > "$here/$n.args"
cat > "$here/$n.in"
result() { printf '{"type":"result","subtype":"%s","is_error":%s,"result":"%s","session_id":"sess-%s","total_cost_usd":0.01,"usage":{"input_tokens":1,"output_tokens":1}}\n' "$1" "$2" "$3" "$n"; }
ok() { result success false "${1:-did it}"; }
broke() { result error_during_execution true "it broke"; }
wall() {
  printf '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":%s,"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false}}\n' "$(($(date +%s) + 3600))"
  result success true "You have hit your 5-hour limit"
}
work() {
  printf '{"type":"assistant","message":{"id":"m%s","role":"assistant","model":"%s","content":[{"type":"text","text":"working %s"}],"usage":{"input_tokens":1000,"output_tokens":100}}}\n' "$n" "$model" "$n"
  exec sleep 60
}
. "$here/$n.sh"
"#;

/// Whether an event, its name and payload in one line, is the moment.
type Moment = Box<dyn Fn(&str) -> bool + Send>;

fn holds(text: &str) -> Moment {
    let text = text.to_string();
    Box::new(move |event| event.contains(&text))
}

/// Presses Stop on the first event that is the moment to.
#[derive(Default)]
struct Finger {
    on: Mutex<Option<Moment>>,
    press: OnceLock<Box<dyn Fn() + Send + Sync>>,
    checkpoints: Mutex<Vec<String>>,
}

impl EventSink for Finger {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        if event == "run://checkpoint" {
            self.checkpoints.lock().push(payload["reason"].as_str().unwrap().to_string());
        }
        let hit = self.on.lock().as_ref().is_some_and(|on| on(&format!("{event} {payload}")));
        if hit {
            self.on.lock().take();
            self.press.get().unwrap()();
        }
    }
}

pub(crate) struct Crew {
    bin: tempfile::TempDir,
    pub(crate) ws: tempfile::TempDir,
    _data: tempfile::TempDir,
    db: Arc<Mutex<Db>>,
    pub(crate) run: String,
    pub(crate) orch: Arc<Orchestrator>,
    finger: Arc<Finger>,
}

pub(crate) fn stage(role: &str, model: &str, substrate: &str, parents: &[i64]) -> StageDraft {
    serde_json::from_value(json!({
        "role": role, "agentModel": model, "substrate": substrate, "checkpoint": false,
        "loopTargetPosition": null, "loopMaxIterations": 0, "loopMode": null, "parents": parents,
    }))
    .unwrap()
}

/// An implement stage on Claude Code that escalates to the strong model.
fn escalating() -> StageDraft {
    StageDraft { escalate_model: Some(STRONG.into()), ..stage("implement", BASE, "cli", &[]) }
}

/// A crew of `stages`; the nth start of `claude` does `scripts[n - 1]`. In a
/// `detached` one Stop reaches the drive only through the run's row, as the
/// app writes it, with no worker to poll it: the drive has to read it.
pub(crate) fn crew(stages: &[StageDraft], scripts: &[&str], detached: bool) -> Crew {
    use std::os::unix::fs::PermissionsExt;
    let (bin, ws, data) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    crate::git_ops::init_repo(ws.path()).unwrap();
    std::fs::write(bin.path().join("claude"), CLAUDE).unwrap();
    std::fs::write(bin.path().join("codex"), "#!/bin/sh\ncat > /dev/null\necho codex >> \"$(dirname \"$0\")/codexes\"\nexit 1\n").unwrap();
    for cli in ["claude", "codex"] {
        std::fs::set_permissions(bin.path().join(cli), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for (i, script) in scripts.iter().enumerate() {
        std::fs::write(bin.path().join(format!("{}.sh", i + 1)), script).unwrap();
    }
    let db = Db::open(&data.path().join("o.db")).unwrap();
    db.conn_ref()
        .execute_batch(&format!(
            "INSERT INTO projects (id,name,path,created_at,last_opened) VALUES ('p1','P','/tmp/p','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
             INSERT INTO workspaces (id,project_id,name,branch,worktree_path,created_at,last_active)
             VALUES ('w1','p1','W','main','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
            ws.path().display()
        ))
        .unwrap();
    let pipeline = db.save_pipeline(None, "Stoppable", "d", stages).unwrap();
    let run = db.create_run("w1", &pipeline, "t", None, None, &[]).unwrap();
    let db = Arc::new(Mutex::new(db));
    let finger = Arc::new(Finger::default());
    let orch = Orchestrator::new(Arc::clone(&db), Arc::clone(&finger) as Arc<dyn EventSink>)
        .with_transcripts_root(data.path().join("projects"))
        .with_mcp(Arc::new(crate::mcp::McpRegistry::new()));
    let orch = Arc::new(if detached { orch.into_headless() } else { orch });
    let (weak, rows, id) = (Arc::downgrade(&orch), Arc::clone(&db), run.clone());
    let press: Box<dyn Fn() + Send + Sync> = Box::new(move || match detached {
        true => rows.lock().set_stop_requested(&id, true).unwrap(),
        false => weak.upgrade().unwrap().stop_current_stage(&id).unwrap(),
    });
    assert!(finger.press.set(press).is_ok());
    Crew { bin, ws, _data: data, db, run, orch, finger }
}

impl Crew {
    /// Runs `f` with the stand-ins first on the stages' PATH.
    pub(crate) fn on<R>(&self, f: impl std::future::Future<Output = R>) -> R {
        let path = format!("{}:/usr/bin:/bin", self.bin.path().display());
        with_login_shell_env(&[("PATH", &path)], || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
        })
    }
    /// Drives the run, pressing Stop at the first event that holds `event`.
    fn drive_stopped_on(&self, event: &str) -> RunStatus {
        self.drive_stopped_when(holds(event), event)
    }
    fn drive_stopped_when(&self, moment: Moment, event: &str) -> RunStatus {
        *self.finger.on.lock() = Some(moment);
        let status = self.on(self.orch.run_to_pause(&self.run)).unwrap();
        assert!(self.finger.on.lock().is_none(), "the run never came to {event}: {:?}", self.left(0));
        assert_eq!(self.db.lock().get_run(&self.run).unwrap().unwrap().status, if status == RunStatus::Paused { "paused" } else { "completed" });
        status
    }
    /// The person's decision on a stage; its drive begins as a new one would.
    fn decide(&self, position: usize, action: CheckpointAction) -> RunStatus {
        self.db.lock().set_stop_requested(&self.run, false).unwrap(); // what a new lease does
        let id = self.stage(position).id;
        self.on(self.orch.resolve_checkpoint_scoped(&self.run, Some(&id), action)).unwrap()
    }
    fn resume(&self, position: usize) -> RunStatus {
        self.decide(position, CheckpointAction::Resume { max_turns_override: None })
    }
    pub(crate) fn stage(&self, position: usize) -> RunStageRow {
        self.db.lock().list_run_stages(&self.run).unwrap().remove(position)
    }
    /// The state and the error a stage was left in.
    fn left(&self, position: usize) -> (String, Option<String>) {
        let s = self.stage(position);
        (s.status, s.error)
    }
    /// The model of each `claude` that started, in order.
    fn starts(&self) -> Vec<String> {
        let log = std::fs::read_to_string(self.bin.path().join("starts")).unwrap_or_default();
        log.lines().map(str::to_string).collect()
    }
    pub(crate) fn journal(&self, position: usize) -> String {
        let id = self.stage(position).id;
        self.db.lock().list_stage_log(&id).unwrap().join("\n")
    }
    fn run_cost(&self) -> f64 {
        self.db.lock().get_run(&self.run).unwrap().unwrap().cost_usd
    }
    /// What the `n`th start of `claude` read, and its arguments, one a line.
    fn told(&self, n: usize) -> (String, String) {
        let read = |what: &str| std::fs::read_to_string(self.bin.path().join(format!("{n}.{what}"))).unwrap();
        (read("in"), read("args"))
    }
    /// The app quits on the first event that is the moment, while `drive`
    /// goes on: the drive ends there, its processes with it, and the next
    /// launch repairs the run.
    fn quit_when(&self, moment: Moment, drive: impl std::future::Future<Output = AppResult<RunStatus>>) {
        let came = Arc::new(AtomicBool::new(false));
        let seen = Arc::clone(&came);
        *self.finger.on.lock() = Some(Box::new(move |event: &str| {
            if moment(event) {
                seen.store(true, Ordering::Relaxed);
            }
            false
        }));
        let quit = self.on(async {
            let moment = async {
                while !came.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            tokio::select! {
                _ = drive => false,
                _ = moment => true,
            }
        });
        self.finger.on.lock().take();
        assert!(quit, "the drive ended first: {:?}", self.left(0));
        assert_eq!(self.db.lock().recover_interrupted_runs().unwrap(), 1);
    }
}

fn failed(error: &str) -> (String, Option<String>) {
    ("failed".into(), Some(error.into()))
}

#[test]
fn stop_during_the_first_attempt_ends_a_stage_with_a_policy_as_one_without() {
    for policy in [false, true] {
        let implement = if policy { escalating() } else { stage("implement", BASE, "cli", &[]) };
        let c = crew(&[implement], &["work", "broke", "ok"], false);
        assert_eq!(c.drive_stopped_on("working 1"), RunStatus::Paused);
        assert_eq!((c.starts(), c.left(0)), (vec![BASE.to_string()], failed(STOPPED)), "policy: {policy}");
        assert_eq!(*c.finger.checkpoints.lock(), ["decision"]);
        let stopped = c.stage(0);
        assert!(!stopped.escalated && stopped.output_tokens == 100 && stopped.cost_usd > 0.0, "the spend is kept");
        // Resumed, the drive has a fresh stop: a real failure escalates.
        let status = c.resume(0);
        if policy {
            assert_eq!((status, c.starts()), (RunStatus::Completed, vec![BASE.into(), BASE.into(), STRONG.into()]));
        } else {
            assert_eq!((status, c.starts().len(), c.stage(0).status.as_str()), (RunStatus::Paused, 2, "failed"));
        }
        assert!(c.run_cost() > stopped.cost_usd, "with what the stopped attempt spent");
    }
}

/// `claude` answers, for $2.10, with a subagent of its running in the background.
const ANSWERS_AND_WAITS: &str = r#"
event() { printf '%s\n' "$1"; }
event '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","role":"assistant","model":"claude-haiku-4-5","content":[{"type":"tool_use","id":"a","name":"Agent","input":{"run_in_background":true}}],"usage":{"input_tokens":1000,"output_tokens":100}}}'
event '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"Running."}]}}'
event '{"type":"result","subtype":"success","is_error":false,"result":"Two bugs found.","session_id":"sess-1","total_cost_usd":2.1,"usage":{"input_tokens":1,"output_tokens":7}}'
"#;

/// Its subagent reported, and the turn that reads it has streamed $5 so far.
const A_LATER_TURN: &str = r#"
event '{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m2","role":"assistant","model":"claude-haiku-4-5","content":[{"type":"text","text":"reading the report"}],"usage":{"input_tokens":0,"output_tokens":1000000}}}'
"#;
/// What both turns streamed, at the catalog's price.
const STREAMED: f64 = 0.0015 + 5.0;
/// Claude Code's own limit stopped the work.
const CEILING: &str = "echo 'Background tasks still running 10m after the last turn (subagent \"tests\"); stopping them.' >&2";

#[test]
fn stop_in_a_later_turn_records_what_it_streamed_when_that_is_more() {
    let first = ANSWERS_AND_WAITS.replace("found.", "found.\\nVERDICT: PASS");
    let c = crew(&[stage("code_review", BASE, "cli", &[])], &[&format!("{first}{A_LATER_TURN}\nexec sleep 60")], false);
    assert_eq!(c.drive_stopped_on("reading the report"), RunStatus::Paused);
    let s = c.stage(0);
    assert!((s.cost_usd - STREAMED).abs() < 1e-9 && (c.run_cost() - STREAMED).abs() < 1e-9, "$2.10 reported, ${} recorded", s.cost_usd);
    assert_eq!((s.input_tokens, s.output_tokens, s.session_id.as_deref()), (1000, 1_000_100, Some("sess-1")));
    assert!(s.artifact.is_some_and(|a| a.contains("Two bugs found.")));
    assert_eq!(attested(&c, 0), None, "its PASS came before the report");
}

#[test]
fn a_later_turn_that_breaks_leaves_the_answer_before_it() {
    let c = crew(&[stage("implement", BASE, "cli", &[])], &[&format!("{ANSWERS_AND_WAITS}{A_LATER_TURN}\nbroke"), "ok"], false);
    assert_eq!(c.on(c.orch.run_to_pause(&c.run)).unwrap(), RunStatus::Paused);
    let (status, error) = c.left(0);
    assert!(status == "failed" && error.as_deref().is_some_and(|e| e.contains("it broke")), "{status} {error:?}");
    assert_eq!(c.decide(0, CheckpointAction::Approve), RunStatus::Completed);
    assert!(c.stage(0).artifact.is_some_and(|a| a.contains("Two bugs found.")));
    assert_eq!(c.starts().len(), 1);
}

/// What the run's attestation says of a stage's verdict.
fn attested(c: &Crew, position: usize) -> Option<&'static str> {
    let journal: Vec<String> = c.journal(position).lines().map(str::to_string).collect();
    crate::attestation::stage_verdict(&journal, c.stage(position).artifact.as_deref())
}

/// An auto loop's review passes with a subagent still running: only a PASS in
/// its last answer counts. Without one the person is asked, or finds the stage
/// failed when that turn broke.
#[test]
fn a_review_that_passed_before_its_background_work_reported_asks() {
    let review = |then: &str| {
        let looping = StageDraft {
            loop_target_position: Some(0),
            loop_max_iterations: 2,
            loop_mode: Some("auto".into()),
            ..stage("code_review", BASE, "cli", &[0])
        };
        let first = ANSWERS_AND_WAITS.replace("Two bugs found.", "Looks fine.\\nVERDICT: PASS");
        let c = crew(&[stage("implement", BASE, "cli", &[]), looping], &["ok", &format!("{first}\n{then}")], false);
        let status = c.on(c.orch.run_to_pause(&c.run)).unwrap();
        assert!(c.stage(1).artifact.is_some_and(|a| a.contains("Looks fine.")));
        (status, c.left(1).0, attested(&c, 1), c.journal(1).contains(crate::orchestrator::cli_runner::EARLY_PASS))
    };
    let asks = || (RunStatus::Paused, "awaiting_checkpoint".to_string(), None, true);
    assert_eq!(review("ok 'The tests are done.'"), asks());
    assert_eq!(review(CEILING), asks());
    assert_eq!(review("broke"), (RunStatus::Paused, "failed".into(), None, false));
    assert_eq!(review("ok 'The tests pass.\\nVERDICT: PASS'"), (RunStatus::Completed, "done".into(), Some("pass"), false));
}

#[test]
fn stop_while_a_stage_waits_for_its_background_work_keeps_what_it_answered() {
    let c = crew(&[stage("implement", BASE, "cli", &[])], &[&format!("{ANSWERS_AND_WAITS}\nexec sleep 60"), "ok"], false);
    // The wait says so when it starts, which is when Stop is pressed.
    assert_eq!(c.drive_stopped_on("waiting for the background work it left running"), RunStatus::Paused);
    assert_eq!(c.left(0), failed(STOPPED));
    let s = c.stage(0);
    // The tokens it streamed are more than its `result` counted.
    assert_eq!((s.cost_usd, s.input_tokens, s.output_tokens, s.session_id.as_deref()), (2.1, 1000, 100, Some("sess-1")));
    assert!(s.artifact.as_deref().is_some_and(|a| a.contains("Two bugs found.")), "{:?}", s.artifact);
    // Its answer can be accepted as it is.
    assert_eq!(c.decide(0, CheckpointAction::Approve), RunStatus::Completed);
    assert!(c.stage(0).artifact.is_some_and(|a| a.contains("Two bugs found.")));
    assert_eq!((c.starts().len(), c.run_cost()), (1, 2.1));
}

#[test]
fn a_stage_whose_background_work_claude_code_stopped_hands_on_every_answer_and_says_so() {
    // After a byte that isn't UTF-8, on a stderr another process holds open.
    let held = format!("printf '\\351\\n' >&2\n{CEILING}\nsleep 20 > /dev/null &");
    let cut = "Stopped while background work was still running: this answer came before its results.";
    let unpriced = A_LATER_TURN.replace("claude-haiku-4-5", "sample-model");
    // What the stopped work cost isn't in the `result`.
    for (later, stderr, note, cost) in [(A_LATER_TURN, &*held, true, STREAMED), (&unpriced, CEILING, true, 2.1), (A_LATER_TURN, "", false, 2.1)] {
        let script = format!("{ANSWERS_AND_WAITS}{later}\nok 'Still waiting.'\n{stderr}");
        let c = crew(&[stage("implement", BASE, "cli", &[])], &[&script], false);
        assert_eq!(c.on(c.orch.run_to_pause(&c.run)).unwrap(), RunStatus::Completed);
        let artifact: serde_json::Value = serde_json::from_str(&c.stage(0).artifact.unwrap()).unwrap();
        let answers = "Two bugs found.\n\nStill waiting.";
        let whole = if note { format!("{answers}\n\n{cut}") } else { answers.to_string() };
        assert_eq!(artifact["text"], whole);
        let flagged = c.db.lock().usage_unreported_stage_ids(&c.run).unwrap().len();
        assert_eq!(flagged, usize::from(later != A_LATER_TURN), "a model with no price leaves the cost open");
        assert!((c.stage(0).cost_usd - cost).abs() < 1e-9 && c.journal(0).contains(cut) == note, "{}", c.stage(0).cost_usd);
    }
}

#[test]
fn stop_between_two_attempts_starts_no_second_one() {
    for detached in [false, true] {
        let c = crew(&[escalating()], &["broke", "ok"], detached);
        assert_eq!(c.drive_stopped_on("Escalating to"), RunStatus::Paused);
        assert_eq!((c.starts(), c.left(0)), (vec![BASE.to_string()], ("awaiting_checkpoint".into(), None)), "detached: {detached}");
        assert!(c.journal(0).contains(STOPPED_BEFORE_START), "{}", c.journal(0));
        assert_eq!(*c.finger.checkpoints.lock(), ["director"]);
        assert!((c.run_cost() - 0.01).abs() < 1e-9, "the first attempt's spend is kept");
        // The person begins it: the attempt it was about to make.
        assert_eq!(c.decide(0, CheckpointAction::Approve), RunStatus::Completed);
        assert_eq!(c.starts(), [BASE, STRONG]);
    }
}

#[test]
fn an_escalation_is_written_in_the_journal_once() {
    // #1956: it was stored, then stored again by the sink that showed it.
    let c = crew(&[escalating()], &["broke", "ok"], false);
    assert_eq!(c.on(c.orch.run_to_pause(&c.run)).unwrap(), RunStatus::Completed);
    assert_eq!(c.journal(0).matches("Escalating to").count(), 1, "{}", c.journal(0));
}

/// Abort raises the same flag. Landing after the drive last read the run's
/// status, it isn't turned into a pause, nor told to the person as one.
#[test]
fn an_abort_right_before_a_start_stands() {
    let c = crew(&[escalating(), stage("fix", BASE, "cli", &[0])], &[], false);
    let walled = c.stage(1).id;
    c.db.lock().fail_run_stage(&walled, crate::orchestrator::cli_runner::PLAN_LIMIT_MARKER).unwrap();
    c.db.lock().set_run_plan_wait(&c.run, "five_hour", 4_102_444_800, Some(4_102_444_800), 0).unwrap();
    c.db.lock().set_run_status(&c.run, "aborted", true).unwrap();
    let stop = DriveStop::default();
    stop.flag.store(true, Ordering::Relaxed);
    let parked = c.orch.park_if_stopped(&c.run, &c.stage(0).id, &stop).unwrap();
    c.orch.drop_plan_resume_if_stopped(&c.run, &stop);
    let run = c.db.lock().get_run(&c.run).unwrap().unwrap();
    assert_eq!((parked, run.status.as_str(), c.left(0).0.as_str()), (Some(RunStatus::Aborted), "aborted", "pending"));
    assert!(c.finger.checkpoints.lock().is_empty());
}

#[test]
fn stop_before_the_process_starts_starts_none() {
    for detached in [false, true] {
        let c = crew(&[escalating()], &["work"], detached);
        assert_eq!(c.drive_stopped_on("\"reset\":true"), RunStatus::Paused);
        // The launch line is written once a process exists.
        assert!(!c.journal(0).contains("launching claude"), "detached: {detached}, {}", c.journal(0));
        assert_eq!((c.starts().len(), c.left(0)), (0, failed(STOPPED)));
    }
}

#[test]
fn stop_during_the_second_attempt_keeps_the_spend_of_both() {
    let c = crew(&[escalating()], &["broke", "work"], false);
    assert_eq!(c.drive_stopped_on("working 2"), RunStatus::Paused);
    assert_eq!((c.starts(), c.left(0)), (vec![BASE.into(), STRONG.into()], failed(STOPPED)));
    let second = c.stage(0).cost_usd;
    assert!(second > 0.0 && (c.run_cost() - second - 0.01).abs() < 1e-9, "{second} of {}", c.run_cost());
}

#[test]
fn stop_while_a_failure_is_saved_keeps_it_and_doesnt_escalate() {
    for detached in [false, true] {
        let c = crew(&[escalating()], &["broke", "ok"], detached);
        assert_eq!(c.drive_stopped_on("Stage halted"), RunStatus::Paused);
        let (status, error) = c.left(0);
        assert_eq!((c.starts().len(), status.as_str(), c.stage(0).escalated), (1, "failed", false), "detached: {detached}");
        assert!(error.unwrap().contains("it broke"), "its own error, not Stop's");
    }
}

#[test]
fn stop_while_a_finished_stage_is_saved_starts_no_next_stage() {
    for detached in [false, true] {
        let c = crew(&[escalating(), stage("fix", BASE, "cli", &[0])], &["ok", "ok"], detached);
        assert_eq!(c.drive_stopped_on("run://cost"), RunStatus::Paused);
        assert_eq!((c.starts().len(), c.left(0).0.as_str(), c.left(1).0.as_str()), (1, "done", "awaiting_checkpoint"), "detached: {detached}");
        assert_eq!(c.decide(1, CheckpointAction::Approve), RunStatus::Completed);
        assert_eq!(c.starts().len(), 2);
    }
}

#[test]
fn stop_with_two_siblings_at_work_restarts_neither() {
    let root = stage("plan", BASE, "cli", &[]);
    let writer = StageDraft { parents: vec![0], ..escalating() };
    // It fails by itself while the writer works.
    let reviewer = StageDraft { escalate_model: Some("gpt-6-sol".into()), ..stage("code_review", "gpt-5-codex", "cli", &[0]) };
    let codex_first = "until [ -s \"$here/codexes\" ]; do sleep 0.02; done; work";
    let c = crew(&[root, writer, reviewer], &["ok", codex_first, "ok"], false);
    assert_eq!(c.drive_stopped_on("working 2"), RunStatus::Paused);
    assert_eq!((c.starts().len(), c.left(1)), (2, failed(STOPPED)));
    let codexes = std::fs::read_to_string(c.bin.path().join("codexes")).unwrap();
    assert_eq!((codexes.lines().count(), c.left(2).0.as_str(), c.stage(2).escalated), (1, "failed", false));
}

#[test]
fn stop_as_a_review_ends_sends_nothing_back() {
    let review = StageDraft {
        loop_target_position: Some(0),
        loop_max_iterations: 2,
        loop_mode: Some("auto".into()),
        ..stage("code_review", STRONG, "cli", &[0])
    };
    let scripts = ["ok", "ok 'Rename it.\\nVERDICT: CHANGES_REQUESTED'", "ok", "ok 'Good.\\nVERDICT: PASS'"];
    let c = crew(&[stage("implement", BASE, "cli", &[]), review], &scripts, false);
    // The review's own cost is the first above one cent.
    assert_eq!(c.drive_stopped_on("\"costUsd\":0.02"), RunStatus::Paused);
    assert_eq!((c.starts().len(), c.left(0).0.as_str(), c.left(1).0.as_str()), (2, "done", "awaiting_checkpoint"));
    assert!(c.journal(1).contains("nothing was sent back"), "{}", c.journal(1));
    // Sending it back is the person's to do, findings and all.
    assert_eq!(c.decide(1, CheckpointAction::SendBack { feedback: None }), RunStatus::Completed);
    assert_eq!(c.starts(), [BASE, STRONG, BASE, STRONG]);
    assert!(std::fs::read_to_string(c.bin.path().join("3.in")).unwrap().contains("Rename it."));
}

#[test]
fn stop_turns_off_the_wait_for_the_claude_plan() {
    let c = crew(&[escalating()], &["wall", "ok"], false);
    assert_eq!(c.drive_stopped_on("Stage halted"), RunStatus::Paused);
    let wait = c.db.lock().get_run(&c.run).unwrap().unwrap().plan_wait.expect("still parked by the plan");
    assert_eq!((c.starts().len(), wait.resume_at), (1, None));
    // It had been scheduled: the window resets in an hour.
    assert!(c.journal(0).contains("resumes at") && c.journal(0).contains("Automatic resume turned off"), "{}", c.journal(0));
    assert!(c.db.lock().list_due_plan_resumes(i64::MAX).unwrap().is_empty(), "nothing resumes it later");
    assert_eq!((c.resume(0), c.starts().len()), (RunStatus::Completed, 2));
}

/// Parked already, nothing drives it: Stop is for what it would do next.
#[test]
fn stop_right_after_a_plan_park_turns_off_its_resume_too() {
    let c = crew(&[escalating()], &["wall"], false);
    c.on(c.orch.run_to_pause(&c.run)).unwrap();
    assert_eq!(c.db.lock().list_due_plan_resumes(i64::MAX).unwrap(), [c.run.as_str()], "it would resume by itself");
    c.on(c.orch.stop_run(&c.run)).unwrap();
    assert!(c.db.lock().list_due_plan_resumes(i64::MAX).unwrap().is_empty());
    assert!(c.journal(0).contains("Automatic resume turned off"), "{}", c.journal(0));
}

#[test]
fn stop_after_a_resume_came_back_empty_starts_no_fresh_run() {
    let elsewhere = r#"printf '{"type":"system","subtype":"init","session_id":"another","model":"%s"}\n' "$model"; exec sleep 60"#;
    let c = crew(&[stage("implement", BASE, "cli", &[])], &["broke", elsewhere, "ok"], false);
    c.on(c.orch.run_to_pause(&c.run)).unwrap();
    *c.finger.on.lock() = Some(holds("The stage runs fresh"));
    assert_eq!((c.resume(0), c.left(0)), (RunStatus::Paused, failed(STOPPED)));
    assert!(c.finger.on.lock().is_none() && c.starts().len() == 2, "{:?}", c.starts());
    assert_eq!(c.journal(0).matches("launching claude").count(), 2);
}

/// A model server on this Mac that gives each request the next of `answers`
/// (status, body) and keeps the bodies it was sent.
fn model_server(answers: Vec<(u16, serde_json::Value)>) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&asked);
    std::thread::spawn(move || {
        for (status, answer) in answers {
            let (mut stream, _) = listener.accept().unwrap();
            let (mut got, mut chunk) = (Vec::new(), [0u8; 4096]);
            loop {
                let n = stream.read(&mut chunk).unwrap();
                got.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&got).to_string();
                let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
                let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()));
                if n == 0 || body.len() >= length.unwrap_or(0) {
                    seen.lock().push(body.to_string());
                    break;
                }
            }
            let body = answer.to_string();
            let head = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
            stream.write_all(format!("{head}{body}").as_bytes()).unwrap();
        }
    });
    (base, asked)
}

/// An API stage on the small model.
fn api_stage(role: &str, parents: &[i64]) -> StageDraft {
    stage(role, "small", "api", parents)
}

/// A crew of API `stages` on the server at `base`, and the test's own
/// provider list, which lasts as long as the guard.
fn api_crew(base: &str, stages: &[StageDraft]) -> (Crew, crate::provider_router::TestConfigDir) {
    let config = crate::provider_router::TestConfigDir::new();
    crate::settings::test_settings_path::set(Some(config.path().join("settings.json")));
    let model = |id: &str| json!({ "id": id, "displayName": id, "inputCostPerM": 1.0, "outputCostPerM": 1.0, "maxContext": 100_000, "supportsTools": true });
    let providers = json!([{
        "name": "bench", "apiBase": base, "apiKeyEnv": "", "enabled": true, "local": true,
        "protocol": "openai-compatible", "models": [model("small"), model("large")]
    }]);
    std::fs::write(config.path().join("providers.json"), providers.to_string()).unwrap();
    (crew(stages, &[], false), config)
}

fn answers(text: &str) -> (u16, serde_json::Value) {
    says(json!({ "role": "assistant", "content": text }), "stop")
}

fn says(message: serde_json::Value, finish: &str) -> (u16, serde_json::Value) {
    (200, json!({ "id": "x", "choices": [{ "index": 0, "message": message, "finish_reason": finish }], "usage": { "prompt_tokens": 1000, "completion_tokens": 100 } }))
}

#[test]
fn stop_while_an_api_stage_waits_to_retry_ends_it_there() {
    let overloaded = (529, json!({ "error": { "message": "overloaded" } }));
    let (base, asked) = model_server(vec![overloaded, answers("did it"), answers("did it")]);
    let (c, _config) = api_crew(&base, &[StageDraft { escalate_model: Some("large".into()), ..api_stage("implement", &[]) }]);
    assert_eq!(c.drive_stopped_on("retrying in"), RunStatus::Paused);
    // It keeps the provider's words, and still isn't read as a failure.
    let (status, error) = c.left(0);
    assert_eq!((asked.lock().len(), status.as_str(), c.stage(0).escalated), (1, "failed", false));
    assert!(error.unwrap().contains("overloaded"));
    assert_eq!((c.resume(0), asked.lock().len()), (RunStatus::Completed, 2));
}

#[test]
fn stop_between_an_api_stages_commands_starts_no_other() {
    let run = |id: &str, command: &str| json!({ "id": id, "type": "function", "function": { "name": "run_command", "arguments": json!({ "command": command }).to_string() } });
    let turn = json!({ "role": "assistant", "content": null, "tool_calls": [run("a", "touch first"), run("b", "touch second")] });
    let (base, asked) = model_server(vec![says(turn, "tool_calls"), answers("did it")]);
    let (c, _config) = api_crew(&base, &[StageDraft { escalate_model: Some("large".into()), ..api_stage("implement", &[]) }]);
    assert_eq!(c.drive_stopped_on("\"kind\":\"tool_result\""), RunStatus::Paused);
    assert!(c.ws.path().join("first").exists() && !c.ws.path().join("second").exists());
    assert_eq!((asked.lock().len(), c.left(0), c.stage(0).escalated), (1, failed(STOPPED), false));
    assert!(c.stage(0).output_tokens == 100 && c.stage(0).cost_usd > 0.0, "the spend is kept");
    // A Resume continues the conversation, and the model hears what didn't run.
    assert_eq!(c.resume(0), RunStatus::Completed);
    assert!(asked.lock()[1].contains("not executed — stopped by the director"), "{}", asked.lock()[1]);
}

/// Two reviews of one batch ask for changes, and Stop lands once the first
/// sent the work back: the second's findings join it, neither is lost, and
/// the work starts again only when the person says so.
#[test]
fn stop_between_two_reviews_keeps_the_findings_of_both() {
    let review = || StageDraft {
        tools: Some(vec!["read_file".into()]),
        loop_target_position: Some(0),
        loop_max_iterations: 2,
        loop_mode: Some("auto".into()),
        ..api_stage("code_review", &[0])
    };
    let changes = |what: &str| answers(&format!("{what}\nVERDICT: CHANGES_REQUESTED"));
    let good = || answers("Good.\nVERDICT: PASS");
    let (base, asked) = model_server(vec![answers("did it"), changes("Rename it."), changes("Split it."), answers("did it"), good(), good()]);
    let (c, _config) = api_crew(&base, &[api_stage("implement", &[]), review(), review()]);
    let (rows, run) = (Arc::clone(&c.db), c.run.clone());
    let sent_back = move |event: &str| event.starts_with("run://cost") && rows.lock().list_run_stages(&run).unwrap()[0].status == "pending";
    assert_eq!(c.drive_stopped_when(Box::new(sent_back), "a review sent back"), RunStatus::Paused);
    let left: Vec<_> = (0..3).map(|i| c.left(i).0).collect();
    assert_eq!((asked.lock().len(), left), (3, vec!["awaiting_checkpoint".into(), "pending".into(), "pending".into()]));
    assert_eq!(c.decide(0, CheckpointAction::Approve), RunStatus::Completed);
    let again = asked.lock()[3].clone();
    assert!(again.contains("Rename it.") && again.contains("Split it."), "{again}");
}

#[test]
fn stop_before_an_api_stage_starts_no_mcp_server() {
    use std::os::unix::fs::PermissionsExt;
    let (base, asked) = model_server(vec![]);
    let (c, _config) = api_crew(&base, &[StageDraft { mcp_servers: vec!["tracker".into()], ..api_stage("implement", &[]) }]);
    let (server, log) = (c.bin.path().join("tracker"), c.bin.path().join("tracker.log"));
    std::fs::write(&server, format!("#!/bin/sh\necho up >> '{}'\nexit 1\n", log.display())).unwrap();
    std::fs::set_permissions(&server, std::fs::Permissions::from_mode(0o755)).unwrap();
    let config = crate::mcp::McpServerConfig { command: server.display().to_string(), ..Default::default() };
    c.db.lock().pin_run_mcp_servers(&c.run, &std::collections::HashMap::from([("tracker".to_string(), config)])).unwrap();
    assert_eq!(c.drive_stopped_on("\"reset\":true"), RunStatus::Paused);
    assert_eq!((c.left(0), log.exists(), asked.lock().len()), (failed(STOPPED), false, 0));
}

/// A detached run's park as its app relays it: silent when the person's own
/// Stop left a stage unstarted, a decision when a stage halted or when its
/// budget parked the stage before the Stop could.
#[test]
fn a_detached_stop_pings_only_as_it_does_in_the_app() {
    for (before_start, spent, relayed) in [(true, false, "director"), (false, false, "decision"), (true, true, "decision")] {
        // The crew's orchestrator is the worker's; `app` is the app's.
        let c = crew(&[escalating()], &["broke"], true);
        if spent {
            c.db.lock().set_run_budget(&c.run, Some(1.0)).unwrap();
            c.db.lock().set_run_cost(&c.run, 1.0, 0.0).unwrap();
        }
        let heard = Arc::new(Finger::default());
        let app = Orchestrator::new(Arc::clone(&c.db), Arc::clone(&heard) as Arc<dyn EventSink>);
        assert!(c.db.lock().reserve_worker_lease(&c.run, "nonce").unwrap());
        app.prime_detached_watch(&c.run);
        let asked = || c.db.lock().read_worker_controls(&c.run).unwrap().unwrap().1;
        c.on(async {
            let button = async {
                while !before_start && c.stage(0).status != "running" {
                    tokio::task::yield_now().await;
                }
                app.stop_run(&c.run).await.unwrap();
            };
            let worker = async {
                while before_start && !asked() {
                    tokio::task::yield_now().await;
                }
                assert_eq!(c.orch.drive_segment(&c.run, false).await.unwrap(), RunStatus::Paused);
                c.db.lock().clear_worker_lease(&c.run, "nonce").unwrap();
            };
            tokio::join!(worker, button)
        });
        app.bridge_tick().unwrap();
        assert_eq!((c.starts().len(), heard.checkpoints.lock().clone()), (usize::from(!before_start), vec![relayed.to_string()]), "spent: {spent}");
        assert_eq!(c.journal(0).contains("budget reached"), spent);
    }
}

#[tokio::test]
async fn the_stop_button_answers_once_a_detached_worker_took_it() {
    let c = crew(&[escalating()], &[], false);
    let request = |c: &Crew| c.db.lock().read_worker_controls(&c.run).unwrap().unwrap().1;
    // No worker drives it: nothing to ask.
    c.orch.stop_run(&c.run).await.unwrap();
    assert!(!request(&c));
    assert!(c.db.lock().reserve_worker_lease(&c.run, "nonce").unwrap());
    let worker = async {
        while !request(&c) {
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(request(&c), "still asking");
        c.db.lock().set_stop_requested(&c.run, false).unwrap();
        std::time::Instant::now()
    };
    let button = async {
        c.orch.stop_run(&c.run).await.unwrap();
        std::time::Instant::now()
    };
    let (taken, answered) = tokio::join!(worker, button);
    assert!(answered > taken);
}

/// A review that sends Implement back by itself.
fn sending_back() -> StageDraft {
    StageDraft {
        loop_target_position: Some(0),
        loop_max_iterations: 2,
        loop_mode: Some("auto".into()),
        ..stage("code_review", STRONG, "cli", &[0])
    }
}

const CHANGES: &str = "ok 'Rename it.\\nVERDICT: CHANGES_REQUESTED'";
const PASSES: &str = "ok 'Good.\\nVERDICT: PASS'";

/// The findings a review sent back reach the next start of the stage, never
/// a session from before them (#1975): Stop lands before the start they were
/// sent to.
#[test]
fn findings_sent_back_go_with_the_next_start_after_a_stop_before_it() {
    let c = crew(&[stage("implement", BASE, "cli", &[]), sending_back()], &["ok", CHANGES, "ok", PASSES], false);
    let implement = c.stage(0).id;
    let starts = std::sync::atomic::AtomicUsize::new(0);
    let sent_back = move |event: &str| {
        event.contains("\"reset\":true") && event.contains(&implement) && starts.fetch_add(1, Ordering::Relaxed) == 1
    };
    assert_eq!(c.drive_stopped_when(Box::new(sent_back), "the start the findings were sent to"), RunStatus::Paused);
    assert_eq!((c.starts().len(), c.left(0)), (2, failed(STOPPED)));
    assert_eq!(c.resume(0), RunStatus::Completed);
    let (told, args) = c.told(3);
    assert!(told.contains("Rename it."), "{told}");
    assert!(!args.contains("--resume"), "the session from before the findings doesn't go on: {args}");
}

/// The same when the app quits while that start is at work, once its session
/// reported context: what it was told went with the process.
#[test]
fn findings_sent_back_go_with_the_next_start_after_a_quit() {
    let c = crew(&[stage("implement", BASE, "cli", &[]), sending_back()], &["ok", CHANGES, "work", "ok", PASSES], false);
    c.quit_when(holds("working 3"), c.orch.run_to_pause(&c.run));
    // The reading the app keeps from the stage's stream (`PersistingSink`).
    c.db.lock().set_run_stage_context(&c.stage(0).id, 1_000, Some(200_000)).unwrap();
    assert_eq!(c.left(0), failed(Db::INTERRUPTED_STAGE_ERROR));
    assert_eq!(c.resume(0), RunStatus::Completed);
    let (told, args) = c.told(4);
    assert!(told.contains("Rename it."), "{told}");
    assert!(!args.contains("--resume"), "{args}");
}

/// A Claude plan limit stops the start the findings were sent to after it
/// took them: its own session goes on, the one that has them.
#[test]
fn findings_sent_back_stay_with_the_session_a_plan_limit_parked() {
    let c = crew(&[stage("implement", BASE, "cli", &[]), sending_back()], &["ok", CHANGES, "wall", "ok", PASSES], false);
    assert_eq!(c.on(c.orch.run_to_pause(&c.run)).unwrap(), RunStatus::Paused);
    assert!(c.told(3).0.contains("Rename it."), "{}", c.told(3).0);
    assert_eq!(c.resume(0), RunStatus::Completed);
    let (_, args) = c.told(4);
    assert!(args.contains("--resume\nsess-3\n"), "{args}");
}

/// The director's answers to a stage's question reach its next start when
/// Stop lands before the start they were sent to (#1975).
#[test]
fn answers_go_with_the_next_start_after_a_stop_before_it() {
    let question = json!({ "summary": "Which store?", "questions": [{ "question": "SQLite or Postgres?", "recommendedDefault": "SQLite" }] });
    let ask = json!({ "id": "q1", "type": "function", "function": { "name": "ask_director", "arguments": question.to_string() } });
    let asks = says(json!({ "role": "assistant", "content": null, "tool_calls": [ask] }), "tool_calls");
    let (base, asked) = model_server(vec![asks, answers("did it")]);
    let (c, _config) = api_crew(&base, &[api_stage("implement", &[])]);
    assert_eq!(c.on(c.orch.run_to_pause(&c.run)).unwrap(), RunStatus::Paused);
    assert!(c.stage(0).blocked_questions.is_some(), "it asked");
    *c.finger.on.lock() = Some(holds("\"reset\":true"));
    let answer = CheckpointAction::AnswerBlocker { answers: vec!["MariaDB".into()], source: None };
    assert_eq!(c.decide(0, answer), RunStatus::Paused);
    assert_eq!((c.left(0), asked.lock().len()), (failed(STOPPED), 1));
    assert_eq!(c.resume(0), RunStatus::Completed);
    let again = asked.lock()[1].clone();
    assert!(again.contains("Director: MariaDB"), "{again}");
}
