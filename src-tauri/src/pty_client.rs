//! Async client for the `octopush-pty-server` daemon.
//!
//! [`DaemonClient`] holds a single `UnixStream` connection.  A background
//! reader thread multiplexes the incoming newline-delimited JSON stream into:
//!
//! - **Responses** (have a `type` field): dispatched to per-reqid oneshot
//!   channels that callers block on.
//! - **Events** (have an `event` field, `id` field): fan-out via a per-terminal
//!   broadcast channel that the attach thread subscribes to.
//!
//! Connection healing: if the socket EOF's, the client attempts one reconnect
//! (calls [`pty_daemon::ensure_daemon_running`] and re-opens the socket). If
//! that fails too, the error is surfaced to the next caller. A reconnect
//! attaches every open subscriber to the new connection, from where it left
//! off (`DaemonClient::reattach_subscribers`).

use crate::error::{AppError, AppResult};
use crate::pty_daemon;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc as stdmpsc;
use std::sync::Arc;

/// A live terminal event pushed by the daemon (`data`, `exit`, `error`,
/// `attention`).
#[derive(Debug, Clone)]
pub enum TermEvent {
    Data { seq: u64, bytes: Vec<u8> },
    Exit { code: Option<i32> },
    Error { message: String },
    /// Emitted when the PTY has been idle long enough after a
    /// meaningful burst of output for the daemon to consider it
    /// "waiting for user input". Frontend uses this to drive the
    /// attention chime + monogram halo + mode-tab pulse.
    Attention,
    /// Emitted on a foreground-process state change: `busy` is true when a
    /// non-shell child owns the PTY (a command is running), false when the
    /// shell is back at its prompt. Drives the rail's processing bar.
    ///
    /// `command` is a short summary of that child's argv ("npm run dev"),
    /// present only on the transition into busy and only where the platform
    /// can answer. The frontend turns it into the session's role icon.
    ///
    /// `job` is the PTY's foreground job, working or quiet (an agent CLI
    /// parked at its prompt is not busy but is still the job), sent with every
    /// event and whenever the foreground group changes; `None` from a daemon
    /// that predates it (`DaemonClient::daemon_features`). The session header
    /// follows it.
    Foreground {
        busy: bool,
        command: Option<String>,
        job: Option<ForegroundJob>,
    },
    /// The daemon finished replaying scrollback for this attachment: every
    /// `Data` after this is live output. Daemons that predate the marker never
    /// send it — see `pty_manager::start_reader_thread` for the fail-safe.
    /// `next_seq` is the seq live output starts at, so the replay covered
    /// every seq below it; `None` from a daemon that predates it (#1746).
    ReplayDone { next_seq: Option<u64> },
    /// The connection to the daemon was re-established and this subscriber
    /// is being attached to it again (#1743): every `Data` until the next
    /// `ReplayDone` is history, the output missed while the connection was
    /// down included. Sent by this client, never by the daemon. `marked`:
    /// the daemon is known to end that replay with `ReplayDone`
    /// ([`DaemonClient::marks_replay_end`]), so the history tag is exact
    /// (#1752).
    Reattaching { marked: bool },
}

/// The PTY's foreground job, as the daemon reports it on `foreground`
/// events (`ForegroundJob` in the daemon's protocol). Serialized as is into
/// `pty://foreground`.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ForegroundJob {
    /// The foreground process group.
    pub pgid: i32,
    /// It is the session's shell: nothing else holds the terminal.
    pub shell: bool,
    /// Argv summary of its leader; absent for the shell or when unknown.
    pub command: Option<String>,
}

/// Read a `foreground` event's `job`, if the daemon sent one.
fn parse_foreground_job(v: &Value) -> Option<ForegroundJob> {
    let j = v.get("job").filter(|j| j.is_object())?;
    Some(ForegroundJob {
        pgid: j["pgid"].as_i64().and_then(|p| i32::try_from(p).ok()).unwrap_or(0),
        shell: j["shell"].as_bool().unwrap_or(false),
        command: j["command"].as_str().map(str::to_string),
    })
}

