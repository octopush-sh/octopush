//! A usage-limit event after a Claude stage's answer (#2007): Claude Code
//! before 2.1.354 then writes "No messages returned from query" and exits 1.
//! The stage gave its answer, so it is done, whatever arrives after it. Driven
//! through the real CLI runner, with a shell script standing in for `claude`.

use super::*;
use crate::db::{Db, StageDraft};
use crate::orchestrator::events::EventSink;
use crate::orchestrator::types::RunStatus;
use crate::orchestrator::Orchestrator;
use parking_lot::Mutex;
use serde_json::json;
use std::sync::Arc;

/// Stands in for `claude`: does what `stage.sh` says.
const CLAUDE: &str = r#"#!/bin/sh
here=$(dirname "$0")
[ "$1" = --version ] && exit 1
cat > /dev/null
said() { printf '{"type":"assistant","message":{"id":"m1","role":"assistant","model":"claude-sonnet-5-5","content":[{"type":"text","text":"working"}],"usage":{"input_tokens":10,"output_tokens":5}}}\n'; }
result() { printf '{"type":"result","subtype":"success","is_error":%s,"result":"%s","session_id":"sess-1","num_turns":1,"total_cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":5}}\n' "$1" "$2"; }
rejected() { printf '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":%s,"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false}}\n' "$(($(date +%s) + 3600))"; }
. "$here/stage.sh"
"#;

/// The answer, then a rejected window, then exit 1 (Claude Code ≤ 2.1.353).
const LATE: &str = r#"said
result false "Added the endpoint and its tests."
rejected
echo "Error: No messages returned from query" >&2
exit 1
"#;

/// The rejected window, then the CLI's own limit notice as the result.
const EARLY: &str = r#"said
rejected
result true "You have hit your 5-hour limit"
"#;

struct Quiet;
impl EventSink for Quiet {
    fn emit(&self, _: &str, _: serde_json::Value) {}
}

struct Crew {
    bin: tempfile::TempDir,
    _ws: tempfile::TempDir,
    _data: tempfile::TempDir,
    db: Arc<Mutex<Db>>,
    run: String,
    orch: Orchestrator,
}

/// One Claude Code implement stage whose `claude` does `script`.
fn crew(script: &str) -> Crew {
    use std::os::unix::fs::PermissionsExt;
    let (bin, ws, data) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    crate::git_ops::init_repo(ws.path()).unwrap();
    let commit = ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "start"];
    assert!(std::process::Command::new("git").args(commit).current_dir(ws.path()).status().unwrap().success());
    std::fs::write(bin.path().join("claude"), CLAUDE).unwrap();
    std::fs::set_permissions(bin.path().join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(bin.path().join("stage.sh"), script).unwrap();
    let db = Db::open(&data.path().join("o.db")).unwrap();
    db.conn_ref()
        .execute_batch(&format!(
            "INSERT INTO projects (id,name,path,created_at,last_opened) VALUES ('p1','P','/tmp/p','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
             INSERT INTO workspaces (id,project_id,name,branch,worktree_path,created_at,last_active)
             VALUES ('w1','p1','W','main','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
            ws.path().display()
        ))
        .unwrap();
    let stage: StageDraft = serde_json::from_value(json!({
        "role": "implement", "agentModel": "claude-sonnet-5-5", "substrate": "cli", "checkpoint": false,
        "loopTargetPosition": null, "loopMaxIterations": 0, "loopMode": null, "parents": [],
    }))
    .unwrap();
    let pipeline = db.save_pipeline(None, "Late limit", "d", &[stage]).unwrap();
    let run = db.create_run("w1", &pipeline, "t", None, None, &[]).unwrap();
    let db = Arc::new(Mutex::new(db));
    let orch = Orchestrator::new(Arc::clone(&db), Arc::new(Quiet)).with_transcripts_root(data.path().join("projects"));
    Crew { bin, _ws: ws, _data: data, db, run, orch }
}

impl Crew {
    fn drive(&self) -> RunStatus {
        let path = format!("{}:/usr/bin:/bin", self.bin.path().display());
        with_login_shell_env(&[("PATH", &path)], || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(self.orch.run_to_pause(&self.run))
        })
        .unwrap()
    }
    fn stage(&self) -> crate::db::RunStageRow {
        self.db.lock().list_run_stages(&self.run).unwrap().remove(0)
    }
    fn journal(&self) -> String {
        let id = self.stage().id;
        self.db.lock().list_stage_log(&id).unwrap().join("\n")
    }
    /// The window the run is parked on, if any.
    fn parked_on(&self) -> Option<String> {
        self.db.lock().get_run(&self.run).unwrap().unwrap().plan_wait.map(|w| w.window)
    }
}

