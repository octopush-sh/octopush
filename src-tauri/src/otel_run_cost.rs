//! Run cost from Claude Code's own OpenTelemetry events (#1304): the wiring
//! around `otel_receiver`.
//!
//! Opt-in (Settings › Usage, [`crate::settings::run_cost_telemetry`], off by
//! default). While it is off nothing here runs: no listener, no variable in
//! any terminal. While it is on:
//!
//! - A Run terminal Octopush opens ([`run_terminal_env`]) gets Claude Code's
//!   documented telemetry variables ([`telemetry_env`]), pointed at the
//!   receiver, which starts on the first such terminal. It doesn't get them
//!   when the user has telemetry of their own ([`own_telemetry`]): any
//!   `OTEL_*` variable or `CLAUDE_CODE_ENABLE_TELEMETRY` in the app's or the
//!   login shell's environment, in the `env` of Claude Code's user settings
//!   or of a managed source, or an `otelHeadersHelper`. Their collector is
//!   never redirected. A repository's own `.claude/settings.json` can't set
//!   exporter variables (Claude Code ignores them there), so it isn't read.
//! - Each `api_request` event the receiver reads is booked ([`record_usage`])
//!   as one RUN ledger row, priced with Octopush's own table: a model without
//!   a price is booked unpriced, a fast-mode request at the fast rate or
//!   unpriced. The row is keyed `cc:<request id>`, the key the transcript
//!   ingester (`transcripts.rs`) books the same request under, so whichever
//!   source sees a request first writes its row and the other adds nothing.
//!   Its source is `cc:<session id>` like a transcript row's, and it is
//!   attributed to the terminal's workspace. An event naming a terminal this
//!   database doesn't have is dropped.
//! - Once a terminal's events arrive, the PTY `Total cost:` scrape stops for
//!   that terminal (`otel_seen:<terminal id>`, read by
//!   `TokenEngine::scan_and_record`), and any row it scraped from the first
//!   event on is removed.
//!
//! Turning the setting off stops the receiver at once ([`stop_receiver`]).
//! Terminals opened while it was on keep their variables; their exports then
//! find nothing listening and their Run cost comes from the transcripts, as
//! before. The receiver prefers the port it used last (`app_meta`
//! [`PORT_META`]), so a terminal that outlived an app restart reaches this
//! receiver and is refused for its old token.

use crate::db::{Db, SpendEvent};
use crate::otel_receiver::{Receiver, Sink, UsageEvent, TERMINAL_ATTRIBUTE, TOKEN_HEADER};
use crate::token_engine::{prices_at_speed, prices_for, request_cost_split, ModelPrices};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

/// `app_meta` key holding the port the receiver last listened on.
pub const PORT_META: &str = "otel_receiver_port";

/// Where the user's own telemetry configuration was found.
pub const SOURCE_SHELL: &str = "your shell environment";
pub const SOURCE_USER_SETTINGS: &str = "Claude Code's user settings";
pub const SOURCE_MANAGED: &str = "Claude Code's managed settings";

/// The user's own Claude Code telemetry configuration, found first: the
/// variable (or setting) and where it is set.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnTelemetry {
    pub key: String,
    pub source: String,
}

/// What Settings › Usage shows for the toggle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCostTelemetryStatus {
    /// The saved setting.
    pub enabled: bool,
    /// The user's own telemetry configuration, when there is one: Run
    /// terminals then get nothing, whatever the setting says.
    pub own_config: Option<OwnTelemetry>,
    /// Whether the receiver is listening now.
    pub listening: bool,
}

/// An environment variable that configures Claude Code's telemetry.
pub fn is_telemetry_key(key: &str) -> bool {
    key.starts_with("OTEL_") || key == "CLAUDE_CODE_ENABLE_TELEMETRY"
}