/// The compatible additions a `version` response says the daemon has: the
/// ones it lists (none from a daemon that predates the list), and
/// [`FEATURE_REPLAY_DONE`] for a daemon that doesn't list it but whose
/// version shows it sends the marker ([`sends_replay_done_by_version`]).
fn parse_features(resp: &Value) -> Vec<String> {
    let mut features: Vec<String> = resp["features"]
        .as_array()
        .map(|a| a.iter().filter_map(|f| f.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if !features.iter().any(|f| f == FEATURE_REPLAY_DONE) && sends_replay_done_by_version(resp["version"].as_str()) {
        features.push(FEATURE_REPLAY_DONE.to_string());
    }
    features
}

/// The first release whose daemon ends every attach's replay with
/// `replay_done` (#1795). Its `cmd_attach` sends the marker after every
/// replay it answers; the one attach that gets none is for a terminal the
/// daemon doesn't know, which replays nothing. Daemons listed the marker
/// only from v0.4.209 (`foreground_job`, which implies it, from v0.4.174),
/// so one left running from v0.4.88–v0.4.173 is known by its version alone:
/// without that, the history of every pane reattached to it reached the
/// shell's prompt as xterm's answers to the queries in it.
///
/// Daemons before v0.4.211 queued an attach's replay after releasing their
/// lock (#1746), so a live chunk the shell printed at that moment can reach
/// the app ahead of the history, before `replay_done`, and is then tagged
/// as history: xterm's answers to a query in it are dropped once. The
/// marker always comes, so live output is never held back for good.
const REPLAY_DONE_SINCE: (u64, u64, u64) = (0, 4, 88);

/// Whether a daemon whose `version` answer names `version` sends
/// `replay_done` after every replay: a plain `MAJOR.MINOR.PATCH` of
/// [`REPLAY_DONE_SINCE`] or later. Anything else (absent, `test`, a
/// pre-release suffix, a dev build from before the bump) is not counted on.
fn sends_replay_done_by_version(version: Option<&str>) -> bool {
    let Some(version) = version else { return false };
    let mut parts = version.split('.').map(|p| {
        if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) {
            p.parse::<u64>().ok()
        } else {
            None
        }
    });
    let (Some(Some(major)), Some(Some(minor)), Some(Some(patch)), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    (major, minor, patch) >= REPLAY_DONE_SINCE
}

/// The terminals a `list_terminals` answer names.
fn parse_terminals(resp: &Value) -> AppResult<Vec<TerminalInfo>> {
    let arr = resp["terminals"]
        .as_array()
        .ok_or_else(|| AppError::Other("list_terminals: bad response".into()))?;
    let infos = arr
        .iter()
        .map(|v| TerminalInfo {
            id: v["id"].as_str().unwrap_or("").to_string(),
            label: v["label"].as_str().unwrap_or("").to_string(),
            running: v["running"].as_bool().unwrap_or(false),
            cwd: v["cwd"].as_str().unwrap_or("").to_string(),
            started_at: v["started_at"].as_i64().unwrap_or(0),
            pid: v["pid"].as_u64().and_then(|p| u32::try_from(p).ok()).filter(|p| *p > 0),
        })
        .collect();
    Ok(infos)
}

/// The daemon feature that puts `job` on `foreground` events.
pub const FEATURE_FOREGROUND_JOB: &str = "foreground_job";

/// The daemon feature saying every `attach` ends its replay with
/// `replay_done` ([`TermEvent::ReplayDone`]).
pub const FEATURE_REPLAY_DONE: &str = "replay_done";

/// Whether a daemon that lists `features` is known to end every replay with
/// `replay_done`. Daemons sent the marker before they listed it: one that
/// lists [`FEATURE_FOREGROUND_JOB`] (added later, #1416) sends it too. A
/// daemon that lists neither may or may not, so it is not counted on.
fn features_mark_replay_end(features: &[String]) -> bool {
    features
        .iter()
        .any(|f| f == FEATURE_REPLAY_DONE || f == FEATURE_FOREGROUND_JOB)
}

/// The features one daemon connection answered with, kept for as long as
/// that connection lasts: a daemon's features never change while it runs,
/// and a reconnect (which may reach another daemon) starts the cache over.
/// Keyed by the reader generation, which every reconnect bumps.
#[derive(Debug, Default)]
struct FeatureCache(Option<(u64, Vec<String>)>);

impl FeatureCache {
    /// The cached features, if they were read on connection `generation`.
    fn get(&self, generation: u64) -> Option<Vec<String>> {
        match &self.0 {
            Some((g, f)) if *g == generation => Some(f.clone()),
            _ => None,
        }
    }

    /// Keep an answer, only when the connection didn't change while it was
    /// asked (`before` and `after` are the generations around the request):
    /// otherwise it can't be said which daemon gave it, and the next ask
    /// reads it again. A failed ask is never kept.
    fn put(&mut self, before: u64, after: u64, features: Vec<String>) {
        if before == after {
            self.0 = Some((after, features));
        }
    }
}

/// Minimal terminal descriptor returned by `list_terminals`.
#[derive(Debug, Clone)]
pub struct TerminalInfo {
    pub id: String,
    pub label: String,
    pub running: bool,
    pub cwd: String,
    pub started_at: i64,
    /// The shell's process (#1231), when the daemon names it: a daemon
    /// older than this field doesn't.
    pub pid: Option<u32>,
}

// ---------------------------------------------------------------------------
// Inner mutable state held behind a Mutex
// ---------------------------------------------------------------------------

type ReqMap = HashMap<u64, stdmpsc::SyncSender<Value>>;
/// One subscriber per terminal id. The daemon keeps a single attached client
/// per session and pushes each byte over the socket exactly once, so the
/// client must route each event to exactly one receiver — the most recent
/// attach. A re-attach (terminal reopened) *replaces* the prior subscriber;
/// keeping a list here would fan every byte out to stale receivers from
/// previous attaches and duplicate the rendered output.
///
/// The reader thread is shared by every terminal and must never wait on
/// one, and a subscriber goes only when its receiver does (#1739): a
/// bounded channel whose subscriber fell behind for a moment (a burst of
/// `git` progress while a pane's forwarder waited) used to be dropped for
/// good, freezing the pane mid-output while the shell ran on.
type EventMap = HashMap<String, Subscriber>;

/// The current attach of one terminal.
struct Subscriber {
    sink: Sink,
    /// Tells this attach from a later one of the same terminal.
    token: u64,
    /// Where a re-attach on a new connection picks up (#1743): the seq after
    /// the last chunk delivered, or the `next_seq` of the last `replay_done`
    /// if that is later. `None` until either arrives.
    resume_seq: Option<u64>,
    /// Re-attached after a reconnect, its replay not done yet: the daemon's
    /// disk-log chunks are history the pane already shows, so they are
    /// dropped (a daemon that predates `ring_only` still sends them).
    reattaching: bool,
    /// The daemon answered this attach's own request. Until then a heal
    /// leaves it alone: re-attaching it would end a replay it hasn't had
    /// yet, and its own replay would then reach the pane as live output.
    attached: bool,
    /// The reqid of this attach's own request until its answer is routed
    /// (#1752). Output for the terminal that comes before that answer was
    /// sent to the attach it replaced, and this attach's replay holds it
    /// again, so it is dropped.
    awaiting: Option<u64>,
}

/// Where one terminal's events go.
enum Sink {
    /// A reader that drains as events come (a pane's forwarder, a Talk
    /// background process's reader): unbounded, never loses an event.
    Stream(stdmpsc::Sender<TermEvent>),
    /// A capture that may sit unread for a long time (Talk's shell between
    /// two commands, while a job it left running prints): it keeps the
    /// newest events within its limits ([`CaptureRx`]).
    Capture(CaptureTx),
}

/// Seqs from here up are the daemon's disk-log replay chunks, numbered down
/// from `u64::MAX`, not the session's own counter.
const DISK_REPLAY_SEQS: u64 = u64::MAX / 2;

/// Whether a `data` chunk numbered `seq` comes from the daemon's disk log.
/// Only an attach's replay sends one, so it is always history: live output
/// carries the session's own counter, which starts at 0 for every shell.
pub(crate) fn from_disk_log(seq: u64) -> bool {
    seq >= DISK_REPLAY_SEQS
}

/// Numbers every attach ([`Subscriber::token`]).
static NEXT_SUBSCRIBER: AtomicU64 = AtomicU64::new(1);

impl Subscriber {
    fn new(sink: Sink) -> Self {
        let token = NEXT_SUBSCRIBER.fetch_add(1, Ordering::Relaxed);
        Subscriber { sink, token, resume_seq: None, reattaching: false, attached: false, awaiting: None }
    }

    /// Hand `event` over; false once the receiver is gone.
    fn deliver(&self, event: TermEvent) -> bool {
        match &self.sink {
            Sink::Stream(tx) => tx.send(event).is_ok(),
            Sink::Capture(tx) => tx.push(event),
        }
    }

    /// Where a re-attach asks the daemon to start: right after what this
    /// attach saw. Without it, `u64::MAX` asks for live output only, so the
    /// history the pane already shows is not replayed into it.
    fn resume_from(&self) -> u64 {
        self.resume_seq.unwrap_or(u64::MAX)
    }

    fn resume_at(&mut self, seq: u64) {
        self.resume_seq = Some(self.resume_seq.map_or(seq, |r| r.max(seq)));
    }

    /// Notes a delivered chunk's seq.
    fn delivered(&mut self, seq: u64) {
        if seq < DISK_REPLAY_SEQS {
            self.resume_at(seq + 1);
        }
    }

    /// Notes the end of a replay: everything before `next_seq` (absent from
    /// a daemon that predates it) was replayed, whether from the ring or
    /// from the disk log.
    fn replay_done(&mut self, next_seq: Option<u64>) {
        self.reattaching = false;
        if let Some(next) = next_seq.filter(|n| *n < DISK_REPLAY_SEQS) {
            self.resume_at(next);
        }
    }

    /// Whether `event` is output this attach must not show: output that came
    /// before its attach was answered (the replay holds it), or disk-log
    /// history arriving during a re-attach, which the pane already shows.
    fn drops(&self, event: &TermEvent) -> bool {
        let TermEvent::Data { seq, .. } = event else { return false };
        self.awaiting.is_some() || (self.reattaching && *seq >= DISK_REPLAY_SEQS)
    }
}

/// Make `id`'s event subscriber, replacing any earlier one (whose receiver
/// then ends), and return its receiver.
fn subscribe(events: &Mutex<EventMap>, id: &str) -> stdmpsc::Receiver<TermEvent> {
    let (tx, rx) = stdmpsc::channel::<TermEvent>();
    events.lock().insert(id.to_string(), Subscriber::new(Sink::Stream(tx)));
    rx
}

/// [`subscribe`] for a capture that keeps at most `limits` of unread events.
fn subscribe_capture(events: &Mutex<EventMap>, id: &str, limits: CaptureLimits) -> CaptureRx {
    let (tx, rx) = capture_channel(limits);
    events.lock().insert(id.to_string(), Subscriber::new(Sink::Capture(tx)));
    rx
}

/// How much a capture subscriber holds unread before it drops the oldest.
#[derive(Debug, Clone, Copy)]
pub struct CaptureLimits {
    /// Output bytes (`Data` chunks).
    pub bytes: usize,
    /// Events of any kind.
    pub events: usize,
}

impl CaptureLimits {
    /// Talk's shell: room for far more than a command's reply the probe
    /// reads at once, bounded while it sits idle.
    pub const TALK_SHELL: CaptureLimits = CaptureLimits { bytes: 4 * 1024 * 1024, events: 8192 };
}

#[derive(Default)]
struct CaptureState {
    queue: std::collections::VecDeque<TermEvent>,
    /// Bytes of the `Data` chunks in `queue`.
    bytes: usize,
    /// Output bytes dropped right before `queue`'s front, not yet read past.
    dropped: usize,
    /// Output bytes dropped right before the event the receiver read last
    /// ([`CaptureRx::skipped`]).
    skipped: usize,
    /// The subscriber was replaced or removed: nothing more will come.
    closed: bool,
    /// The receiver was dropped: the router removes the subscriber.
    gone: bool,
}

struct CaptureQueue {
    state: Mutex<CaptureState>,
    ready: parking_lot::Condvar,
    limits: CaptureLimits,
}

fn capture_channel(limits: CaptureLimits) -> (CaptureTx, CaptureRx) {
    let queue = Arc::new(CaptureQueue {
        state: Mutex::new(CaptureState::default()),
        ready: parking_lot::Condvar::new(),
        limits,
    });
    (CaptureTx(Arc::clone(&queue)), CaptureRx(queue))
}

fn data_len(event: &TermEvent) -> usize {
    match event {
        TermEvent::Data { bytes, .. } => bytes.len(),
        _ => 0,
    }
}

/// The router's end of a capture: dropping it (the subscriber is replaced or
/// removed) ends the stream once the receiver has read what is left.
struct CaptureTx(Arc<CaptureQueue>);

impl CaptureTx {
    /// Queue `event`, dropping the oldest events past the limits (what a
    /// capture left unread longest is what it needs least: Talk's shell
    /// throws away everything that came in while it was idle, and a probe
    /// that fell far behind still gets the newest output, its prompt marker
    /// included). False once the receiver is gone.
    fn push(&self, event: TermEvent) -> bool {
        let q = &self.0;
        let mut st = q.state.lock();
        if st.gone {
            return false;
        }
        st.bytes += data_len(&event);
        st.queue.push_back(event);
        while st.queue.len() > 1 && (st.bytes > q.limits.bytes || st.queue.len() > q.limits.events) {
            if let Some(old) = st.queue.pop_front() {
                st.bytes -= data_len(&old);
                st.dropped += data_len(&old);
            }
        }
        q.ready.notify_one();
        true
    }
}

impl Drop for CaptureTx {
    fn drop(&mut self) {
        self.0.state.lock().closed = true;
        self.0.ready.notify_all();
    }
}

/// The receiving end of a capture subscriber ([`DaemonClient::attach_capture`]):
/// read like a `std::sync::mpsc::Receiver`. It holds at most its
/// [`CaptureLimits`] of unread events, dropping the oldest first, so a
/// capture nobody reads for a while never grows without bound.
pub struct CaptureRx(Arc<CaptureQueue>);

/// Take `st`'s front event, carrying what was dropped before it over to
/// [`CaptureRx::skipped`] under the same lock, so a gap is placed exactly.
fn pop(st: &mut CaptureState) -> Option<TermEvent> {
    let ev = st.queue.pop_front()?;
    st.bytes -= data_len(&ev);
    st.skipped = std::mem::take(&mut st.dropped);
    Some(ev)
}

impl CaptureRx {
    /// The oldest unread event, if one is waiting.
    pub fn try_recv(&self) -> Result<TermEvent, stdmpsc::TryRecvError> {
        let mut st = self.0.state.lock();
        match pop(&mut st) {
            Some(ev) => Ok(ev),
            None if st.closed => Err(stdmpsc::TryRecvError::Disconnected),
            None => Err(stdmpsc::TryRecvError::Empty),
        }
    }

    /// The oldest unread event, waiting up to `timeout` for one.
    pub fn recv_timeout(&self, timeout: std::time::Duration) -> Result<TermEvent, stdmpsc::RecvTimeoutError> {
        let deadline = std::time::Instant::now() + timeout;
        let mut st = self.0.state.lock();
        loop {
            if let Some(ev) = pop(&mut st) {
                return Ok(ev);
            }
            if st.closed {
                return Err(stdmpsc::RecvTimeoutError::Disconnected);
            }
            if self.0.ready.wait_until(&mut st, deadline).timed_out() {
                return match pop(&mut st) {
                    Some(ev) => Ok(ev),
                    None if st.closed => Err(stdmpsc::RecvTimeoutError::Disconnected),
                    None => Err(stdmpsc::RecvTimeoutError::Timeout),
                };
            }
        }
    }

    /// Output bytes the capture dropped (past its limits, oldest first)
    /// right before the event read last: the gap between that event and the
    /// one read before it. Zero when nothing was lost there.
    pub fn skipped(&self) -> usize {
        self.0.state.lock().skipped
    }
}

/// A capture with no daemon behind it: `push` queues an event as the router
/// would; dropping it ends the stream.
#[cfg(test)]
pub(crate) fn test_capture(limits: CaptureLimits) -> (impl Fn(TermEvent) -> bool, CaptureRx) {
    let (tx, rx) = capture_channel(limits);
    (move |ev| tx.push(ev), rx)
}

impl Drop for CaptureRx {
    fn drop(&mut self) {
        let mut st = self.0.state.lock();
        st.gone = true;
        st.queue.clear();
        st.bytes = 0;
    }
}

struct Inner {
    /// The connection's socket. Requests are written through it directly
    /// (`Write` is implemented for `&UnixStream`), and a reconnect calls
    /// `shutdown()` on it to unblock the superseded reader thread — without
    /// that, the old reader stays parked in `read()` forever, pinning the
    /// half-open socket: one leaked fd here and two in the daemon per
    /// reconnect. `None` for the stub client (daemon unavailable).
    stream: Option<UnixStream>,
    /// Pending per-reqid response waiters.
    pending: Arc<Mutex<ReqMap>>,
    /// Per-terminal event subscribers.
    events: Arc<Mutex<EventMap>>,
    /// Whether the reader thread has detected a fatal error.
    broken: Arc<AtomicBool>,
}

// ---------------------------------------------------------------------------
// DaemonClient
// ---------------------------------------------------------------------------

pub struct DaemonClient {
    inner: Mutex<Inner>,
    next_reqid: AtomicU64,
    /// Bumped by every reconnect. Each reader thread remembers the value it
    /// was spawned with and, on EOF, only runs its broken/drain epilogue if
    /// it is still the CURRENT generation — a reader woken by the reconnect's
    /// `shutdown()` must not poison the fresh connection's shared state.
    reader_generation: Arc<AtomicU64>,
    /// The daemon's features, read once per connection (`daemon_features`).
    features: Mutex<FeatureCache>,
    /// Held for a whole heal (`send_request`), so only one runs at a time.
    heal: Mutex<()>,
}

impl DaemonClient {
    /// Connect to the daemon socket and start the background reader thread.
    pub fn connect() -> AppResult<Arc<Self>> {
        let sock_path = pty_daemon::ensure_daemon_running()?;
        Self::connect_to(sock_path.to_str().unwrap_or(""))
    }

    /// Build a stub client that reports "daemon unavailable" on every call.
    ///
    /// Used when the daemon binary is absent so Octopush can still start.
    pub fn stub() -> Arc<Self> {
        // We need a real socket path for the writer; use /dev/null as a
        // placeholder write target that we'll never actually reach because
        // `broken` is pre-set to `true`.
        let pending: Arc<Mutex<ReqMap>> = Arc::new(Mutex::new(HashMap::new()));
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let broken = Arc::new(AtomicBool::new(true)); // pre-broken

        Arc::new(Self {
            inner: Mutex::new(Inner {
                stream: None,
                pending,
                events,
                broken,
            }),
            next_reqid: AtomicU64::new(1),
            reader_generation: Arc::new(AtomicU64::new(0)),
            features: Mutex::new(FeatureCache::default()),
            heal: Mutex::new(()),
        })
    }

    /// Connect to a specific socket path (useful in tests).
    pub fn connect_to(sock_path: &str) -> AppResult<Arc<Self>> {
        let stream = UnixStream::connect(sock_path)
            .map_err(|e| AppError::Other(format!("connect to daemon: {e}")))?;

        let pending: Arc<Mutex<ReqMap>> = Arc::new(Mutex::new(HashMap::new()));
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let broken = Arc::new(AtomicBool::new(false));

        let reader_stream = stream
            .try_clone()
            .map_err(|e| AppError::Other(format!("clone socket: {e}")))?;

        let reader_generation = Arc::new(AtomicU64::new(0));
        let client = Arc::new(Self {
            inner: Mutex::new(Inner {
                stream: Some(stream),
                pending: Arc::clone(&pending),
                events: Arc::clone(&events),
                broken: Arc::clone(&broken),
            }),
            next_reqid: AtomicU64::new(1),
            reader_generation: Arc::clone(&reader_generation),
            features: Mutex::new(FeatureCache::default()),
            heal: Mutex::new(()),
        });

        // Start reader thread (generation 0 — the value the counter holds).
        let reader = BufReader::new(reader_stream);
        let pending2 = Arc::clone(&pending);
        let events2 = Arc::clone(&events);
        let broken2 = Arc::clone(&broken);
        std::thread::Builder::new()
            .name("daemon-reader".into())
            .spawn(move || {
                run_reader(reader, pending2, events2, broken2, 0, reader_generation);
            })
            .map_err(|e| AppError::Other(format!("spawn reader thread: {e}")))?;

        Ok(client)
    }

    // -----------------------------------------------------------------------
    // Protocol methods
    // -----------------------------------------------------------------------

    /// List all terminals known to the daemon.
    pub fn list_terminals(&self) -> AppResult<Vec<TerminalInfo>> {
        let resp = self.send_request(serde_json::json!({"method": "list_terminals"}))?;
        parse_terminals(&resp)
    }

    /// The compatible additions the daemon reports (`version`'s `features`,
    /// such as [`FEATURE_FOREGROUND_JOB`]); empty for a daemon left running
    /// from a build that predates the list. Asked once per daemon connection
    /// (`FeatureCache`); a failed ask is asked again next time.
    pub fn daemon_features(&self) -> AppResult<Vec<String>> {
        self.features_with(|req| self.send_request(req))
    }

    /// [`Self::daemon_features`], asking through `ask` when they aren't
    /// cached for the current connection.
    fn features_with(&self, ask: impl FnOnce(Value) -> AppResult<Value>) -> AppResult<Vec<String>> {
        let before = self.reader_generation.load(Ordering::SeqCst);
        if let Some(features) = self.features.lock().get(before) {
            return Ok(features);
        }
        let resp = ask(serde_json::json!({"method": "version"}))?;
        let features = parse_features(&resp);
        let after = self.reader_generation.load(Ordering::SeqCst);
        self.features.lock().put(before, after, features.clone());
        Ok(features)
    }

    /// Whether this daemon's `foreground` events carry the foreground job
    /// ([`FEATURE_FOREGROUND_JOB`]). False for a daemon left running from a
    /// build that predates it, and when it can't be asked right now; the
    /// app also learns it from the first event that carries a job.
    pub fn reports_foreground_job(&self) -> bool {
        self.daemon_features()
            .is_ok_and(|f| f.iter().any(|x| x == FEATURE_FOREGROUND_JOB))
    }

    /// Whether this daemon is known to end every replay with `replay_done`
    /// ([`features_mark_replay_end`], its version included:
    /// [`REPLAY_DONE_SINCE`]). False for a daemon from before v0.4.88 that
    /// lists neither feature, and when it can't be asked right now: then a
    /// reattach's output stays tagged as history for good and nothing can
    /// tell where the history ended.
    pub fn marks_replay_end(&self) -> bool {
        self.daemon_features().is_ok_and(|f| features_mark_replay_end(&f))
    }

    /// Spawn a new PTY in the daemon.  Returns the OS pid.
    pub fn spawn(
        &self,
        id: &str,
        cwd: &str,
        env: &HashMap<String, String>,
        shell: Option<&str>,
        rows: u16,
        cols: u16,
    ) -> AppResult<u32> {
        let env = with_utf8_locale(env);
        let resp = self.send_request(serde_json::json!({
            "method": "spawn",
            "id": id,
            "cwd": cwd,
            "env": env,
            "shell": shell,
            "rows": rows,
            "cols": cols,
        }))?;
        resp["pid"]
            .as_u64()
            .map(|n| n as u32)
            .ok_or_else(|| AppError::Other(format!("spawn: unexpected response: {resp}")))
    }

    /// Attach to a terminal's event stream.
    ///
    /// Returns a `Receiver` that yields [`TermEvent`]s as they arrive from the
    /// daemon. Unbounded: a caller that falls behind never loses its stream
    /// (see [`EventMap`]), but it should keep draining.
    pub fn attach(
        &self,
        id: &str,
        since_seq: u64,
    ) -> AppResult<stdmpsc::Receiver<TermEvent>> {
        self.attach_with(id, since_seq, |events| subscribe(events, id))
    }

    /// [`Self::attach`] for a capture that may sit unread between reads
    /// (Talk's shell between commands): it keeps at most `limits` of unread
    /// events, the newest, so a job left printing can't grow it without bound.
    /// Never for a pane: a pane's output must arrive whole.
    pub fn attach_capture(&self, id: &str, since_seq: u64, limits: CaptureLimits) -> AppResult<CaptureRx> {
        self.attach_with(id, since_seq, |events| subscribe_capture(events, id, limits))
    }

    fn attach_with<R>(&self, id: &str, since_seq: u64, subscribe: impl FnOnce(&Mutex<EventMap>) -> R) -> AppResult<R> {
        // Register the event listener BEFORE sending the attach request so we
        // don't miss early events. Inserting REPLACES any prior subscriber for
        // this id: dropping the old sender closes its receiver, which lets the
        // stale reader thread from a previous attach terminate cleanly instead
        // of duplicating every byte (see EventMap docs).
        //
        // The heal lock is held from here until the subscriber is marked
        // attached, so no heal runs in between: a heal skips the new,
        // unattached subscriber (its own attach below replays its history),
        // and one that ran after the answer but before the mark would leave
        // this pane on a dead connection with nothing to re-attach it.
        //
        // Until the daemon answers this attach, output for the terminal on
        // the connection was sent to the attach this one replaced, and the
        // daemon replays it after its answer: the new subscriber drops it
        // (`Subscriber::awaiting`), or the pane would show it before its
        // history and again inside it (#1752).
        let _heal = self.heal.lock();
        let reqid = self.next_id();
        let (rx, token) = {
            let inner_guard = self.inner.lock();
            let rx = subscribe(&inner_guard.events);
            let mut ev = inner_guard.events.lock();
            let sub = ev.get_mut(id);
            let token = sub.map(|s| {
                s.awaiting = Some(reqid);
                s.token
            });
            (rx, token)
        };
        if self.inner.lock().broken.load(Ordering::SeqCst) {
            let _ = self.try_reconnect();
        }

        let resp = self
            .request_as(reqid, serde_json::json!({
                "method": "attach",
                "id": id,
                "since_seq": since_seq,
            }))
            .and_then(daemon_answer);

        if let Err(e) = resp {
            // The send failed (broken connection). Leave cleanup to lazy
            // removal in `run_reader`: the caller drops `rx`, so the next
            // event for this id finds a closed channel and removes it. We
            // avoid removing here to not clobber a concurrent re-attach.
            return Err(e);
        }

        let inner_guard = self.inner.lock();
        let mut ev = inner_guard.events.lock();
        if let Some(sub) = ev.get_mut(id).filter(|s| Some(s.token) == token) {
            sub.attached = true;
        }
        Ok(rx)
    }

    /// Detach from a terminal.
    pub fn detach(&self, id: &str) -> AppResult<()> {
        self.send_request(serde_json::json!({
            "method": "detach",
            "id": id,
        }))?;
        // Remove event listeners for this terminal.
        let inner_guard = self.inner.lock();
        let mut ev = inner_guard.events.lock();
        ev.remove(id);
        Ok(())
    }

    /// Write bytes to a terminal's stdin (base64-encodes for the wire).
    pub fn write(&self, id: &str, data: &[u8]) -> AppResult<()> {
        use base64::Engine as _;
        let encoded = base64::engine::general_purpose::STANDARD.encode(data);
        self.send_request(serde_json::json!({
            "method": "write",
            "id": id,
            "data": encoded,
        }))?;
        Ok(())
    }

    /// Resize a terminal.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> AppResult<()> {
        self.send_request(serde_json::json!({
            "method": "resize",
            "id": id,
            "cols": cols,
            "rows": rows,
        }))?;
        Ok(())
    }

    /// Kill a terminal.  `signal` is `"TERM"` (default) or `"KILL"`.
    pub fn kill(&self, id: &str, signal: &str) -> AppResult<()> {
        self.send_request(serde_json::json!({
            "method": "kill",
            "id": id,
            "signal": signal,
        }))?;
        Ok(())
    }

    /// Permanently delete a terminal: the daemon kills the shell if running,
    /// drops the session (releasing its fds) and deletes its scrollback log.
    pub fn remove(&self, id: &str) -> AppResult<()> {
        // Drop the event listener first, unconditionally — the terminal is
        // being deleted, so a stale subscriber must not linger even when the
        // daemon no longer knows the id (e.g. it restarted in between).
        {
            let inner_guard = self.inner.lock();
            let mut ev = inner_guard.events.lock();
            ev.remove(id);
        }
        self.send_request(serde_json::json!({
            "method": "remove",
            "id": id,
        }))?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Connection healing
    // -----------------------------------------------------------------------

    /// Attempt one reconnect: re-spawn daemon if needed and swap in a new socket.
    ///
    /// Also heals a stub client (built when the daemon was unavailable at
    /// startup): `ensure_daemon_running()` (re)starts the daemon, and we swap
    /// the stub's NullWriter for the real socket and clear `broken`.
    pub fn try_reconnect(&self) -> AppResult<()> {
        let sock_path = pty_daemon::ensure_daemon_running()?;
        let stream = UnixStream::connect(&sock_path)
            .map_err(|e| AppError::Other(format!("reconnect to daemon: {e}")))?;
        let reader_stream = stream
            .try_clone()
            .map_err(|e| AppError::Other(format!("clone reconnected socket: {e}")))?;

        let mut inner = self.inner.lock();

        // Supersede the old reader BEFORE waking it: its EOF epilogue checks
        // the generation under the pending lock, so after this bump a reader
        // woken by the shutdown below exits silently instead of re-marking
        // the fresh connection broken and draining its pending waiters.
        {
            let _pend = inner.pending.lock();
            self.reader_generation.fetch_add(1, Ordering::SeqCst);
        }

        // Tear down the old connection fully: shutdown() unblocks the old
        // reader thread (it sees EOF and exits, dropping its socket clone),
        // which lets the daemon close its side too. Merely replacing the
        // stream would leave the old socket half-open forever.
        if let Some(old) = inner.stream.take() {
            let _ = old.shutdown(std::net::Shutdown::Both);
        }
        inner.stream = Some(stream);
        inner.broken.store(false, Ordering::SeqCst);

        // Restart reader thread with the current generation.
        let my_gen = self.reader_generation.load(Ordering::SeqCst);
        let generation = Arc::clone(&self.reader_generation);
        let pending2 = Arc::clone(&inner.pending);
        let events2 = Arc::clone(&inner.events);
        let broken2 = Arc::clone(&inner.broken);
        let reader = BufReader::new(reader_stream);
        std::thread::Builder::new()
            .name("daemon-reader-reconnect".into())
            .spawn(move || {
                run_reader(reader, pending2, events2, broken2, my_gen, generation);
            })
            .map_err(|e| AppError::Other(format!("spawn reconnect reader: {e}")))?;

        // The daemon dropped the old connection's attachments with it: the
        // panes' subscribers hear nothing on this one until they are attached
        // to it again (#1743). One whose own attach is still in flight
        // (`attach_with`) is not: that attach replays its history.
        let subscribers: Vec<(String, u64)> = inner
            .events
            .lock()
            .iter()
            .filter(|(_, s)| s.attached)
            .map(|(id, s)| (id.clone(), s.token))
            .collect();
        let events = Arc::clone(&inner.events);
        drop(inner);
        self.reattach_subscribers(&events, subscribers);

        Ok(())
    }

    /// Attaches each `(id, token)` subscriber to the current connection from
    /// where it left off ([`Subscriber::resume_from`]), so a pane keeps
    /// updating without its history again. The subscriber first gets
    /// [`TermEvent::Reattaching`]: what the attach replays is output the pane
    /// missed while the connection was down, and it is history, not live
    /// output (no clipboard writes from it). The attach asks for `ring_only`:
    /// if the shell printed more than the ring holds meanwhile, the daemon
    /// sends what the ring still has instead of the whole disk log, and a
    /// daemon that predates `ring_only` has its disk-log chunks dropped
    /// ([`Subscriber::drops`]). A subscriber replaced meanwhile (its token
    /// changed) is left to its newer attach. A terminal the daemon no longer
    /// knows (a reconnect that reached a new daemon) ends its subscriber with
    /// an `Error`, which the pane shows as an exit; one whose shell ended
    /// while the connection was down gets its `Exit` once its replay is in
    /// (#1752). On a connection failure or a request that times out the
    /// rest wait for the next reconnect: a hung daemon holds the heal for
    /// one timeout, not one per pane.
    ///
    /// Runs under the heal lock, so it asks through `request`, never
    /// `send_request`.
    fn reattach_subscribers(&self, events: &Mutex<EventMap>, subscribers: Vec<(String, u64)>) {
        if subscribers.is_empty() {
            return;
        }
        // Whether this daemon marks where each replay ends, so the pane can
        // keep xterm's answers to the replayed queries out of the shell.
        let marked = match self.features_with(|req| self.request(req).and_then(daemon_answer)) {
            Ok(features) => features_mark_replay_end(&features),
            Err(e) => {
                tracing::warn!(error = %e, "re-attach after reconnect: the daemon didn't answer");
                return;
            }
        };
        let mut reattached = Vec::new();
        for (id, token) in subscribers {
            let since_seq = {
                let mut ev = events.lock();
                let Some(sub) = ev.get_mut(&id).filter(|s| s.token == token) else {
                    continue;
                };
                sub.reattaching = true;
                if !sub.deliver(TermEvent::Reattaching { marked }) {
                    ev.remove(&id);
                    continue;
                }
                sub.resume_from()
            };
            let resp = self.request(serde_json::json!({
                "method": "attach",
                "id": &id,
                "since_seq": since_seq,
                "ring_only": true,
            }));
            match resp {
                Ok(resp) if resp["type"].as_str() == Some("error") => {
                    if resp["connection_closed"].as_bool() == Some(true) {
                        return;
                    }
                    let message = resp["message"].as_str().unwrap_or("").to_string();
                    tracing::warn!(session_id = %id, error = %message, "re-attach after reconnect failed");
                    let mut ev = events.lock();
                    if ev.get(&id).is_some_and(|s| s.token == token) {
                        if let Some(s) = ev.remove(&id) {
                            let _ = s.deliver(TermEvent::Error { message });
                        }
                    }
                }
                Ok(_) => reattached.push((id, token)),
                Err(e) => {
                    tracing::warn!(session_id = %id, error = %e, "re-attach after reconnect failed");
                    return;
                }
            }
        }
        self.end_exited(events, reattached);
    }

    /// Sends `Exit` to each re-attached `(id, token)` subscriber whose shell
    /// no longer runs: it ended while the connection was down, and the
    /// daemon's attach doesn't say so. The daemon answers on the connection
    /// it replays on, in order, so each replay has reached its subscriber
    /// before the list does. A shell that ends after the list was read sends
    /// its own `exit`; one that ended in between is told twice, and the
    /// pane's reader ends at the first.
    fn end_exited(&self, events: &Mutex<EventMap>, reattached: Vec<(String, u64)>) {
        if reattached.is_empty() {
            return;
        }
        let listed = self
            .request(serde_json::json!({"method": "list_terminals"}))
            .and_then(daemon_answer)
            .and_then(|resp| parse_terminals(&resp));
        let terminals = match listed {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!(error = %e, "re-attach after reconnect: couldn't list the terminals");
                return;
            }
        };
        let mut ev = events.lock();
        for (id, token) in reattached {
            if terminals.iter().any(|t| t.id == id && t.running) {
                continue;
            }
            if ev.get(&id).is_some_and(|s| s.token == token) {
                if let Some(s) = ev.remove(&id) {
                    let _ = s.deliver(TermEvent::Exit { code: None });
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Internal helpers
    // -----------------------------------------------------------------------

    /// Assign the next request id.
    fn next_id(&self) -> u64 {
        self.next_reqid.fetch_add(1, Ordering::Relaxed)
    }

    /// Send a JSON request, wait for the matching response, return it.
    fn send_request(&self, payload: Value) -> AppResult<Value> {
        // If the connection is broken — the daemon was replaced during an
        // Octopush update, the socket EOF'd, or we fell back to the stub client
        // at startup — try to heal it once before giving up. `try_reconnect`
        // re-runs `ensure_daemon_running` (restarting the daemon if needed) and
        // reconnects the socket. We read the flag into a local first so the
        // lock is released before calling `try_reconnect` (parking_lot's Mutex
        // is not reentrant).
        //
        // One heal at a time: two threads that both saw `broken` would each
        // reconnect and re-attach every pane, sending the missed output twice
        // and leaving the first heal's in-flight requests to time out on its
        // superseded reader. The second waits for the first, then finds the
        // connection healed.
        let is_broken = || self.inner.lock().broken.load(Ordering::SeqCst);
        if is_broken() {
            let _heal = self.heal.lock();
            if is_broken() {
                let _ = self.try_reconnect();
            }
        }
        self.request(payload).and_then(daemon_answer)
    }

    /// Sends a request on the current connection, without healing it, and
    /// returns the daemon's answer as is, an `error` answer included.
    fn request(&self, payload: Value) -> AppResult<Value> {
        self.request_as(self.next_id(), payload)
    }

    /// [`Self::request`] under a reqid the caller took from `next_id`.
    fn request_as(&self, reqid: u64, mut payload: Value) -> AppResult<Value> {
        // Still broken after `send_request`'s heal attempt: surface the error.
        {
            let inner = self.inner.lock();
            if inner.broken.load(Ordering::SeqCst) {
                return Err(AppError::Other("daemon connection is broken".into()));
            }
        }

        payload["reqid"] = Value::Number(reqid.into());

        // Register waiter before writing to avoid race.
        let (tx, rx) = stdmpsc::sync_channel::<Value>(1);
        {
            let inner = self.inner.lock();
            inner.pending.lock().insert(reqid, tx);
        }

        // Write the request.
        let mut line = serde_json::to_vec(&payload)?;
        line.push(b'\n');
        {
            let inner = self.inner.lock();
            let Some(stream) = inner.stream.as_ref() else {
                return Err(AppError::Other("daemon unavailable".into()));
            };
            let mut w = stream; // Write is implemented for &UnixStream
            if let Err(e) = w.write_all(&line) {
                inner.broken.store(true, Ordering::SeqCst);
                return Err(AppError::Other(format!("write to daemon: {e}")));
            }
        }

        // Wait for response (5-second timeout to avoid deadlock on daemon hang).
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| AppError::Other("daemon response timeout".into()))
    }
}

/// The daemon's answer to a request, an `error` answer as an `Err`.
fn daemon_answer(resp: Value) -> AppResult<Value> {
    if let Some(msg) = resp["message"].as_str() {
        if resp["type"].as_str() == Some("error") {
            return Err(AppError::Other(format!("daemon error: {msg}")));
        }
    }
    Ok(resp)
}

// ---------------------------------------------------------------------------
// Background reader thread
// ---------------------------------------------------------------------------

fn run_reader(
    reader: BufReader<UnixStream>,
    pending: Arc<Mutex<ReqMap>>,
    events: Arc<Mutex<EventMap>>,
    broken: Arc<AtomicBool>,
    my_gen: u64,
    generation: Arc<AtomicU64>,
) {
    use base64::Engine as _;

    for line_result in reader.lines() {
        let line = match line_result {
            Ok(l) => l,
            Err(e) => {
                tracing::warn!(error = %e, "daemon reader: I/O error");
                break;
            }
        };
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }

        let v: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e, raw = %line, "daemon reader: JSON parse error");
                continue;
            }
        };

        // Determine if this is a Response (has "type") or an Event (has "event").
        if v["event"].is_string() {
            // It's a streaming event; dispatch to per-terminal listeners.
            let id = v["id"].as_str().unwrap_or("").to_string();
            let event = match v["event"].as_str() {
                Some("data") => {
                    let seq = v["seq"].as_u64().unwrap_or(0);
                    let bytes = v["bytes"]
                        .as_str()
                        .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
                        .unwrap_or_default();
                    TermEvent::Data { seq, bytes }
                }
                Some("exit") => {
                    let code = v["code"].as_i64().map(|c| c as i32);
                    TermEvent::Exit { code }
                }
                Some("error") => {
                    let message = v["message"].as_str().unwrap_or("").to_string();
                    TermEvent::Error { message }
                }
                Some("attention") => TermEvent::Attention,
                Some("foreground") => {
                    let busy = v["busy"].as_bool().unwrap_or(false);
                    let command = v["command"].as_str().map(str::to_string);
                    // Absent from daemons that predate it.
                    let job = parse_foreground_job(&v);
                    TermEvent::Foreground { busy, command, job }
                }
                Some("replay_done") => TermEvent::ReplayDone { next_seq: v["next_seq"].as_u64() },
                _ => continue,
            };

            // Route to the single current subscriber for this id. The send
            // fails only when the channel is gone (the receiver was dropped —
            // i.e. superseded by a newer attach, or the pane unmounted): then
            // remove the dead entry. Never for a subscriber that is merely
            // behind (#1739, see `EventMap`). The subscriber notes how far it
            // got, for a re-attach after a reconnect (#1743).
            let seq = match &event {
                TermEvent::Data { seq, .. } => Some(*seq),
                _ => None,
            };
            let replay_done = matches!(event, TermEvent::ReplayDone { .. });
            let mut ev_map = events.lock();
            if let Some(sub) = ev_map.get_mut(&id) {
                if sub.drops(&event) {
                    continue;
                }
                if !sub.deliver(event) {
                    ev_map.remove(&id);
                } else if let Some(seq) = seq {
                    sub.delivered(seq);
                } else if replay_done {
                    sub.replay_done(v["next_seq"].as_u64());
                }
            }
        } else if v["type"].is_string() {
            // It's a response; dispatch to the reqid waiter.
            let reqid = v["reqid"].as_u64();
            if let Some(id) = reqid {
                // An attach's answer: its subscriber shows output from here
                // on (`Subscriber::awaiting`).
                for sub in events.lock().values_mut().filter(|s| s.awaiting == Some(id)) {
                    sub.awaiting = None;
                }
                if let Some(tx) = pending.lock().remove(&id) {
                    let _ = tx.send(v);
                }
            } else {
                tracing::warn!(raw = %line, "daemon reader: response with no reqid, dropping");
            }
        } else {
            tracing::debug!(raw = %line, "daemon reader: unknown message shape");
        }
    }

    // EOF epilogue. The generation check (under the pending lock, which
    // try_reconnect holds while bumping) distinguishes a genuine connection
    // loss from this reader being superseded by a reconnect: a superseded
    // reader was woken by the reconnect's shutdown() and must exit silently —
    // the broken flag and pending map now belong to the new connection.
    let mut pend = pending.lock();
    if generation.load(Ordering::SeqCst) != my_gen {
        tracing::debug!("daemon reader: superseded by reconnect — exiting");
        return;
    }
    tracing::warn!("daemon reader: EOF — connection lost");
    broken.store(true, Ordering::SeqCst);

    // Wake all pending waiters with an error so callers don't block forever.
    // `connection_closed` tells it from an error the daemon answered.
    for (_, tx) in pend.drain() {
        let _ = tx.send(serde_json::json!({
            "type": "error",
            "message": "daemon connection closed",
            "connection_closed": true
        }));
    }
}