#[test]
fn a_limit_after_the_answer_keeps_the_finished_stage() {
    let c = crew(LATE);
    assert_eq!(c.drive(), RunStatus::Completed);
    let s = c.stage();
    assert_eq!((s.status.as_str(), s.error.as_deref()), ("done", None));
    assert!(s.artifact.as_deref().is_some_and(|a| a.contains("Added the endpoint and its tests.")), "{:?}", s.artifact);
    assert_eq!(c.parked_on(), None, "never parked");
    assert!(c.journal().contains(EXITED_AFTER_ANSWER), "{}", c.journal());
    // The window still updates the plan headroom.
    let plan = crate::claude_plan::load(&c.db.lock()).unwrap();
    let five = plan.iter().find(|p| p.window.kind == "five_hour").expect("the five-hour window");
    assert_eq!(five.window.status.as_deref(), Some("rejected"));
}

#[test]
fn a_limit_before_the_answer_still_parks_the_stage() {
    let c = crew(EARLY);
    assert_eq!(c.drive(), RunStatus::Paused);
    let s = c.stage();
    assert_eq!(s.status, "failed");
    assert!(s.error.as_deref().is_some_and(is_plan_limit), "{:?}", s.error);
    assert_eq!(c.parked_on().as_deref(), Some("five_hour"));
    assert!(!c.journal().contains(EXITED_AFTER_ANSWER));
}

fn rate_event(status: &str) -> Value {
    json!({"type": "rate_limit_event", "rate_limit_info": {
        "status": status, "resetsAt": 4_102_444_800_i64, "rateLimitType": "five_hour", "isUsingOverage": false}})
}

#[test]
fn the_watch_ignores_a_rejection_after_the_result_until_another_turn_begins() {
    let result = json!({"type": "result", "subtype": "success", "is_error": false, "result": "done"});
    let mut w = PlanLimitWatch::default();
    w.observe(&rate_event("allowed"));
    w.observe(&result);
    w.observe(&rate_event("rejected"));
    assert!(w.limit().is_none(), "a limit after the answer didn't stop the turn");
    assert!(apply_plan_limit(failed_stage("x"), &w).cli.plan_limit.is_none());
    // A turn after it (background work the CLI picked up) makes it count.
    w.observe(&json!({"type": "assistant", "message": {"content": []}}));
    assert!(w.limit().is_some());
    assert!(apply_plan_limit(failed_stage("x"), &w).cli.plan_limit.is_some());
    // A sub-agent's message is not a new turn of the stage.
    let mut w = PlanLimitWatch::default();
    w.observe(&result);
    w.observe(&rate_event("rejected"));
    w.observe(&json!({"type": "assistant", "parent_tool_use_id": "toolu_1", "message": {"content": []}}));
    assert!(w.limit().is_none());
}

#[test]
fn only_a_successful_answer_with_the_cli_s_line_is_an_exit_after_the_answer() {
    let ok = json!({"type": "result", "subtype": "success", "is_error": false, "result": "done"}).to_string();
    let line = "Error: No messages returned from query";
    assert!(exited_after_answer(&ok, line));
    assert!(!exited_after_answer(&ok, "ENOSPC: no space left on device"), "an unsaved session keeps its cause");
    let empty = json!({"type": "result", "subtype": "success", "is_error": false, "result": " "}).to_string();
    assert!(!exited_after_answer(&empty, line));
    let error = json!({"type": "result", "subtype": "success", "is_error": true, "result": "limit"}).to_string();
    assert!(!exited_after_answer(&error, line));
    let stopped = json!({"type": "result", "subtype": "error_max_turns", "is_error": false, "result": "x"}).to_string();
    assert!(!exited_after_answer(&stopped, line));
    assert!(!exited_after_answer("not json", line));
}

#[test]
fn the_journal_names_the_fix_only_on_a_cli_known_to_lack_it() {
    let fixed = format!("{EXITED_AFTER_ANSWER} (fixed in 2.1.354)");
    assert_eq!(exited_after_answer_note(Some("2.1.353")), fixed);
    assert_eq!(exited_after_answer_note(Some("2.1.354")), EXITED_AFTER_ANSWER);
    assert_eq!(exited_after_answer_note(Some("2.2.0")), EXITED_AFTER_ANSWER);
    assert_eq!(exited_after_answer_note(None), EXITED_AFTER_ANSWER, "an unknown version makes no claim");
}