/// The first telemetry key a Claude Code settings document sets: in its
/// `env` block, else its `otelHeadersHelper`.
fn settings_telemetry_key(doc: &Value) -> Option<String> {
    let in_env = doc
        .get("env")
        .and_then(Value::as_object)
        .and_then(|env| env.keys().filter(|k| is_telemetry_key(k)).min().cloned());
    in_env.or_else(|| doc.get("otelHeadersHelper").map(|_| "otelHeadersHelper".to_string()))
}

/// The user's own telemetry configuration, if any: the first telemetry
/// variable in `env_keys` (the app's and the login shell's environment),
/// else in `user_settings` (Claude Code's `settings.json`), else in a
/// `managed` source. Pure.
pub fn own_telemetry<'a>(
    env_keys: impl IntoIterator<Item = &'a str>,
    user_settings: Option<&Value>,
    managed: &[Value],
) -> Option<OwnTelemetry> {
    let found = |key: String, source: &str| Some(OwnTelemetry { key, source: source.to_string() });
    if let Some(key) = env_keys.into_iter().filter(|k| is_telemetry_key(k)).min() {
        return found(key.to_string(), SOURCE_SHELL);
    }
    if let Some(key) = user_settings.and_then(settings_telemetry_key) {
        return found(key, SOURCE_USER_SETTINGS);
    }
    managed.iter().find_map(settings_telemetry_key).and_then(|key| found(key, SOURCE_MANAGED))
}

/// Claude Code's user settings file: `$CLAUDE_CONFIG_DIR/settings.json`
/// when that is an absolute path, else `~/.claude/settings.json`.
fn user_settings_path() -> Option<std::path::PathBuf> {
    let config = crate::orchestrator::cli_runner::stage_env_value("CLAUDE_CONFIG_DIR").filter(|d| d.starts_with('/'));
    match config {
        Some(dir) => Some(std::path::PathBuf::from(dir).join("settings.json")),
        None => dirs::home_dir().map(|h| h.join(".claude").join("settings.json")),
    }
}

/// [`own_telemetry`] on this Mac, read fresh. Blocking: it may read the
/// configuration profile through `plutil`.
pub fn current_own_telemetry() -> Option<OwnTelemetry> {
    let mut keys: Vec<String> = std::env::vars_os().filter_map(|(k, _)| k.into_string().ok()).collect();
    keys.extend(crate::orchestrator::cli_runner::login_shell_env().iter().map(|(k, _)| k.clone()));
    let user = user_settings_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let managed = crate::agent_adapter::managed_settings_sources();
    own_telemetry(keys.iter().map(String::as_str), user.as_ref(), &managed)
}

/// A terminal id that can go into `OTEL_RESOURCE_ATTRIBUTES` as it is:
/// ASCII letters, digits, `-`, `_` and `.` (no percent-encoding needed).
fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// The variables that send a Claude Code process's events to the receiver
/// at `endpoint` with `token`, naming the Run terminal `terminal_id`. Only
/// the logs signal is configured (no metrics, no traces), through its own
/// `_LOGS_` variables. Empty for a terminal id that can't be carried as is.
/// Pure.
pub fn telemetry_env(endpoint: &str, token: &str, terminal_id: &str) -> Vec<(String, String)> {
    if !plain_id(terminal_id) {
        return Vec::new();
    }
    [
        ("CLAUDE_CODE_ENABLE_TELEMETRY", "1".to_string()),
        ("OTEL_LOGS_EXPORTER", "otlp".to_string()),
        ("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", "http/json".to_string()),
        ("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", endpoint.to_string()),
        ("OTEL_EXPORTER_OTLP_LOGS_HEADERS", format!("{TOKEN_HEADER}={token}")),
        ("OTEL_RESOURCE_ATTRIBUTES", format!("{TERMINAL_ATTRIBUTE}={terminal_id}")),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v))
    .collect()
}

/// The receiver while the setting is on and a Run terminal has needed it.
/// Taken before the DB lock, never after it.
static RECEIVER: std::sync::Mutex<Option<Receiver>> = std::sync::Mutex::new(None);

fn receiver_slot() -> std::sync::MutexGuard<'static, Option<Receiver>> {
    RECEIVER.lock().unwrap_or_else(|e| e.into_inner())
}

