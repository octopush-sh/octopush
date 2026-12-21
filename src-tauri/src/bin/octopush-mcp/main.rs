//! `octopush-mcp` — a Model Context Protocol server for Octopush.
//!
//! Speaks JSON-RPC 2.0 over stdio (the transport Claude Code and other MCP
//! clients launch). It exposes a read-and-author slice of Octopush: list and
//! inspect pipelines / projects / workspaces / runs, author DIRECT-mode
//! pipeline templates, stage runs in `draft`, and create workspaces. It drives
//! the same local SQLite store the desktop app uses, so it works whether or
//! not the app is running. It never executes runs or spends tokens. Its only
//! writes outside the database come with `create_workspace`: the worktree
//! itself and, when the Claude Code hooks setting is on (#287), one line in
//! the repo's shared `info/exclude` and `<worktree>/.claude/settings.local.json`.
//!
//! Run as `octopush-mcp hook [--kind <signal>] --octopush-hook` (what those
//! hooks call), it is not an MCP server: it reads one hook payload from stdin,
//! queues one `hook_signals` row in the database and exits.
//!
//! Run as `octopush-mcp barrier <program> <real path> <shims folder> <workspace> <args…>` (what the PATH
//! shims of a workspace whose mission ships nothing call, #1275), it is not
//! an MCP server either: it reads the call with the ship-nothing check and
//! either refuses it or becomes the real program (`ship_barrier::shim_main`).
//! It never opens the database or reads stdin, which is the program's.
//!
//! Run as `octopush-mcp boundary-lookup <service>…` (the first-build
//! boundary's dialog probe, #1349), it looks each system service up and
//! prints the kernel's answer (`orchestrator::boundary::lookup_main`). It
//! never opens the database or reads stdin.
//!
//! Run as `octopush-mcp guard` (a Claude Code stage's `PreToolUse` hook in a
//! mission that ships nothing), it reads one hook payload from stdin and
//! prints a refusal or nothing (`ship_guard::guard_main`). It never opens the
//! database.
//!
//! Started as `octopush-mcp --report-markers <file>` (begin on arrival's
//! verification script, #1833), it writes whether it saw
//! `OCTOPUSH_TERMINAL_ID` and `OCTOPUSH_AGENT` (a yes or no each, never a
//! value) to that file, then serves as usual.
//!
//! The loop is deliberately synchronous: stdio MCP is one JSON object per line,
//! and a single rusqlite connection is neither needed on multiple threads nor
//! `Sync`, so a plain read→handle→write loop is the simplest correct design.

mod protocol;
mod tools;

use std::io::{self, BufRead, Write};

use octopush_lib::db::Db;
use parking_lot::Mutex;
use serde_json::Value;

fn main() {
    // `octopush-mcp barrier …`: a PATH shim's call (#1275), before anything
    // else runs.
    if std::env::args_os().nth(1).is_some_and(|a| a == octopush_lib::ship_barrier::HELPER_MODE) {
        std::process::exit(octopush_lib::ship_barrier::shim_main(std::env::args_os().skip(2).collect()));
    }
    // `octopush-mcp guard`: a Claude Code stage's PreToolUse hook in a
    // mission that ships nothing (#1275).
    if std::env::args_os().nth(1).is_some_and(|a| a == octopush_lib::ship_guard::HELPER_MODE) {
        std::process::exit(octopush_lib::ship_guard::guard_main(std::env::args_os().skip(2).collect()));
    }
    // `octopush-mcp boundary-lookup <service>…`: the first-build boundary's
    // dialog probe (#1349).
    if std::env::args_os().nth(1).is_some_and(|a| a == octopush_lib::orchestrator::boundary::LOOKUP_MODE) {
        std::process::exit(octopush_lib::orchestrator::boundary::lookup_main(std::env::args_os().skip(2).collect()));
    }
    // `octopush-mcp hook --octopush-hook`: what the Claude Code hooks Octopush
    // installs in a worktree run (#287) — one payload on stdin, one queued
    // signal, never an error that could reach Claude.
    if std::env::args().nth(1).as_deref() == Some("hook") {
        run_hook();
        return;
    }
    // `octopush-mcp --report-markers <file>`: begin on arrival's slice 1
    // (#1833) observes whether Claude Code passes its environment on to the
    // stdio servers it starts. Notes which markers this process saw, then
    // serves as usual.
    if std::env::args_os().nth(1).is_some_and(|a| a == octopush_lib::handoff_begin::REPORT_MARKERS_FLAG) {
        if let Some(path) = std::env::args_os().nth(2) {
            octopush_lib::handoff_begin::write_marker_report(std::path::Path::new(&path));
        }
    }

    // Open the store once. A failure here is fatal and worth surfacing on
    // stderr (stdout is reserved for protocol frames). Wrapped in a Mutex so
    // workspace creation can lock per-operation (and never across its git
    // checkout); the loop is single-threaded so it's otherwise uncontended.
    let db = match Db::open(&Db::default_path()) {
        Ok(db) => Mutex::new(db),
        Err(e) => {
            eprintln!("octopush-mcp: failed to open the Octopush database: {e}");
            std::process::exit(1);
        }
    };

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                eprintln!("octopush-mcp: stdin read error: {e}");
                break;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        if let Some(response) = handle_message(&db, &line) {
            // One compact JSON object per line — the stdio framing contract.
            if let Ok(text) = serde_json::to_string(&response) {
                if writeln!(out, "{text}").is_err() || out.flush().is_err() {
                    break; // client closed the pipe
                }
            }
        }
    }
}

