//! Wire types for the PTY daemon JSON-over-socket protocol.
//!
//! Each message is a single JSON object terminated by a newline (`\n`).
//! Requests come from the client; responses and events flow from the daemon.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Wire-protocol version of the daemon. Bump this ONLY when the
/// JSON-over-socket protocol — or daemon behavior the app relies on — changes
/// incompatibly. The app keeps a running daemon whose protocol matches even
/// across Octopush *version* bumps, so live PTY sessions survive compatible
/// updates (and the daemon is only force-replaced on a protocol break).
///
/// MUST stay in sync with `EXPECTED_PROTOCOL_VERSION` in `src/pty_daemon.rs`.
///
/// v2: added the `remove` request (delete a session and release its fds);
///     exited sessions now release their PTY fds and log handle eagerly.
pub const DAEMON_PROTOCOL_VERSION: u32 = 2;

/// What this daemon does beyond its protocol version, reported by `version`.
/// Additions that keep the protocol compatible are named here, so an app
/// talking to a daemon left running from an older build (it is reused while
/// the protocol matches) can tell, when it attaches, what to expect.
///
/// - `foreground_job`: `Event::Foreground` carries `job`.
/// - `replay_done`: every `attach` ends its replay with `Event::ReplayDone`.
///   Daemons have sent it since before this list existed; it is named so the
///   app can rely on it (#1739).
pub const DAEMON_FEATURES: &[&str] = &["foreground_job", "replay_done"];

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/// Top-level request envelope.  The `method` field selects which variant is
/// active; the remaining fields are the params.
///
/// `reqid` is an optional monotonic u64 set by the client. The daemon echoes
/// it back in the corresponding `Response` so the client can match async
/// responses to their originating call.  Backward-compatible: missing → `None`.
#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    /// Optional request correlation id — echoed back in the `Response`.
    #[serde(default)]
    pub reqid: Option<u64>,
    /// The actual request payload, selected by the `method` tag.
    #[serde(flatten)]
    pub payload: RequestPayload,
}

