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

/// Stands in for `claude`: its `n`th start is logged with its model, then
/// does what `n.sh` says. `work` answers once and goes on until stopped.
const CLAUDE: &str = r#"#!/bin/sh
here=$(dirname "$0")
[ "$1" = --version ] && exit 1
n=$(( $(cat "$here/starts" 2>/dev/null | wc -l) + 1 ))
model=$(printf '%s\n' "$@" | sed -n '/^--model$/{n;p;}')
echo "$model" >> "$here/starts"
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

/// Presses Stop on the first event whose name and payload hold `on`.
#[derive(Default)]
struct Finger {
    on: Mutex<Option<String>>,
    press: OnceLock<Box<dyn Fn() + Send + Sync>>,
    checkpoints: Mutex<Vec<String>>,
}

impl EventSink for Finger {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        if event == "run://checkpoint" {
            self.checkpoints.lock().push(payload["reason"].as_str().unwrap().to_string());
        }
        let hit = self.on.lock().as_ref().is_some_and(|on| format!("{event} {payload}").contains(on.as_str()));
        if hit {
            self.on.lock().take();
            self.press.get().unwrap()();
        }
    }
}

struct Crew {
    bin: tempfile::TempDir,
    ws: tempfile::TempDir,
    _data: tempfile::TempDir,
    db: Arc<Mutex<Db>>,
    run: String,
    orch: Arc<Orchestrator>,
    finger: Arc<Finger>,
}

fn stage(role: &str, model: &str, substrate: &str, parents: &[i64]) -> StageDraft {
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
fn crew(stages: &[StageDraft], scripts: &[&str], detached: bool) -> Crew {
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
    let orch = Orchestrator::new(Arc::clone(&db), Arc::clone(&finger) as Arc<dyn EventSink>).with_transcripts_root(data.path().join("projects"));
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
    fn on<R>(&self, f: impl std::future::Future<Output = R>) -> R {
        let path = format!("{}:/usr/bin:/bin", self.bin.path().display());
        with_login_shell_env(&[("PATH", &path)], || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
        })
    }
    /// Drives the run, pressing Stop at the first event that holds `event`.
    fn drive_stopped_on(&self, event: &str) -> RunStatus {
        *self.finger.on.lock() = Some(event.into());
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
    fn stage(&self, position: usize) -> RunStageRow {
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
    fn journal(&self, position: usize) -> String {
        let id = self.stage(position).id;
        self.db.lock().list_stage_log(&id).unwrap().join("\n")
    }
    fn run_cost(&self) -> f64 {
        self.db.lock().get_run(&self.run).unwrap().unwrap().cost_usd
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

#[test]
fn stop_after_a_resume_came_back_empty_starts_no_fresh_run() {
    let elsewhere = r#"printf '{"type":"system","subtype":"init","session_id":"another","model":"%s"}\n' "$model"; exec sleep 60"#;
    let c = crew(&[stage("implement", BASE, "cli", &[])], &["broke", elsewhere, "ok"], false);
    c.on(c.orch.run_to_pause(&c.run)).unwrap();
    *c.finger.on.lock() = Some("The stage runs fresh".into());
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

/// A crew of one API stage on the server at `base`, and the test's own
/// provider list, which lasts as long as the guard.
fn api_crew(base: &str) -> (Crew, crate::provider_router::TestConfigDir) {
    let config = crate::provider_router::TestConfigDir::new();
    crate::settings::test_settings_path::set(Some(config.path().join("settings.json")));
    let model = |id: &str| json!({ "id": id, "displayName": id, "inputCostPerM": 1.0, "outputCostPerM": 1.0, "maxContext": 100_000, "supportsTools": true });
    let providers = json!([{
        "name": "bench", "apiBase": base, "apiKeyEnv": "", "enabled": true, "local": true,
        "protocol": "openai-compatible", "models": [model("small"), model("large")]
    }]);
    std::fs::write(config.path().join("providers.json"), providers.to_string()).unwrap();
    let stage = StageDraft { escalate_model: Some("large".into()), ..stage("implement", "small", "api", &[]) };
    (crew(&[stage], &[], false), config)
}

fn says(message: serde_json::Value, finish: &str) -> (u16, serde_json::Value) {
    (200, json!({ "id": "x", "choices": [{ "index": 0, "message": message, "finish_reason": finish }], "usage": { "prompt_tokens": 1000, "completion_tokens": 100 } }))
}

#[test]
fn stop_while_an_api_stage_waits_to_retry_ends_it_there() {
    let done = says(json!({ "role": "assistant", "content": "did it" }), "stop");
    let (base, asked) = model_server(vec![(529, json!({ "error": { "message": "overloaded" } })), done.clone(), done]);
    let (c, _config) = api_crew(&base);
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
    let (base, asked) = model_server(vec![says(turn, "tool_calls"), says(json!({ "role": "assistant", "content": "did it" }), "stop")]);
    let (c, _config) = api_crew(&base);
    assert_eq!(c.drive_stopped_on("\"kind\":\"tool_result\""), RunStatus::Paused);
    assert!(c.ws.path().join("first").exists() && !c.ws.path().join("second").exists());
    assert_eq!((asked.lock().len(), c.left(0), c.stage(0).escalated), (1, failed(STOPPED), false));
    assert!(c.stage(0).output_tokens == 100 && c.stage(0).cost_usd > 0.0, "the spend is kept");
    // A Resume continues the conversation, and the model hears what didn't run.
    assert_eq!(c.resume(0), RunStatus::Completed);
    assert!(asked.lock()[1].contains("not executed — stopped by the director"), "{}", asked.lock()[1]);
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