// ---------------------------------------------------------------------------
// Locale default for spawned shells
// ---------------------------------------------------------------------------

/// The UTF-8 locale a PTY shell falls back to when nothing else names one.
/// `en_US.UTF-8` ships with every macOS; `C.UTF-8` with every modern glibc/musl.
pub(crate) const UTF8_LOCALE: &str = if cfg!(target_os = "macos") {
    "en_US.UTF-8"
} else {
    "C.UTF-8"
};

/// Which locale variable (if any) a PTY shell must be handed so its effective
/// `LC_CTYPE` is UTF-8. `get` looks a variable up in the environment the shell
/// is about to inherit.
///
/// Why this exists: a GUI app launched from Finder/Dock gets no `LANG`/`LC_*`
/// at all (only Terminal.app/iTerm2 set them, for their own shells), the PTY
/// daemon only passes those variables through when they exist, and a login
/// `zsh` does not invent them. The shell then runs in the `C` locale, where
/// locale-aware tools treat bytes as the legacy system encoding (Mac Roman):
/// `pbcopy` — which Claude Code's fullscreen renderer runs for its
/// copy-on-select — turns `ó` into `√≥` on the clipboard, in every app.
///
/// Rules, mirroring `setlocale` precedence (`LC_ALL` > `LC_CTYPE` > `LANG`;
/// an empty value counts as unset, as libc treats it):
/// - `LC_ALL` set → leave everything alone: it is an explicit global override
///   and would beat anything set here anyway.
/// - effective ctype (`LC_CTYPE`, else `LANG`) already names UTF-8 → nothing.
/// - neither set → set `LANG` (what Terminal.app does), so messages and
///   formats follow too.
/// - otherwise → set only `LC_CTYPE`, the narrowest fix: a non-UTF-8 `LANG`
///   keeps governing messages/formats, and a non-UTF-8 `LC_CTYPE` is
///   overridden because it breaks every byte→text boundary in the shell.
pub(crate) fn utf8_locale_fixup<F>(get: F) -> Option<(&'static str, &'static str)>
where
    F: Fn(&str) -> Option<String>,
{
    fn is_utf8(v: &str) -> bool {
        let v = v.to_ascii_lowercase();
        v.contains("utf-8") || v.contains("utf8")
    }
    let var = |k: &str| get(k).filter(|v| !v.trim().is_empty());

    if var("LC_ALL").is_some() {
        return None;
    }
    let ctype = var("LC_CTYPE");
    let lang = var("LANG");
    if ctype.as_deref().or(lang.as_deref()).is_some_and(is_utf8) {
        return None;
    }
    if ctype.is_none() && lang.is_none() {
        Some(("LANG", UTF8_LOCALE))
    } else {
        Some(("LC_CTYPE", UTF8_LOCALE))
    }
}