/// Inner payload of a [`Request`], tagged by `method`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "method", rename_all = "snake_case")]
pub enum RequestPayload {
    ListTerminals,
    Spawn(SpawnParams),
    Attach(AttachParams),
    Detach(DetachParams),
    Write(WriteParams),
    Resize(ResizeParams),
    Kill(KillParams),
    /// Permanently delete a session: kill the shell if running, drop the
    /// session from the registry (releasing its PTY fds + log handle) and
    /// delete its scrollback log from disk. Sent when the user deletes a
    /// terminal — unlike `kill`, the session cannot be reattached afterwards.
    Remove(RemoveParams),
    Shutdown,
    /// Compile-time version of the daemon binary. Clients use this to
    /// detect a stale daemon left over from an older Octopush bundle
    /// (the PID file lockout would otherwise keep them connected to it).
    Version,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SpawnParams {
    pub id: String,
    pub cwd: String,
    #[serde(default)]
    pub env: HashMap<String, String>,
    pub shell: Option<String>,
    pub rows: u16,
    pub cols: u16,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AttachParams {
    pub id: String,
    /// If set, replay all buffered chunks with seq >= since_seq before live data.
    pub since_seq: Option<u64>,
    /// Never replay the disk log: when the ring no longer reaches back to
    /// `since_seq`, replay what it holds. The app's re-attach after a
    /// reconnect sets it, since the pane already shows its history (#1743).
    #[serde(default)]
    pub ring_only: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DetachParams {
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WriteParams {
    pub id: String,
    /// Base64-encoded bytes to write to the PTY stdin.
    pub data: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResizeParams {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Deserialize)]
pub struct KillParams {
    pub id: String,
    /// `"KILL"` for SIGKILL; anything else (or absent) defaults to SIGTERM.
    pub signal: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RemoveParams {
    pub id: String,
}

// ---------------------------------------------------------------------------
// Responses / events
// ---------------------------------------------------------------------------

/// One-shot response sent immediately after processing a request.
///
/// `reqid` echoes the value from the originating `Request`, allowing the
/// client to correlate asynchronous responses.  `None` when the request
/// carried no `reqid` (backward-compatible).
#[derive(Debug, Clone, Serialize)]
pub struct Response {
    /// Echoed request id, or `None` if the request had none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reqid: Option<u64>,
    /// The actual response payload.
    #[serde(flatten)]
    pub payload: ResponsePayload,
}

impl Response {
    /// Construct a response with an optional reqid.
    pub fn with_reqid(payload: ResponsePayload, reqid: Option<u64>) -> Self {
        Self { reqid, payload }
    }

    /// Construct a response without a reqid (for internal/sentinel use).
    pub fn bare(payload: ResponsePayload) -> Self {
        Self { reqid: None, payload }
    }
}

/// Inner payload of a [`Response`], tagged by `type`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponsePayload {
    /// `list_terminals` → array of descriptors.
    Terminals { terminals: Vec<TerminalInfo> },
    /// `spawn` → assigned id + OS pid.
    Spawned { id: String, pid: u32 },
    /// Generic OK for write/resize/kill/detach/shutdown.
    Ok {},
    /// Error response.
    Error { message: String },
    /// `version` → the daemon's compile-time version string + wire-protocol
    /// version. The app compares `protocol_version` (not `version`) to decide
    /// whether a running daemon is compatible. `features` lists the
    /// compatible additions it has (`DAEMON_FEATURES`); older daemons omit it.
    Version {
        version: String,
        protocol_version: u32,
        features: Vec<String>,
    },
    /// Sentinel: the handler already sent its own response via the tx channel.
    /// `handle_connection` must NOT send this to the wire.
    #[serde(skip)]
    SentDirectly,
}

/// Per-terminal status descriptor returned by `list_terminals`.
#[derive(Debug, Clone, Serialize)]
pub struct TerminalInfo {
    pub id: String,
    pub label: String,
    pub running: bool,
    pub cwd: String,
    pub started_at: i64, // Unix timestamp seconds
    /// The shell's process, so a client can ask the OS where it sits and
    /// whether a job holds its terminal without typing into it (#1231).
    /// Absent when unknown; older clients ignore it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

/// The PTY's foreground job, as `Event::Foreground` reports it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ForegroundJob {
    /// The foreground process group (`tcgetpgrp`).
    pub pgid: i32,
    /// The group is the session's shell's: nothing else holds the terminal.
    pub shell: bool,
    /// Argv summary of the group's leader ("claude", "npm run dev"), read
    /// when the group took the foreground and again when it turns busy.
    /// Absent for the shell and wherever the platform can't answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

/// Streaming events pushed to an attached client.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
#[allow(dead_code)] // Error variant reserved for future use
pub enum Event {
    /// PTY output chunk, base64-encoded.
    Data {
        id: String,
        seq: u64,
        bytes: String, // base64
    },
    /// PTY child exited.
    Exit { id: String, code: Option<i32> },
    /// Error on a streaming connection.
    Error { id: String, message: String },
    /// The PTY has been idle (no new output) for the configured
    /// threshold after a meaningful burst of output — heuristically,
    /// the inner program finished painting and is waiting for input.
    /// Detection lives in the daemon so it benefits from
    /// deterministic timing and authoritative access to the raw byte
    /// stream (the frontend WebView's xterm.js buffer + React render
    /// cycle made this unreliable in 0.1.4–0.1.10).
    Attention { id: String },
    /// The PTY's foreground process group flipped between the shell
    /// (idle, at a prompt) and a non-shell child (a command is running).
    /// Drives the rail's "processing" indicator. Distinct from
    /// `Attention`, which fires once a *running* command goes idle: this
    /// is a plain ownership signal (`fg != shell`) with no latch or grace
    /// window, emitted only on a state change.
    ///
    /// `command` is a short summary of the foreground process's argv
    /// ("npm run dev", "cargo build --release") resolved only on the
    /// transition into busy — the frontend classifies it into a session role
    /// (`lib/sessionRole.ts`) to pick the session's icon. Absent whenever the
    /// platform can't answer, which the frontend treats as "unknown role"
    /// rather than as an error.
    ///
    /// `job` is the PTY's foreground job, whatever it is doing: its process
    /// group, whether that is the session's shell, and the argv summary of
    /// its leader. It is sent with every event, and the event is also sent
    /// whenever the foreground group changes (back to the shell included,
    /// and from one job straight to the next, as in `claude; npm run dev`),
    /// independent of output: an agent CLI parked at its prompt is not busy
    /// but is still the job. Absent from daemons that predate it (see
    /// `DAEMON_FEATURES`).
    Foreground {
        id: String,
        busy: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        job: Option<ForegroundJob>,
    },
    /// Sent once per `attach`, after the last replayed scrollback chunk:
    /// every `Data` event the attachment receives after it is live output.
    /// Lets the app tell history from new output (its OSC 52 clipboard guard
    /// refuses to act on history). The `ok`, the replay and this marker are
    /// queued on this connection's FIFO under the state lock, before any live
    /// chunk (#1743). `next_seq` is the seq live output starts at: the replay
    /// covered everything before it, so a later attach can resume from it.
    ReplayDone { id: String, next_seq: u64 },
}

// ---------------------------------------------------------------------------
// Codec helpers
// ---------------------------------------------------------------------------

impl Response {
    /// Serialise to a newline-terminated JSON line.
    pub fn to_line(&self) -> Vec<u8> {
        let mut buf = serde_json::to_vec(self).expect("Response serialization is infallible");
        buf.push(b'\n');
        buf
    }
}

impl ResponsePayload {
    /// Wrap in a `Response` with no reqid and serialise.
    pub fn to_line_bare(self) -> Vec<u8> {
        Response::bare(self).to_line()
    }
}

impl Event {
    /// Serialise to a newline-terminated JSON line.
    pub fn to_line(&self) -> Vec<u8> {
        let mut buf = serde_json::to_vec(self).expect("Event serialization is infallible");
        buf.push(b'\n');
        buf
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_response_carries_protocol_version() {
        let line = Response::with_reqid(
            ResponsePayload::Version {
                version: "9.9.9".into(),
                protocol_version: DAEMON_PROTOCOL_VERSION,
                features: DAEMON_FEATURES.iter().map(|f| f.to_string()).collect(),
            },
            Some(1),
        )
        .to_line();
        let s = String::from_utf8(line).unwrap();
        assert!(s.contains("\"type\":\"version\""), "got: {s}");
        assert!(s.contains(&format!("\"protocol_version\":{DAEMON_PROTOCOL_VERSION}")), "got: {s}");
        assert!(s.contains("\"version\":\"9.9.9\""), "got: {s}");
        assert!(s.contains("\"features\":[\"foreground_job\",\"replay_done\"]"), "got: {s}");
    }

    #[test]
    fn foreground_event_serializes_with_busy_flag() {
        let line = Event::Foreground {
            id: "term-1".into(),
            busy: true,
            command: Some("npm run dev".into()),
            job: Some(ForegroundJob { pgid: 200, shell: false, command: Some("npm run dev".into()) }),
        }
        .to_line();
        let s = String::from_utf8(line).unwrap();
        assert!(s.contains("\"event\":\"foreground\""), "got: {s}");
        assert!(s.contains("\"id\":\"term-1\""), "got: {s}");
        assert!(s.contains("\"busy\":true"), "got: {s}");
        assert!(s.contains("\"command\":\"npm run dev\""), "got: {s}");
        assert!(
            s.contains("\"job\":{\"pgid\":200,\"shell\":false,\"command\":\"npm run dev\"}"),
            "got: {s}"
        );
        assert!(s.ends_with('\n'), "expected newline-terminated line");
    }

    /// The shell's own job carries no command.
    #[test]
    fn foreground_event_reports_the_shell_as_the_job() {
        let line = Event::Foreground {
            id: "term-1".into(),
            busy: false,
            command: None,
            job: Some(ForegroundJob { pgid: 100, shell: true, command: None }),
        }
        .to_line();
        let s = String::from_utf8(line).unwrap();
        assert!(s.contains("\"busy\":false"), "got: {s}");
        assert!(s.contains("\"job\":{\"pgid\":100,\"shell\":true}"), "got: {s}");
    }

    /// An unresolvable command is omitted from the wire rather than sent as
    /// null — older clients keep parsing the event unchanged.
    #[test]
    fn foreground_event_omits_absent_command() {
        let line = Event::Foreground {
            id: "term-1".into(),
            busy: false,
            command: None,
            job: None,
        }
        .to_line();
        let s = String::from_utf8(line).unwrap();
        assert!(!s.contains("command"), "got: {s}");
        assert!(!s.contains("job"), "got: {s}");
    }
}