/// The receiver's endpoint and token, starting it if it isn't running.
/// `None` when it can't start (logged; the terminal then opens without
/// telemetry).
fn ensure_receiver(db: &Arc<Mutex<Db>>) -> Option<(String, String)> {
    let mut slot = receiver_slot();
    if let Some(rx) = slot.as_ref() {
        return Some((rx.endpoint(), rx.token().to_string()));
    }
    let preferred = db.lock().meta_get(PORT_META).ok().flatten().and_then(|p| p.parse::<u16>().ok());
    let sink_db = Arc::clone(db);
    let sink: Sink = Arc::new(move |events: Vec<UsageEvent>| {
        record_usage(&sink_db, events);
    });
    match Receiver::start(preferred, sink) {
        Ok(rx) => {
            let _ = db.lock().meta_set(PORT_META, &rx.port().to_string());
            let out = (rx.endpoint(), rx.token().to_string());
            *slot = Some(rx);
            Some(out)
        }
        Err(e) => {
            tracing::warn!(error = %e, "the Run-cost telemetry receiver didn't start");
            None
        }
    }
}

/// Stop the receiver, if it runs, and free its port.
pub fn stop_receiver() {
    let stopped = receiver_slot().take();
    drop(stopped);
}

/// Whether the receiver is listening.
pub fn listening() -> bool {
    receiver_slot().is_some()
}

/// The toggle's state, read fresh. Blocking (see [`current_own_telemetry`]).
pub fn status() -> RunCostTelemetryStatus {
    RunCostTelemetryStatus {
        enabled: crate::settings::run_cost_telemetry(),
        own_config: current_own_telemetry(),
        listening: listening(),
    }
}

/// The telemetry variables for the Run terminal `terminal_id` Octopush is
/// about to open: empty while the setting is off, when the user has
/// telemetry of their own, or when the receiver can't start.
pub fn run_terminal_env(db: &Arc<Mutex<Db>>, terminal_id: &str) -> HashMap<String, String> {
    if !crate::settings::run_cost_telemetry() {
        return HashMap::new();
    }
    run_terminal_env_with(db, terminal_id, current_own_telemetry().as_ref())
}

/// [`run_terminal_env`] with the setting on and the user's own telemetry
/// (`own`) already looked up.
fn run_terminal_env_with(db: &Arc<Mutex<Db>>, terminal_id: &str, own: Option<&OwnTelemetry>) -> HashMap<String, String> {
    if own.is_some() || !plain_id(terminal_id) {
        return HashMap::new();
    }
    let Some((endpoint, token)) = ensure_receiver(db) else { return HashMap::new() };
    telemetry_env(&endpoint, &token, terminal_id).into_iter().collect()
}

/// `app_meta` key set once a terminal's telemetry has been booked.
pub fn seen_key(terminal_id: &str) -> String {
    format!("otel_seen:{terminal_id}")
}