/// `env` as the daemon should receive it for a spawn: the caller's variables,
/// this process's own `LANG`/`LC_ALL`/`LC_CTYPE` where the caller set none,
/// and a UTF-8 locale when the result still names none (see
/// [`utf8_locale_fixup`]).
///
/// Forwarding the app's own locale matters because the shell otherwise
/// inherits the *daemon's* environment, and the daemon — spawned by whichever
/// app launch came first and kept alive across updates — may have been started
/// with a different one (a Finder launch has none; a dev launch from a
/// terminal has the user's). Caller env wins in the daemon
/// (`server.rs::cmd_spawn` merges it last), so sending the variables
/// explicitly makes the outcome depend on this app, not on history. The one
/// thing this can't beat is an `LC_ALL` in the daemon's own environment; that
/// daemon was launched with it on purpose.
///
/// Done here, on the app side, rather than only in the daemon's `cmd_spawn`,
/// so the fix also lands on a daemon binary that predates it — the daemon
/// deliberately survives app updates, so that is the common case right after
/// one.
pub(crate) fn with_utf8_locale(env: &HashMap<String, String>) -> HashMap<String, String> {
    with_utf8_locale_from(env, |k| std::env::var(k).ok())
}

/// [`with_utf8_locale`] with the process environment injected, so tests don't
/// depend on the runner's own locale.
pub(crate) fn with_utf8_locale_from<F>(
    env: &HashMap<String, String>,
    process_var: F,
) -> HashMap<String, String>
where
    F: Fn(&str) -> Option<String>,
{
    let mut env = env.clone();
    for key in ["LANG", "LC_ALL", "LC_CTYPE"] {
        if env.contains_key(key) {
            continue;
        }
        if let Some(v) = process_var(key).filter(|v| !v.trim().is_empty()) {
            env.insert(key.to_string(), v);
        }
    }
    if let Some((k, v)) = utf8_locale_fixup(|k| env.get(k).cloned()) {
        env.insert(k.to_string(), v.to_string());
    }
    env
}

