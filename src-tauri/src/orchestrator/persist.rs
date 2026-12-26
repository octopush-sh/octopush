//! `PersistingSink` — an `EventSink` decorator that mirrors every `run://log`
//! entry into the `stage_log` table, so stage journals survive app reloads
//! and loop-back resets (a reset becomes a `{"kind":"reset"}` marker row).
//! It also keeps the Claude plan snapshot (`plan://updated`, see `claude_plan`)
//! and the claude.ai sign-in end (`claude-login://updated`, see `claude_login`),
//! and a Claude CLI stage's latest context reading (`run://context`, #895) on
//! its stage row, so a detached run's context meter reaches the app too.

use crate::db::Db;
use crate::orchestrator::events::EventSink;
use crate::orchestrator::live::{RUN_CONTEXT_EVENT, RUN_LOG_EVENT};
use parking_lot::Mutex;
use serde_json::Value;
use std::sync::Arc;

/// Wraps the orchestrator's sink; persists `run://log` payloads, forwards everything.
///
/// CAUTION: `emit` takes the db lock — no emit call site may hold it (today all
/// orchestrator db usages are short one-liner `self.db.lock().x()?` calls; keep it that way).
pub struct PersistingSink {
    inner: Arc<dyn EventSink>,
    db: Arc<Mutex<Db>>,
}

impl PersistingSink {
    pub fn new(inner: Arc<dyn EventSink>, db: Arc<Mutex<Db>>) -> Self {
        Self { inner, db }
    }
}

/// A journal entry as stored: a tool call and its result carry when they
/// were written (`at`, epoch ms), so a stage's evidence knows how long a
/// check ran (#1483). An entry that already has one keeps it.
fn stamped(entry: &Value) -> String {
    let kind = entry.get("kind").and_then(Value::as_str);
    if matches!(kind, Some("tool" | "tool_result")) && entry.get("at").is_none() {
        let mut e = entry.clone();
        e["at"] = Value::from(chrono::Utc::now().timestamp_millis());
        return e.to_string();
    }
    entry.to_string()
}

impl EventSink for PersistingSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == RUN_LOG_EVENT {
            let run_id = payload.get("runId").and_then(Value::as_str);
            let stage_id = payload.get("stageId").and_then(Value::as_str);
            if let (Some(run_id), Some(stage_id)) = (run_id, stage_id) {
                // Persistence must never break the run — ignore failures.
                if payload.get("reset").and_then(Value::as_bool) == Some(true) {
                    // Conditional insert: a stage's FIRST start emits reset too,
                    // and a leading marker would shift the attempt↔segment mapping.
                    // A resumed session's marker says so: the checks it ran
                    // before still count (`evidence::current_attempt`), unless
                    // the worktree changed while it waited (#1921).
                    let resumed = payload.get("resumed").and_then(Value::as_bool) == Some(true);
                    let worktree = payload.get("worktree").and_then(Value::as_str);
                    let db = self.db.lock();
                    let _ = if resumed { db.append_stage_log_resumed_on(run_id, stage_id, worktree) } else { db.append_stage_log_marker(run_id, stage_id) };
                } else if let Some(entry) = payload.get("entry").map(stamped) {
                    let _ = self.db.lock().append_stage_log(run_id, stage_id, &entry);
                }
            }
        } else if event == RUN_CONTEXT_EVENT {
            // The stage row keeps the latest reading only, with where Claude
            // Code will compact the stage (#1422); the stream sends one per
            // message at most (`ContextWatch`). A cleared reading (null
            // tokens: a stage start, already cleared by
            // `set_run_stage_status`, or a compaction) clears the row's.
            // Never breaks the run.
            let stage_id = payload.get("stageId").and_then(Value::as_str);
            let tokens = payload.get("contextTokens").and_then(Value::as_i64);
            match (stage_id, tokens) {
                (Some(stage_id), Some(tokens)) => {
                    let window = payload.get("contextWindow").and_then(Value::as_i64);
                    let compact = payload.get("compactAt").and_then(Value::as_i64).map(|at| {
                        (at, payload.get("compactCertain").and_then(Value::as_bool).unwrap_or(false))
                    });
                    let _ = self.db.lock().set_run_stage_context_at(stage_id, tokens, window, compact);
                }
                (Some(stage_id), None) => {
                    let _ = self.db.lock().clear_run_stage_context(stage_id);
                }
                _ => {}
            }
        } else if event == crate::claude_plan::PLAN_EVENT {
            // The Claude plan snapshot (detached workers included: the app
            // reads it back from `app_meta`). Never breaks the run.
            let windows = crate::claude_plan::windows_from_payload(&payload);
            let now = chrono::Utc::now().to_rfc3339();
            let _ = crate::claude_plan::record(&self.db.lock(), &windows, &now);
        } else if event == crate::claude_login::LOGIN_EVENT {
            match payload.get("expiresAt") {
                Some(Value::Null) => {
                    let _ = crate::claude_login::clear(&self.db.lock());
                }
                Some(v) => {
                    if let Some(expires_at) = v.as_i64() {
                        let now = chrono::Utc::now().to_rfc3339();
                        let _ = crate::claude_login::record(&self.db.lock(), expires_at, &now);
                    }
                }
                None => {}
            }
        }
        self.inner.emit(event, payload);
    }
}