/// Book the usage the receiver read: one RUN row per request not already in
/// the ledger (see the module docs). Returns the rows added. A row that
/// can't be written is skipped and logged without its content.
pub fn record_usage(db: &Mutex<Db>, events: Vec<UsageEvent>) -> usize {
    // Price before taking the DB lock: `prices_for` reads the catalog.
    let mut prices: HashMap<String, Option<ModelPrices>> = HashMap::new();
    let now = chrono::Utc::now().to_rfc3339();
    let priced: Vec<(UsageEvent, f64, &'static str)> = events
        .into_iter()
        .map(|e| {
            let base = *prices.entry(e.model.clone()).or_insert_with(|| prices_for(&e.model));
            // A fast-mode request costs the fast rate, or is unpriced on a
            // model fast mode doesn't support; never the standard rate.
            match prices_at_speed(&e.model, base, e.speed.as_deref()) {
                Some(p) => {
                    let cost = request_cost_split(
                        &e.model,
                        p,
                        e.input_tokens,
                        e.output_tokens,
                        e.cache_read_tokens,
                        e.cache_creation_tokens,
                        e.cache_creation_1h_tokens,
                    );
                    (e, cost, "computed")
                }
                None => (e, 0.0, "unpriced"),
            }
        })
        .collect();
    let db = db.lock();
    let mut booked = 0usize;
    for (e, cost, basis) in priced {
        let Some(terminal) = e.terminal_id.clone() else { continue };
        match book_one(&db, &e, &terminal, cost, basis, &now) {
            Ok(true) => booked += 1,
            Ok(false) => {}
            Err(err) => tracing::warn!(error = %err, "a Run-cost telemetry row wasn't written"),
        }
    }
    booked
}

/// Write one priced event of Run terminal `terminal`; whether a row was added.
fn book_one(db: &Db, e: &UsageEvent, terminal: &str, cost: f64, basis: &str, now: &str) -> crate::error::AppResult<bool> {
    let Some(workspace) = db.workspace_for_terminal(terminal)? else { return Ok(false) };
    let project = db.get_workspace(&workspace)?.map(|w| w.project_id);
    let ts = e.ts_utc.clone().unwrap_or_else(|| now.to_string());
    let seen = seen_key(terminal);
    if db.meta_get(&seen)?.is_none() {
        // The scrape stops for this terminal from now on; what it booked
        // from this request on is this stream's to count.
        db.meta_set(&seen, "1")?;
        db.delete_scraped_run_spend(&[terminal.to_string()], &ts)?;
    }
    let mission_id = db.mission_for_workspace_at(&workspace, &ts)?;
    let row = SpendEvent {
        ts_utc: ts,
        surface: "run".into(),
        project_id: project,
        workspace_id: Some(workspace.clone()),
        mission_id,
        source_id: Some(match &e.session_id {
            Some(session) => format!("cc:{session}"),
            None => terminal.to_string(),
        }),
        attempt: 1,
        model_raw: e.model.clone(),
        model: e.model.clone(),
        input_tokens: e.input_tokens as i64,
        output_tokens: e.output_tokens as i64,
        cache_read_tokens: e.cache_read_tokens as i64,
        cache_creation_tokens: e.cache_creation_tokens as i64,
        provider_cost_usd: None,
        computed_cost_usd: Some(cost),
        cost_usd: cost,
        cost_basis: basis.to_string(),
        idempotency_key: Some(format!("cc:{}", e.request_id)),
        thread_id: None,
        origin: None,
        speed: e.speed.clone(),
        inference_geo: None,
    };
    let added = db.insert_spend_event_if_new(&row)?;
    if added {
        let _ = db.record_activity(&workspace, "run", "telemetry");
    }
    Ok(added)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};

    fn keys(list: &[&'static str]) -> Vec<&'static str> {
        list.to_vec()
    }

    #[test]
    fn telemetry_keys_are_the_otel_family_and_claude_codes_switch() {
        for k in ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_LOGS_EXPORTER", "OTEL_RESOURCE_ATTRIBUTES", "CLAUDE_CODE_ENABLE_TELEMETRY"] {
            assert!(is_telemetry_key(k), "{k}");
        }
        for k in ["PATH", "OTELX", "otel_logs_exporter", "CLAUDE_CODE_ENABLE_TELEMETRY_X", "DISABLE_TELEMETRY"] {
            assert!(!is_telemetry_key(k), "{k}");
        }
    }

    #[test]
    fn a_user_with_telemetry_of_their_own_is_left_alone() {
        assert_eq!(own_telemetry(keys(&["PATH", "HOME"]), None, &[]), None, "nothing of theirs: inject");
        let shell = own_telemetry(keys(&["PATH", "OTEL_EXPORTER_OTLP_ENDPOINT", "CLAUDE_CODE_ENABLE_TELEMETRY"]), None, &[]);
        assert_eq!(shell, Some(OwnTelemetry { key: "CLAUDE_CODE_ENABLE_TELEMETRY".into(), source: SOURCE_SHELL.into() }));
        // Turned off on purpose is still theirs.
        let user = json!({"env": {"CLAUDE_CODE_ENABLE_TELEMETRY": "0", "FOO": "1"}});
        assert_eq!(
            own_telemetry(keys(&["PATH"]), Some(&user), &[]),
            Some(OwnTelemetry { key: "CLAUDE_CODE_ENABLE_TELEMETRY".into(), source: SOURCE_USER_SETTINGS.into() })
        );
        let helper = json!({"otelHeadersHelper": "/usr/local/bin/otel-headers"});
        assert_eq!(own_telemetry(keys(&[]), Some(&helper), &[]).map(|o| o.key), Some("otelHeadersHelper".into()));
        let managed = vec![json!({"permissions": {}}), json!({"env": {"OTEL_EXPORTER_OTLP_ENDPOINT": "https://collector.example"}})];
        assert_eq!(
            own_telemetry(keys(&[]), Some(&json!({"env": {"FOO": "1"}})), &managed),
            Some(OwnTelemetry { key: "OTEL_EXPORTER_OTLP_ENDPOINT".into(), source: SOURCE_MANAGED.into() })
        );
        // The shell is named first when several places set one.
        assert_eq!(own_telemetry(keys(&["OTEL_SERVICE_NAME"]), Some(&user), &managed).map(|o| o.source), Some(SOURCE_SHELL.to_string()));
        // Settings without an env block, or with one that sets nothing of the kind.
        assert_eq!(own_telemetry(keys(&[]), Some(&json!({"env": "x"})), &[json!([1, 2])]), None);
    }

    #[test]
    fn a_run_terminal_gets_the_logs_signal_only_pointed_at_the_receiver() {
        let env: HashMap<String, String> = telemetry_env("http://127.0.0.1:4318/v1/logs", "abc123", "term-1").into_iter().collect();
        assert_eq!(env.len(), 6);
        assert_eq!(env["CLAUDE_CODE_ENABLE_TELEMETRY"], "1");
        assert_eq!(env["OTEL_LOGS_EXPORTER"], "otlp");
        assert_eq!(env["OTEL_EXPORTER_OTLP_LOGS_PROTOCOL"], "http/json");
        assert_eq!(env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"], "http://127.0.0.1:4318/v1/logs");
        assert_eq!(env["OTEL_EXPORTER_OTLP_LOGS_HEADERS"], format!("{TOKEN_HEADER}=abc123"));
        assert_eq!(env["OTEL_RESOURCE_ATTRIBUTES"], format!("{TERMINAL_ATTRIBUTE}=term-1"));
        for k in ["OTEL_METRICS_EXPORTER", "OTEL_TRACES_EXPORTER", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_LOG_USER_PROMPTS"] {
            assert!(!env.contains_key(k), "{k} is never set");
        }
        // Every injected key is one the user-config check recognises, so a
        // terminal's own variables can never pass for the user's.
        assert!(env.keys().all(|k| is_telemetry_key(k)));
        assert!(telemetry_env("http://127.0.0.1:1/v1/logs", "t", "a,b=c").is_empty(), "an id that needs encoding gets nothing");
        assert!(telemetry_env("http://127.0.0.1:1/v1/logs", "t", "").is_empty());
    }

    #[test]
    fn with_the_setting_off_a_terminal_gets_nothing_and_nothing_listens() {
        // Tests read the setting as off unless they point it at a file.
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Arc::new(Mutex::new(Db::open(file.path()).unwrap()));
        assert!(run_terminal_env(&db, "term-1").is_empty());
        assert!(db.lock().meta_get(PORT_META).unwrap().is_none(), "no receiver was started");
    }

    fn seeded() -> (tempfile::NamedTempFile, Mutex<Db>) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(file.path()).unwrap();
        db.insert_project("proj-1", "Sample", "/tmp/sample-project").unwrap();
        db.insert_workspace("ws-1", "proj-1", "ws", "", "main", None, "", None).unwrap();
        db.create_terminal("term-1", "ws-1", "Main", 0, chrono::Utc::now().timestamp()).unwrap();
        (file, Mutex::new(db))
    }

    fn event(request_id: &str, model: &str) -> UsageEvent {
        UsageEvent {
            terminal_id: Some("term-1".into()),
            session_id: Some("sess-1".into()),
            request_id: request_id.into(),
            ts_utc: Some(chrono::Utc::now().to_rfc3339()),
            model: model.into(),
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_tokens: 5000,
            cache_creation_tokens: 300,
            cache_creation_1h_tokens: 100,
            speed: None,
        }
    }

    type Row = (String, Option<String>, Option<String>, String, f64, String, i64);

    fn rows(db: &Mutex<Db>) -> Vec<Row> {
        let db = db.lock();
        let mut stmt = db
            .conn_ref()
            .prepare(
                "SELECT idempotency_key, source_id, workspace_id, model, cost_usd, cost_basis, input_tokens
                 FROM spend_events WHERE surface = 'run' ORDER BY id",
            )
            .unwrap();
        let out = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
            .unwrap()
            .collect::<Result<Vec<Row>, _>>()
            .unwrap();
        out
    }

    #[test]
    fn a_run_terminal_is_wired_to_the_receiver_unless_the_user_has_telemetry_and_its_export_is_booked() {
        // The only test that starts the shared receiver.
        let (_file, db) = seeded();
        let db = Arc::new(db);
        let theirs = OwnTelemetry { key: "OTEL_EXPORTER_OTLP_ENDPOINT".into(), source: SOURCE_SHELL.into() };
        assert!(run_terminal_env_with(&db, "term-1", Some(&theirs)).is_empty());
        assert!(!listening(), "their collector is left alone, and nothing listens");

        let env = run_terminal_env_with(&db, "term-1", None);
        assert!(listening());
        let port: u16 = db.lock().meta_get(PORT_META).unwrap().unwrap().parse().unwrap();
        let endpoint = env["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"].clone();
        assert_eq!(endpoint, format!("http://127.0.0.1:{port}/v1/logs"));
        let token = env["OTEL_EXPORTER_OTLP_LOGS_HEADERS"].strip_prefix(&format!("{TOKEN_HEADER}=")).unwrap().to_string();
        assert_eq!(token.len(), 64);
        assert_eq!(run_terminal_env_with(&db, "term-2", None)["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"], endpoint, "one receiver for every terminal");

        // Claude Code's export, sent where the terminal's variables say, is booked.
        let body = json!({"resourceLogs": [{
            "resource": {"attributes": [{"key": TERMINAL_ATTRIBUTE, "value": {"stringValue": "term-1"}}]},
            "scopeLogs": [{"logRecords": [{"attributes": [
                {"key": "event.name", "value": {"stringValue": "api_request"}},
                {"key": "session.id", "value": {"stringValue": "sess-9"}},
                {"key": "model", "value": {"stringValue": "claude-sonnet-5"}},
                {"key": "request_id", "value": {"stringValue": "req_e2e"}},
                {"key": "input_tokens", "value": {"stringValue": "10"}},
                {"key": "output_tokens", "value": {"stringValue": "5"}}
            ]}]}]
        }]})
        .to_string();
        let mut conn = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        conn.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
        write!(
            conn,
            "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{TOKEN_HEADER}: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
        let mut answer = String::new();
        let _ = conn.read_to_string(&mut answer);
        assert!(answer.starts_with("HTTP/1.1 200 "), "{answer}");
        let mut booked = Vec::new();
        for _ in 0..200 {
            booked = rows(&db);
            if !booked.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(booked.len(), 1);
        assert_eq!(booked[0].0, "cc:req_e2e");
        assert_eq!((booked[0].1.as_deref(), booked[0].2.as_deref()), (Some("cc:sess-9"), Some("ws-1")));

        stop_receiver();
        assert!(!listening(), "turning the setting off stops it");
    }

    #[test]
    fn a_request_is_booked_once_under_the_transcripts_key_and_routed_to_its_terminal() {
        let (_file, db) = seeded();
        assert_eq!(record_usage(&db, vec![event("req_1", "claude-sonnet-5")]), 1);
        // The exporter retrying, or the transcript's row for the same
        // request, adds nothing.
        assert_eq!(record_usage(&db, vec![event("req_1", "claude-sonnet-5")]), 0);
        let got = rows(&db);
        assert_eq!(got.len(), 1);
        let (key, source, workspace, model, cost, basis, input) = &got[0];
        assert_eq!(key, "cc:req_1");
        assert_eq!(source.as_deref(), Some("cc:sess-1"), "the transcripts' source for the session");
        assert_eq!(workspace.as_deref(), Some("ws-1"));
        assert_eq!((model.as_str(), *input), ("claude-sonnet-5", 1000));
        let want = request_cost_split("claude-sonnet-5", prices_for("claude-sonnet-5").unwrap(), 1000, 200, 5000, 300, 100);
        assert!((cost - want).abs() < 1e-12 && *cost > 0.0, "priced with Octopush's table: {cost} vs {want}");
        assert_eq!(basis, "computed");
        assert!(db.lock().meta_get(&seen_key("term-1")).unwrap().is_some(), "the scrape now skips term-1");
    }

    #[test]
    fn an_unknown_model_or_unpriceable_speed_is_unpriced_never_free() {
        let (_file, db) = seeded();
        let mut fast = event("req_fast", "sample-local-model");
        fast.speed = Some("fast".into());
        record_usage(&db, vec![event("req_unknown", "sample-local-model"), fast]);
        let got = rows(&db);
        assert_eq!(got.len(), 2);
        for (_, _, _, _, cost, basis, _) in &got {
            assert_eq!((*cost, basis.as_str()), (0.0, "unpriced"));
        }
    }

    #[test]
    fn an_event_from_an_unknown_terminal_or_without_one_is_dropped() {
        let (_file, db) = seeded();
        let mut stranger = event("req_x", "claude-sonnet-5");
        stranger.terminal_id = Some("term-elsewhere".into());
        let mut unnamed = event("req_y", "claude-sonnet-5");
        unnamed.terminal_id = None;
        assert_eq!(record_usage(&db, vec![stranger, unnamed]), 0);
        assert!(rows(&db).is_empty());
        assert!(db.lock().meta_get(&seen_key("term-elsewhere")).unwrap().is_none());
    }

    #[test]
    fn without_a_session_the_row_names_the_terminal() {
        let (_file, db) = seeded();
        let mut e = event("req_2", "claude-sonnet-5");
        e.session_id = None;
        e.ts_utc = None;
        record_usage(&db, vec![e]);
        assert_eq!(rows(&db)[0].1.as_deref(), Some("term-1"));
    }

    #[test]
    fn the_first_event_of_a_terminal_replaces_what_the_scrape_booked_since() {
        let (_file, db) = seeded();
        {
            let db = db.lock();
            let scraped = |ts: &str| crate::token_engine::TokenEvent {
                id: None,
                session_id: "term-1".into(),
                timestamp: ts.into(),
                input_tokens: 10,
                output_tokens: 1,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                model: "unknown".into(),
                cost_usd: 1.0,
            };
            db.record_token_spend(&scraped("2026-12-09T09:00:00+00:00"), "run").unwrap();
            db.record_token_spend(&scraped("2026-12-09T10:30:00+00:00"), "run").unwrap();
        }
        let mut e = event("req_3", "claude-sonnet-5");
        e.ts_utc = Some("2026-12-09T10:00:00+00:00".into());
        record_usage(&db, vec![e]);
        let keys: Vec<Option<String>> = {
            let db = db.lock();
            let mut stmt = db.conn_ref().prepare("SELECT idempotency_key FROM spend_events WHERE surface = 'run' ORDER BY ts_utc").unwrap();
            let out = stmt.query_map([], |r| r.get(0)).unwrap().collect::<Result<Vec<Option<String>>, _>>().unwrap();
            out
        };
        assert_eq!(keys, vec![None, Some("cc:req_3".to_string())], "the earlier scrape stays, the later one goes");
    }
}