/// The hook mode: always exits 0 and prints nothing (Claude Code adds a
/// `SessionStart` hook's stdout to the conversation; the installed command
/// discards it as well). Outside an Octopush terminal (no terminal id, e.g. a
/// Direct stage's `claude -p`) it records nothing. Skips migrations: only an
/// app that already created `hook_signals` installs it.
fn run_hook() {
    use std::io::Read;
    use octopush_lib::agent_adapter::ENTRYPOINT_ENV;
    use octopush_lib::claude_hooks::{hook_kind, record_hook_at, MAX_PAYLOAD, TERMINAL_ENV};
    // When the hook fired, noted before anything that can wait (stdin, the
    // database): rows are queued in the order they are written, and this is
    // what orders a session's start against its end.
    let fired = chrono::Utc::now();
    let mut payload = String::new();
    let _ = io::stdin().lock().take(MAX_PAYLOAD).read_to_string(&mut payload);
    let Ok(terminal) = std::env::var(TERMINAL_ENV) else { return };
    // How Claude Code says the session was started: print mode and the SDKs
    // are never the terminal's own session.
    let entrypoint = std::env::var(ENTRYPOINT_ENV).ok();
    let args: Vec<String> = std::env::args().collect();
    if let Ok(db) = Db::open_without_migrations(&Db::default_path()) {
        record_hook_at(&db, Some(&terminal), hook_kind(&args), entrypoint.as_deref(), &payload, fired);
    }
}

/// Parse and route one incoming line. Returns `Some(response)` for requests
/// (messages with an `id`) and `None` for notifications.
fn handle_message(db: &Mutex<Db>, line: &str) -> Option<Value> {
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => {
            // Can't recover an id from unparseable input — reply with a null-id
            // parse error per JSON-RPC.
            return Some(protocol::error(Value::Null, protocol::PARSE_ERROR, format!("parse error: {e}")));
        }
    };

    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let id = msg.get("id").cloned();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);

    // Notifications carry no id; we act on them but never respond.
    let Some(id) = id else {
        // The only notification we care about is `initialized`; others are no-ops.
        return None;
    };

    let result = match method {
        "initialize" => {
            let client_proto = params
                .get("protocolVersion")
                .and_then(Value::as_str);
            Ok(protocol::initialize_result(client_proto))
        }
        "ping" => Ok(serde_json::json!({})),
        "tools/list" => Ok(tools::tool_definitions()),
        "tools/call" => handle_tools_call(db, &params),
        other => Err((
            protocol::METHOD_NOT_FOUND,
            format!("method not found: {other}"),
        )),
    };

    Some(match result {
        Ok(value) => protocol::success(id, value),
        Err((code, message)) => protocol::error(id, code, message),
    })
}

/// `tools/call`: validate the envelope, then dispatch. Tool-level failures come
/// back as a successful response whose result has `isError: true` (the MCP
/// convention) so the model can read and recover from them.
fn handle_tools_call(db: &Mutex<Db>, params: &Value) -> Result<Value, (i64, String)> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or((protocol::INVALID_PARAMS, "tools/call requires a tool 'name'".to_string()))?;
    let args = params.get("arguments").cloned().unwrap_or(serde_json::json!({}));
    Ok(tools::call_tool(db, name, &args))
}