// ---------------------------------------------------------------------------
// Tests
//
// These tests start the daemon as an external process (since the server code
// lives in the bin crate, not the lib crate).  We build the daemon binary
// before running — `cargo test` in the workspace takes care of this.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;
    use std::collections::HashMap;
    use std::fs;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::time::Duration;
    use tempfile::TempDir;

    /// Start the daemon binary on a given socket path (via env var override).
    ///
    /// The daemon reads `HOME` to locate its socket.  We override `HOME` to
    /// point at a temp directory so tests are isolated from each other and
    /// from the real daemon.
    fn start_daemon_process(home: &std::path::Path) -> std::process::Child {
        // Find the daemon binary (sibling of current exe or in target/debug).
        let daemon_bin = find_daemon_bin();

        let child = Command::new(&daemon_bin)
            .env("HOME", home)
            // Use a very short auto-exit timer so the daemon stops after tests.
            .env("OCTOPUSH_PTY_AUTO_EXIT_SECS", "10")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("failed to spawn daemon binary");

        // Give daemon time to start.
        std::thread::sleep(Duration::from_millis(200));
        child
    }

    fn find_daemon_bin() -> PathBuf {
        crate::test_support::pty_server_bin()
    }

    /// Poll the socket until ready or timeout.
    fn wait_for_socket(sock: &PathBuf, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if sock.exists() && std::os::unix::net::UnixStream::connect(sock).is_ok() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    #[serial]
    fn client_spawn_write_exit_flow() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );

        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        // Spawn a shell.
        let env = HashMap::new();
        let pid = client
            .spawn("tc-flow", "/tmp", &env, Some("/bin/sh"), 24, 80)
            .expect("spawn");
        assert!(pid > 0, "expected non-zero pid, got {pid}");

        // Attach before sending input so we catch all output.
        let rx = client.attach("tc-flow", 0).expect("attach");

        // Send `echo hi` + `exit`.
        client.write("tc-flow", b"echo hi\nexit\n").expect("write");

        // Collect events until we see "hi" in data or get exit.
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        let mut found_hi = false;
        let mut found_exit = false;
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(TermEvent::Data { bytes, .. }) => {
                    let text = String::from_utf8_lossy(&bytes);
                    if text.contains("hi") {
                        found_hi = true;
                    }
                }
                Ok(TermEvent::Exit { .. }) => {
                    found_exit = true;
                    break;
                }
                Ok(TermEvent::Error { message }) => {
                    if !message.is_empty() {
                        panic!("unexpected error event: {message}");
                    }
                }
                Ok(TermEvent::Attention) => {
                    // Daemon-driven attention pings — not under test here.
                }
                Ok(TermEvent::Foreground { .. }) => {
                    // Foreground busy transitions — not under test here.
                }
                Ok(TermEvent::ReplayDone { .. }) | Ok(TermEvent::Reattaching { .. }) => {
                    // Replay markers — not under test here.
                }
                Err(_) => {}
            }
        }

        daemon.kill().ok();
        assert!(found_hi, "expected 'hi' in PTY output");
        assert!(found_exit, "expected exit event after shell exits");
    }

    /// `job` and `features` as a daemon that has them sends them, and as one
    /// that predates them doesn't.
    #[test]
    fn parses_the_foreground_job_and_the_daemon_features() {
        let ev = serde_json::json!({"event": "foreground", "id": "t", "busy": false,
            "job": {"pgid": 300, "shell": false, "command": "claude"}});
        assert_eq!(
            parse_foreground_job(&ev),
            Some(ForegroundJob { pgid: 300, shell: false, command: Some("claude".into()) })
        );
        let shell = serde_json::json!({"job": {"pgid": 100, "shell": true}});
        assert_eq!(parse_foreground_job(&shell), Some(ForegroundJob { pgid: 100, shell: true, command: None }));
        assert_eq!(parse_foreground_job(&serde_json::json!({"busy": true})), None);
        assert_eq!(parse_foreground_job(&serde_json::json!({"job": null})), None);

        let v = serde_json::json!({"type": "version", "protocol_version": 2, "features": ["foreground_job"]});
        assert_eq!(parse_features(&v), vec![FEATURE_FOREGROUND_JOB.to_string()]);
        let old = serde_json::json!({"type": "version", "protocol_version": 2, "version": "0.4.87"});
        assert!(parse_features(&old).is_empty());
    }

    /// #1795: a daemon from v0.4.88 on sends `replay_done` after every
    /// replay, whether or not it lists it (it listed it only from v0.4.209),
    /// so its version alone says so; one from before, or whose version can't
    /// be read as a plain release, is not counted on. What a daemon lists
    /// counts as before.
    #[test]
    fn knows_by_its_version_that_a_daemon_ends_its_replay() {
        let marks = |version: serde_json::Value, features: &[&str]| {
            let answer = serde_json::json!({"type": "version", "protocol_version": 2, "version": version, "features": features});
            features_mark_replay_end(&parse_features(&answer))
        };
        assert!(!marks("0.4.87".into(), &[]));
        assert!(marks("0.4.88".into(), &[]));
        assert!(marks("0.4.173".into(), &[]));
        assert!(marks("0.5.0".into(), &[]));
        assert!(marks("1.0.0".into(), &[]));
        assert!(!marks("0.3.999".into(), &[]));
        for unread in ["test", "", "0.4", "0.4.88.1", "0.4.88-beta.1", "v0.4.88", "0.4.x", "0.4.+88", "0..88"] {
            assert!(!marks(unread.into(), &[]), "{unread:?}");
        }
        assert!(!marks(serde_json::Value::Null, &[]));
        assert!(!marks(88.into(), &[]));
        // The list counts whatever the version says.
        assert!(marks("test".into(), &["replay_done"]));
        assert!(marks("0.4.87".into(), &["foreground_job"]));
        assert!(!marks("0.4.87".into(), &["something_else"]));
        // Inferred once, never listed twice.
        let answer = serde_json::json!({"version": "0.4.209", "features": ["foreground_job", "replay_done"]});
        assert_eq!(parse_features(&answer), ["foreground_job", "replay_done"]);
        let answer = serde_json::json!({"version": "0.4.120"});
        assert_eq!(parse_features(&answer), [FEATURE_REPLAY_DONE]);
    }

    /// A connection's features are kept for that connection only, and only
    /// when the answer came from it; a failed ask (never `put`) is asked
    /// again.
    #[test]
    fn keeps_the_daemon_features_per_connection() {
        let mut cache = FeatureCache::default();
        assert_eq!(cache.get(0), None);
        cache.put(0, 0, vec![FEATURE_FOREGROUND_JOB.to_string()]);
        assert_eq!(cache.get(0), Some(vec![FEATURE_FOREGROUND_JOB.to_string()]));
        // A reconnect may have reached another daemon.
        assert_eq!(cache.get(1), None);
        // An answer from a connection that changed while it was asked is not kept.
        cache.put(1, 2, vec![]);
        assert_eq!(cache.get(2), None);
        assert_eq!(cache.get(0), Some(vec![FEATURE_FOREGROUND_JOB.to_string()]));
        cache.put(2, 2, vec![]);
        assert_eq!(cache.get(2), Some(vec![]));
    }

    /// The bundled daemon says it reports the foreground job, and does: the
    /// shell first, a command's own job while it runs, the shell again; in a
    /// nested shell, chained commands one after the other and then the
    /// nested shell, which is a job of its own, not the session's shell.
    #[test]
    #[serial]
    fn daemon_reports_the_foreground_job() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );
        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();
        let features = client.daemon_features().expect("version");
        assert!(features.iter().any(|f| f == FEATURE_FOREGROUND_JOB), "features: {features:?}");
        // Asked again on the same connection: the kept answer.
        assert!(client.reports_foreground_job());

        let env = HashMap::new();
        client.spawn("tc-job", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        let rx = client.attach("tc-job", 0).expect("attach");

        // Waits for the next `foreground` event whose job satisfies `want`.
        let next_job = |want: &dyn Fn(&ForegroundJob) -> bool, secs: u64| -> Option<ForegroundJob> {
            let deadline = std::time::Instant::now() + Duration::from_secs(secs);
            while std::time::Instant::now() < deadline {
                if let Ok(TermEvent::Foreground { job: Some(job), .. }) = rx.recv_timeout(Duration::from_millis(200)) {
                    if want(&job) {
                        return Some(job);
                    }
                }
            }
            None
        };

        let first = next_job(&|j| j.shell, 5);
        assert!(first.is_some(), "expected the shell as the first job");
        client.write("tc-job", b"sleep 4\n").expect("write");
        let sleeping = next_job(&|j| !j.shell, 6).expect("expected the command's own job");
        assert!(
            sleeping.command.as_deref().is_some_and(|c| c.starts_with("sleep")),
            "job: {sleeping:?}"
        );
        assert!(next_job(&|j| j.shell, 8).is_some(), "expected the shell back as the job");

        // A nested shell, then `sleep 3; sleep 4` in it, then its prompt.
        client.write("tc-job", b"/bin/sh -i\n").expect("write");
        let nested = next_job(&|j| !j.shell, 6).expect("expected the nested shell as the job");
        client.write("tc-job", b"sleep 3; sleep 4\n").expect("write");
        let second = next_job(&|j| j.command.as_deref() == Some("sleep 4"), 10);
        assert!(second.is_some(), "expected the second command as the job");
        let back = next_job(&|j| j.pgid == nested.pgid, 8).expect("expected the nested shell back");
        assert!(!back.shell, "the nested shell is not the session's shell: {back:?}");
        client.write("tc-job", b"exit\n").expect("write");
        assert!(next_job(&|j| j.shell, 8).is_some(), "expected the session's shell back");
        daemon.kill().ok();
    }

    #[test]
    #[serial]
    fn client_self_heals_after_daemon_death() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        // Point THIS process's $HOME at the temp dir so the self-heal's
        // `ensure_daemon_running()` targets the temp socket — not the real
        // `~/.octopush` daemon on the dev machine.
        std::env::set_var("HOME", home);
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );

        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        // Verify basic comms work.
        assert!(client.list_terminals().expect("list before kill").is_empty());

        // Kill the daemon + clear its socket → the client's connection breaks.
        daemon.kill().ok();
        let _ = daemon.wait();
        fs::remove_file(&sock_path).ok();
        // Let the reader thread notice EOF and mark the connection broken.
        std::thread::sleep(Duration::from_millis(200));

        // Self-heal: the next call must transparently respawn the daemon and
        // reconnect (returning Ok), NOT stay "daemon connection is broken".
        let healed = client.list_terminals();
        assert!(
            healed.is_ok(),
            "expected the client to self-heal after daemon death, got {healed:?}"
        );
        assert!(healed.unwrap().is_empty());

        // Clean up the daemon the heal respawned (detached → kill via pid file).
        if let Ok(pid_str) = fs::read_to_string(base.join("pty-server.pid")) {
            if let Ok(pid) = pid_str.trim().parse::<i32>() {
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
            }
        }
    }

    /// Waits until the client's reader has seen its connection end.
    fn wait_broken(client: &DaemonClient) {
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while !client.inner.lock().broken.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline, "the client never saw its connection end");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Regression (#1743): when the connection to the daemon drops and comes
    /// back, an open pane's subscriber is attached to the new connection and
    /// keeps receiving output, without its history again. #1752: each pane
    /// is re-attached once per heal (one `Reattaching`, one `ReplayDone`),
    /// and told the bundled daemon marks where that replay ends.
    #[test]
    #[serial]
    fn reconnect_reattaches_open_panes() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        // The reconnect's `ensure_daemon_running()` must find this daemon.
        std::env::set_var("HOME", home);
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );
        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        let env = HashMap::new();
        client.spawn("tc-heal", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        client.spawn("tc-heal-2", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        let rx = client.attach("tc-heal", 0).expect("attach");
        let rx2 = client.attach("tc-heal-2", 0).expect("attach");
        client.write("tc-heal", b"echo BEFORE_$((1+1))\n").expect("write");
        assert!(
            saw_data_containing(&rx, "BEFORE_2", Duration::from_secs(5)),
            "expected output before the drop"
        );
        drain(&rx);
        drain(&rx2);

        // The connection drops; the daemon and its shell live on.
        client
            .inner
            .lock()
            .stream
            .as_ref()
            .unwrap()
            .shutdown(std::net::Shutdown::Both)
            .unwrap();
        wait_broken(&client);

        // The next request reconnects; the pane must hear the shell again.
        client.write("tc-heal", b"echo AFTER_$((2+3))\n").expect("write after reconnect");
        let (got, after) = collect_events(&rx, "AFTER_5", Duration::from_secs(5));
        let (got2, _) = collect_events(&rx2, "", Duration::from_millis(500));

        client.kill("tc-heal", "KILL").ok();
        client.kill("tc-heal-2", "KILL").ok();
        daemon.kill().ok();

        assert!(after.contains("AFTER_5"), "the pane stopped updating after the reconnect: {after:?}");
        assert!(!after.contains("BEFORE_2"), "the re-attach replayed history the pane already shows: {after:?}");
        for events in [&got, &got2] {
            let reattaching: Vec<&TermEvent> =
                events.iter().filter(|e| matches!(e, TermEvent::Reattaching { .. })).collect();
            assert!(
                matches!(reattaching.as_slice(), [TermEvent::Reattaching { marked: true }]),
                "expected one re-attach, told its replay's end is marked: {events:?}"
            );
            let dones = events.iter().filter(|e| matches!(e, TermEvent::ReplayDone { .. })).count();
            assert_eq!(dones, 1, "expected one replay_done per pane per heal: {events:?}");
        }
    }

    /// Collects a receiver's events for `timeout`, or until its output holds
    /// `needle` (never, when it is empty); then what arrives in the next
    /// 300 ms, so a duplicate right behind is caught too.
    fn collect_events(rx: &stdmpsc::Receiver<TermEvent>, needle: &str, timeout: Duration) -> (Vec<TermEvent>, String) {
        let mut deadline = std::time::Instant::now() + timeout;
        let mut got = Vec::new();
        let mut text = String::new();
        let mut found = false;
        while std::time::Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(50)) {
                if let TermEvent::Data { bytes, .. } = &ev {
                    text.push_str(&String::from_utf8_lossy(bytes));
                }
                got.push(ev);
            }
            if !found && !needle.is_empty() && text.contains(needle) {
                found = true;
                deadline = std::time::Instant::now() + Duration::from_millis(300);
            }
        }
        (got, text)
    }

    /// #1743 review: while the connection is down the shell prints more than
    /// the daemon's 64 KiB ring holds. The re-attach must not feed the disk
    /// log (the pane's whole history) back into the pane: the pane is told
    /// it is re-attaching, gets the newest of the missed output from the
    /// ring, then `ReplayDone`, then live output.
    #[test]
    #[serial]
    fn reconnect_after_more_than_the_ring_holds_replays_no_disk_history() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        std::env::set_var("HOME", home);
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );
        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        let env = HashMap::new();
        client.spawn("tc-gap", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        let rx = client.attach("tc-gap", 0).expect("attach");
        // ~170 KB of output, printed once the connection is down.
        client
            .write("tc-gap", b"echo BEFORE_$((1+1)); sleep 2; seq 1 30000; echo GAP_$((3+4))\n")
            .expect("write");
        assert!(
            saw_data_containing(&rx, "BEFORE_2", Duration::from_secs(5)),
            "expected output before the drop"
        );
        drain(&rx);

        client
            .inner
            .lock()
            .stream
            .as_ref()
            .unwrap()
            .shutdown(std::net::Shutdown::Both)
            .unwrap();
        wait_broken(&client);
        std::thread::sleep(Duration::from_secs(4));

        client.write("tc-gap", b"echo AFTER_$((2+3))\n").expect("write after reconnect");
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        let mut got = Vec::new();
        let mut text = String::new();
        while std::time::Instant::now() < deadline && !text.contains("AFTER_5") {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(100)) {
                if let TermEvent::Data { bytes, .. } = &ev {
                    text.push_str(&String::from_utf8_lossy(bytes));
                }
                got.push(ev);
            }
        }

        client.kill("tc-gap", "KILL").ok();
        daemon.kill().ok();

        let reattaching = got.iter().position(|e| matches!(e, TermEvent::Reattaching { .. }));
        let done = got.iter().position(|e| matches!(e, TermEvent::ReplayDone { .. }));
        assert!(reattaching.is_some(), "the pane was never told it is re-attaching: {got:?}");
        assert!(done > reattaching, "no replay_done after the re-attach");
        assert!(
            !got.iter().any(|e| matches!(e, TermEvent::Data { seq, .. } if *seq >= DISK_REPLAY_SEQS)),
            "the re-attach replayed the disk log into the pane"
        );
        assert!(!text.contains("BEFORE_2"), "the pane's history was replayed into it");
        assert!(text.contains("GAP_7"), "the newest of the missed output is missing: {text:?}");
        assert!(text.contains("AFTER_5"), "the pane stopped updating after the reconnect");
    }

    /// #1743 review: an attach made on a broken connection heals it first,
    /// and that heal must not re-attach the subscriber the attach just
    /// registered. Otherwise the pane hears `Reattaching` and an early
    /// `ReplayDone`, and its own replay then arrives as live output.
    #[test]
    #[serial]
    fn an_attach_that_heals_the_connection_gets_its_history_once() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        std::env::set_var("HOME", home);
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );
        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        let env = HashMap::new();
        client.spawn("tc-reopen", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        let first = client.attach("tc-reopen", 0).expect("attach");
        client.write("tc-reopen", b"echo HIST_$((1+1))\n").expect("write");
        assert!(
            saw_data_containing(&first, "HIST_2", Duration::from_secs(5)),
            "expected output before the drop"
        );

        client
            .inner
            .lock()
            .stream
            .as_ref()
            .unwrap()
            .shutdown(std::net::Shutdown::Both)
            .unwrap();
        wait_broken(&client);

        // The pane is opened again while the connection is down.
        let rx = client.attach("tc-reopen", 0).expect("attach on a broken connection");
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        let mut got = Vec::new();
        while std::time::Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(100)) {
                got.push(ev);
            }
        }

        client.kill("tc-reopen", "KILL").ok();
        daemon.kill().ok();

        assert!(
            !got.iter().any(|e| matches!(e, TermEvent::Reattaching { .. })),
            "the attach's own subscriber was re-attached: {got:?}"
        );
        let dones: Vec<usize> = got
            .iter()
            .enumerate()
            .filter(|(_, e)| matches!(e, TermEvent::ReplayDone { .. }))
            .map(|(i, _)| i)
            .collect();
        assert_eq!(dones.len(), 1, "expected exactly one replay_done: {got:?}");
        let history: String = got[..dones[0]]
            .iter()
            .filter_map(|e| match e {
                TermEvent::Data { bytes, .. } => Some(String::from_utf8_lossy(bytes).into_owned()),
                _ => None,
            })
            .collect();
        assert_eq!(history.matches("HIST_2").count(), 1, "the history must arrive once, as history: {history:?}");
    }

    /// A reconnect that reaches a new daemon, which no longer runs the
    /// pane's terminal, ends the pane's subscriber instead of leaving it
    /// silent forever.
    #[test]
    #[serial]
    fn reconnect_to_a_new_daemon_ends_lost_panes() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        std::env::set_var("HOME", home);
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );
        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        let env = HashMap::new();
        client.spawn("tc-lost", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        let rx = client.attach("tc-lost", 0).expect("attach");
        drain(&rx);

        daemon.kill().ok();
        let _ = daemon.wait();
        fs::remove_file(&sock_path).ok();
        wait_broken(&client);

        // Heals onto a fresh daemon, which doesn't know `tc-lost`.
        assert!(client.list_terminals().is_ok(), "expected the client to heal");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut ended = false;
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(TermEvent::Error { .. }) => {
                    ended = true;
                    break;
                }
                Ok(_) => {}
                Err(stdmpsc::RecvTimeoutError::Timeout) => {}
                Err(stdmpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        if let Ok(pid_str) = fs::read_to_string(base.join("pty-server.pid")) {
            if let Ok(pid) = pid_str.trim().parse::<i32>() {
                unsafe {
                    libc::kill(pid, libc::SIGTERM);
                }
            }
        }
        assert!(ended, "the lost pane's subscriber never heard its terminal is gone");
    }

    /// #1752: a shell that exits while the connection is down (same daemon)
    /// ends its pane after the heal: the missed output first, then `Exit`.
    #[test]
    #[serial]
    fn reconnect_ends_a_pane_whose_shell_exited_meanwhile() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        std::env::set_var("HOME", home);
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );
        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        let env = HashMap::new();
        client.spawn("tc-gone", "/tmp", &env, Some("/bin/sh"), 24, 80).expect("spawn");
        let rx = client.attach("tc-gone", 0).expect("attach");
        client
            .write("tc-gone", b"echo BEFORE_$((1+1)); sleep 1; echo LAST_$((3+4)); exit\n")
            .expect("write");
        assert!(
            saw_data_containing(&rx, "BEFORE_2", Duration::from_secs(5)),
            "expected output before the drop"
        );

        client
            .inner
            .lock()
            .stream
            .as_ref()
            .unwrap()
            .shutdown(std::net::Shutdown::Both)
            .unwrap();
        wait_broken(&client);
        // The shell prints its last line and exits while nobody listens.
        std::thread::sleep(Duration::from_secs(2));

        assert!(client.list_terminals().is_ok(), "expected the client to heal");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut text = String::new();
        let mut exited = false;
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(TermEvent::Data { bytes, .. }) => text.push_str(&String::from_utf8_lossy(&bytes)),
                Ok(TermEvent::Exit { .. }) => {
                    exited = true;
                    break;
                }
                Ok(_) | Err(stdmpsc::RecvTimeoutError::Timeout) => {}
                Err(stdmpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        client.remove("tc-gone").ok();
        daemon.kill().ok();

        assert!(exited, "the pane of a shell that exited while the connection was down never heard it");
        assert!(text.contains("LAST_7"), "the exit came before the output missed meanwhile: {text:?}");
    }

    /// #1752: a new attach's subscriber drops the terminal's output that
    /// comes before the daemon answers it (sent to the attach it replaced,
    /// and replayed after the answer), then shows its history and live
    /// output as they come.
    #[test]
    fn a_new_attach_shows_nothing_before_its_answer() {
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let rx = subscribe(&events, "pane");
        events.lock().get_mut("pane").unwrap().awaiting = Some(7);
        route_lines(
            &events,
            [
                data_line("pane", 5, b"stale"),
                // Another request's answer doesn't end the wait.
                serde_json::json!({ "type": "ok", "reqid": 6 }),
                data_line("pane", 6, b"stale-2"),
                serde_json::json!({ "type": "ok", "reqid": 7 }),
                data_line("pane", 5, b"history"),
                data_line("pane", 6, b"history-2"),
                serde_json::json!({ "event": "replay_done", "id": "pane", "next_seq": 7 }),
                data_line("pane", 7, b"live"),
            ],
        );
        let got: Vec<String> = rx
            .try_iter()
            .filter_map(|ev| match ev {
                TermEvent::Data { bytes, .. } => Some(String::from_utf8(bytes).unwrap()),
                _ => None,
            })
            .collect();
        assert_eq!(got, ["history", "history-2", "live"]);
        assert_eq!(events.lock().get("pane").unwrap().awaiting, None);
    }

    /// #1752: a daemon that hangs during a heal holds it for one request
    /// timeout, not one per pane: the first re-attach that times out stops
    /// it, and the panes after it are left for the next reconnect. The
    /// "daemon" here answers `version` and never an `attach`.
    #[test]
    fn a_heal_stops_at_the_first_reattach_that_times_out() {
        use std::os::unix::net::UnixListener;

        let tmp = TempDir::new().unwrap();
        let sock = tmp.path().join("hung.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let attaches = Arc::new(Mutex::new(Vec::<String>::new()));
        {
            let attaches = Arc::clone(&attaches);
            std::thread::spawn(move || {
                let (conn, _) = listener.accept().unwrap();
                let mut w = conn.try_clone().unwrap();
                for line in BufReader::new(conn).lines() {
                    let Ok(line) = line else { break };
                    let req: Value = serde_json::from_str(&line).unwrap();
                    match req["method"].as_str() {
                        Some("version") => {
                            let resp = serde_json::json!({ "type": "version", "reqid": req["reqid"],
                                "version": "test", "protocol_version": 2, "features": ["replay_done"] });
                            writeln!(w, "{resp}").unwrap();
                        }
                        Some("attach") => attaches.lock().push(req["id"].as_str().unwrap_or("").to_string()),
                        _ => {}
                    }
                }
            });
        }
        let client = DaemonClient::connect_to(sock.to_str().unwrap()).unwrap();
        let events = Arc::clone(&client.inner.lock().events);
        let first = subscribe(&events, "a");
        let second = subscribe(&events, "b");
        let tokens: Vec<(String, u64)> =
            ["a", "b"].iter().map(|id| (id.to_string(), events.lock()[*id].token)).collect();

        let started = std::time::Instant::now();
        client.reattach_subscribers(&events, tokens);
        let took = started.elapsed();

        assert_eq!(*attaches.lock(), ["a"], "the heal went on past a hung daemon");
        assert!(took < Duration::from_secs(8), "the heal took {took:?}");
        assert!(matches!(first.try_recv(), Ok(TermEvent::Reattaching { marked: true })));
        assert!(second.try_recv().is_err(), "a pane after the timeout was told it is re-attaching");
    }

    /// A subscriber resumes after the last ring chunk it saw; disk-replay
    /// chunks (numbered down from `u64::MAX`) don't count, and without any
    /// it asks for live output only.
    #[test]
    fn a_subscriber_resumes_after_its_last_ring_chunk() {
        let (tx, _rx) = stdmpsc::channel();
        let mut sub = Subscriber::new(Sink::Stream(tx));
        assert_eq!(sub.resume_from(), u64::MAX);
        sub.delivered(u64::MAX - 3);
        assert_eq!(sub.resume_from(), u64::MAX);
        sub.delivered(7);
        sub.delivered(4);
        assert_eq!(sub.resume_from(), 8);
        sub.delivered(u64::MAX - 1);
        assert_eq!(sub.resume_from(), 8);
    }

    /// #1743 review: a pane whose history came only from the disk log still
    /// resumes where it left off: `replay_done` says where live output
    /// starts. A daemon that predates `next_seq` leaves the resume point as
    /// it was.
    #[test]
    fn a_subscriber_resumes_where_its_replay_said_live_output_starts() {
        let (tx, _rx) = stdmpsc::channel();
        let mut sub = Subscriber::new(Sink::Stream(tx));
        sub.delivered(u64::MAX - 2);
        sub.delivered(u64::MAX - 1);
        sub.replay_done(Some(40));
        assert_eq!(sub.resume_from(), 40);
        sub.delivered(40);
        assert_eq!(sub.resume_from(), 41);
        sub.replay_done(None);
        assert_eq!(sub.resume_from(), 41);
        // An older `next_seq` never moves it back.
        sub.replay_done(Some(12));
        assert_eq!(sub.resume_from(), 41);
    }

    /// #1743 review: while a subscriber is re-attached after a reconnect, the
    /// daemon's disk-log chunks (history the pane already shows, from a
    /// daemon that predates `ring_only`) never reach it; ring chunks (output
    /// it missed) and live output do. After its `replay_done`, a later
    /// attach's disk replay is delivered as usual.
    #[test]
    fn a_reattach_drops_disk_history_until_its_replay_is_done() {
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let rx = subscribe(&events, "pane");
        events.lock().get_mut("pane").unwrap().reattaching = true;
        route_lines(
            &events,
            [
                data_line("pane", u64::MAX - 2, b"old-1"),
                data_line("pane", u64::MAX - 1, b"old-2"),
                data_line("pane", 9, b"missed"),
                serde_json::json!({ "event": "replay_done", "id": "pane", "next_seq": 10 }),
                data_line("pane", 10, b"live"),
                data_line("pane", u64::MAX - 1, b"disk-after"),
            ],
        );
        let got: Vec<String> = rx
            .try_iter()
            .filter_map(|ev| match ev {
                TermEvent::Data { bytes, .. } => Some(String::from_utf8(bytes).unwrap()),
                _ => None,
            })
            .collect();
        assert_eq!(got, ["missed", "live", "disk-after"]);
        let map = events.lock();
        let sub = map.get("pane").unwrap();
        assert!(!sub.reattaching);
        assert_eq!(sub.resume_from(), 11);
    }

    /// Helper: drain any pending events on a receiver (non-blocking-ish).
    fn drain(rx: &stdmpsc::Receiver<TermEvent>) {
        while rx.recv_timeout(Duration::from_millis(50)).is_ok() {}
    }

    /// Helper: poll a receiver up to `timeout` for a `Data` event whose bytes
    /// contain `needle`. Returns true if seen.
    fn saw_data_containing(rx: &stdmpsc::Receiver<TermEvent>, needle: &str, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(TermEvent::Data { bytes, .. }) => {
                    if String::from_utf8_lossy(&bytes).contains(needle) {
                        return true;
                    }
                }
                Ok(_) => {}
                Err(_) => {}
            }
        }
        false
    }

    /// Regression test for the terminal "buffer duplicated on reopen" bug.
    ///
    /// Reopening a terminal causes a second `attach` for the same id. The
    /// daemon keeps a single attached client per session, so it sends each
    /// byte over the socket exactly once. The *client* must therefore route
    /// each event to exactly ONE subscriber — the most recent attach. If the
    /// old subscriber is left registered (the original bug), every byte is
    /// fanned out to both, so xterm writes the content twice.
    ///
    /// Assertion: after a second attach, the FIRST receiver must stop
    /// receiving live data (it has been superseded), while the second
    /// receives it exactly once.
    #[test]
    #[serial]
    fn second_attach_supersedes_first() {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path();
        let base = home.join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock_path = base.join("pty-server.sock");

        let mut daemon = start_daemon_process(home);
        assert!(
            wait_for_socket(&sock_path, Duration::from_secs(5)),
            "daemon socket did not appear"
        );

        let client = DaemonClient::connect_to(sock_path.to_str().unwrap()).unwrap();

        let env = HashMap::new();
        client
            .spawn("dup-test", "/tmp", &env, Some("/bin/sh"), 24, 80)
            .expect("spawn");

        // First attach (terminal opened once).
        let rx1 = client.attach("dup-test", 0).expect("first attach");
        // Let the shell prompt settle, then clear rx1.
        std::thread::sleep(Duration::from_millis(300));
        drain(&rx1);

        // Second attach for the SAME id (terminal closed + reopened).
        let rx2 = client.attach("dup-test", 0).expect("second attach");
        std::thread::sleep(Duration::from_millis(300));
        drain(&rx2);

        // Produce fresh output after both attaches.
        client
            .write("dup-test", b"echo SUPERSEDE_MARKER\n")
            .expect("write");

        // The current (second) subscriber must receive the marker once.
        let got_on_rx2 = saw_data_containing(&rx2, "SUPERSEDE_MARKER", Duration::from_secs(5));

        // The superseded (first) subscriber must NOT receive the marker.
        let got_on_rx1 = saw_data_containing(&rx1, "SUPERSEDE_MARKER", Duration::from_secs(1));

        client.kill("dup-test", "KILL").ok();
        daemon.kill().ok();

        assert!(got_on_rx2, "expected the active subscriber to receive output");
        assert!(
            !got_on_rx1,
            "superseded subscriber still received output — events are being duplicated across attaches"
        );
    }

    /// #1739: a pane whose forwarder falls behind (a burst of `git` progress
    /// chunks while it waited on something else) keeps its stream: every
    /// event arrives, in order, once it catches up, and its subscriber stays.
    /// It used to be dropped at the 257th queued event, and nothing ever
    /// re-attached it: the pane froze mid-output while the shell ran on. A
    /// subscriber whose receiver is gone (superseded, or the pane left) is
    /// still removed. No daemon needed: the test speaks its wire format.
    #[test]
    fn a_subscriber_that_falls_behind_keeps_every_event() {
        use std::net::Shutdown;

        let (daemon_side, app_side) = UnixStream::pair().unwrap();
        let pending: Arc<Mutex<ReqMap>> = Arc::new(Mutex::new(HashMap::new()));
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let broken = Arc::new(AtomicBool::new(false));
        let behind = subscribe(&events, "behind");
        drop(subscribe(&events, "gone"));

        let reader = {
            let (pending, events, broken) = (Arc::clone(&pending), Arc::clone(&events), Arc::clone(&broken));
            std::thread::spawn(move || {
                run_reader(BufReader::new(app_side), pending, events, broken, 0, Arc::new(AtomicU64::new(0)))
            })
        };

        // Far more than any small buffer, with nobody reading yet.
        const BURST: u64 = 2_000;
        let mut w = &daemon_side;
        for seq in 0..BURST {
            let line = serde_json::json!({ "event": "data", "id": "behind", "seq": seq, "bytes": "eA==" });
            writeln!(w, "{line}").unwrap();
        }
        writeln!(w, "{}", serde_json::json!({ "event": "data", "id": "gone", "seq": 0, "bytes": "eA==" })).unwrap();
        daemon_side.shutdown(Shutdown::Both).unwrap();
        reader.join().unwrap();

        let seqs: Vec<u64> = behind
            .try_iter()
            .filter_map(|ev| match ev {
                TermEvent::Data { seq, bytes } => {
                    assert_eq!(bytes, b"x");
                    Some(seq)
                }
                _ => None,
            })
            .collect();
        assert_eq!(seqs.len() as u64, BURST, "events were lost while the subscriber was behind");
        assert_eq!(seqs, (0..BURST).collect::<Vec<_>>());
        let map = events.lock();
        assert!(map.contains_key("behind"), "a subscriber that was only behind was dropped");
        assert!(!map.contains_key("gone"), "a subscriber whose receiver is gone must be removed");
    }

    /// #1739: the app counts on `replay_done` only from a daemon that says
    /// so, or that lists `foreground_job` (which came after the marker); a
    /// daemon that lists nothing may predate it.
    #[test]
    fn knows_which_daemons_end_their_replay() {
        let f = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(features_mark_replay_end(&f(&["replay_done"])));
        assert!(features_mark_replay_end(&f(&["foreground_job"])));
        assert!(features_mark_replay_end(&f(&["foreground_job", "replay_done"])));
        assert!(!features_mark_replay_end(&f(&[])));
        assert!(!features_mark_replay_end(&f(&["something_else"])));
    }

    /// Run `run_reader` over a socket pair: `lines` are what the daemon
    /// sends, then it hangs up. Returns once the reader has routed them all.
    fn route_lines(events: &Arc<Mutex<EventMap>>, lines: impl IntoIterator<Item = Value>) {
        use std::net::Shutdown;
        let (daemon_side, app_side) = UnixStream::pair().unwrap();
        let pending: Arc<Mutex<ReqMap>> = Arc::new(Mutex::new(HashMap::new()));
        let broken = Arc::new(AtomicBool::new(false));
        let reader = {
            let events = Arc::clone(events);
            std::thread::spawn(move || {
                run_reader(BufReader::new(app_side), pending, events, broken, 0, Arc::new(AtomicU64::new(0)))
            })
        };
        let mut w = &daemon_side;
        for line in lines {
            writeln!(w, "{line}").unwrap();
        }
        daemon_side.shutdown(Shutdown::Both).unwrap();
        reader.join().unwrap();
    }

    fn data_line(id: &str, seq: u64, bytes: &[u8]) -> Value {
        use base64::Engine as _;
        let b = base64::engine::general_purpose::STANDARD.encode(bytes);
        serde_json::json!({ "event": "data", "id": id, "seq": seq, "bytes": b })
    }

    /// #1739 review: Talk's shell holds its capture unread between commands,
    /// so a job it left running (or a flood) must not grow it without bound.
    /// The capture keeps the newest output within its limits, in order, and
    /// its subscriber stays; a pane's stream on the same reader keeps all.
    #[test]
    fn a_capture_left_unread_keeps_only_its_newest_output() {
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let limits = CaptureLimits { bytes: 64 * 1024, events: 10_000 };
        let capture = subscribe_capture(&events, "talk", limits);
        let pane = subscribe(&events, "pane");

        const CHUNKS: u64 = 1_000;
        let chunk = [b'z'; 1024];
        route_lines(
            &events,
            (0..CHUNKS).flat_map(|seq| [data_line("talk", seq, &chunk), data_line("pane", seq, &chunk)]),
        );

        // 64 KiB of 1 KiB chunks: the last 64, in order.
        let mut kept = Vec::new();
        while let Ok(ev) = capture.try_recv() {
            match ev {
                TermEvent::Data { seq, bytes } => {
                    assert_eq!(bytes.len(), 1024);
                    kept.push(seq);
                }
                other => panic!("unexpected {other:?}"),
            }
        }
        assert_eq!(kept, (CHUNKS - 64..CHUNKS).collect::<Vec<_>>());
        assert_eq!(pane.try_iter().count() as u64, CHUNKS, "a pane's stream is never capped");
        assert!(events.lock().contains_key("talk"), "a capped capture keeps its subscriber");

        // The event limit holds too, for events with no bytes.
        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let capture = subscribe_capture(&events, "talk", CaptureLimits { bytes: usize::MAX, events: 5 });
        route_lines(
            &events,
            (0..50).map(|_| serde_json::json!({ "event": "attention", "id": "talk" })),
        );
        let mut n = 0;
        while capture.try_recv().is_ok() {
            n += 1;
        }
        assert_eq!(n, 5);
    }

    /// #1747: what a capture drops is reported on the event read after it,
    /// and only there, so a reader can say where its output has a hole.
    #[test]
    fn a_capture_says_how_much_it_dropped_before_an_event() {
        let (push, rx) = test_capture(CaptureLimits { bytes: 3 * 1024, events: 100 });
        let chunk = |seq| TermEvent::Data { seq, bytes: vec![b'a'; 1024] };
        push(chunk(0));
        assert!(matches!(rx.try_recv(), Ok(TermEvent::Data { seq: 0, .. })));
        assert_eq!(rx.skipped(), 0);

        // Five chunks into room for three: 1 and 2 go.
        for seq in 1..=5 {
            push(chunk(seq));
        }
        assert!(matches!(rx.try_recv(), Ok(TermEvent::Data { seq: 3, .. })));
        assert_eq!(rx.skipped(), 2 * 1024, "the gap sits before the first event kept");
        assert!(matches!(rx.try_recv(), Ok(TermEvent::Data { seq: 4, .. })));
        assert_eq!(rx.skipped(), 0, "reported once");

        // Dropped after a read: it belongs to the next event, not the last.
        for seq in 6..=8 {
            push(chunk(seq));
        }
        assert_eq!(rx.skipped(), 0);
        assert!(matches!(rx.try_recv(), Ok(TermEvent::Data { seq: 6, .. })));
        assert_eq!(rx.skipped(), 1024);
    }

    /// A capture reads like a channel: it times out while nothing comes,
    /// ends once its subscriber is replaced (after what was left is read),
    /// and the router removes it once its receiver is gone.
    #[test]
    fn a_capture_reads_like_a_channel() {
        use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
        use std::time::Duration;

        let events: Arc<Mutex<EventMap>> = Arc::new(Mutex::new(HashMap::new()));
        let first = subscribe_capture(&events, "talk", CaptureLimits::TALK_SHELL);
        assert!(matches!(first.try_recv(), Err(TryRecvError::Empty)));
        assert!(matches!(first.recv_timeout(Duration::from_millis(20)), Err(RecvTimeoutError::Timeout)));

        // A reader waiting in recv_timeout gets an event as it arrives.
        let waiter = {
            let events = Arc::clone(&events);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                route_lines(&events, [data_line("talk", 7, b"hi")]);
            })
        };
        match first.recv_timeout(Duration::from_secs(5)) {
            Ok(TermEvent::Data { seq: 7, bytes }) => assert_eq!(bytes, b"hi"),
            other => panic!("expected the chunk, got {other:?}"),
        }
        waiter.join().unwrap();

        // Re-attached: the old capture reads what it had, then ends.
        route_lines(&events, [data_line("talk", 8, b"left")]);
        let second = subscribe_capture(&events, "talk", CaptureLimits::TALK_SHELL);
        assert!(matches!(first.try_recv(), Ok(TermEvent::Data { seq: 8, .. })));
        assert!(matches!(first.try_recv(), Err(TryRecvError::Disconnected)));
        assert!(matches!(first.recv_timeout(Duration::from_millis(20)), Err(RecvTimeoutError::Disconnected)));

        // Its receiver gone, the next event removes the subscriber.
        drop(second);
        route_lines(&events, [data_line("talk", 9, b"x")]);
        assert!(!events.lock().contains_key("talk"));
    }
}
