//! PTY lifecycle management — thin wrapper over [`DaemonClient`].
//!
//! `PtyManager` no longer owns PTYs in-process.  Every operation is proxied
//! to the `octopush-pty-server` daemon via the Unix socket.
//!
//! The public API is preserved so the rest of the codebase (commands.rs,
//! lib.rs) requires minimal changes.  The `pty://data` and `pty://exit` Tauri
//! events continue to fire with the same `{ sessionId, bytes }` /
//! `{ sessionId, code }` payloads the frontend already consumes.
//!
//! Phase 3 additions:
//! - `spawn_or_attach`: checks the daemon's live session list before spawning;
//!   reattaches if the PTY is already running (e.g. after an Octopush restart).
//! - `pty://reattached` Tauri event emitted once per successful reattach so the
//!   frontend can mark the terminal as `restored`.

use crate::error::AppResult;
use crate::pty_client::{DaemonClient, TermEvent};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

// ---------------------------------------------------------------------------
// Tauri event payloads (unchanged — frontend depends on this shape)
// ---------------------------------------------------------------------------

/// Event payload for `pty://data`
#[derive(Serialize, Clone)]
struct PtyDataEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    /// Raw bytes read from the PTY.
    bytes: Vec<u8>,
    /// True while the chunk is replayed scrollback (history shown again after
    /// a reattach), false for live output. The frontend's OSC 52 clipboard
    /// guard refuses to act on history. See `TermEvent::ReplayDone`. A chunk
    /// of the daemon's disk log is history on any attach (#1795).
    replay: bool,
    /// `replay` is exact: the daemon is known to mark where its replay ends
    /// (`DaemonClient::marks_replay_end`), or the chunk is from its disk log
    /// (`pty_client::from_disk_log`), which only a replay sends (#1795).
    /// False on a reattach to a daemon that may not mark it, where `replay`
    /// stays true for good and also covers live output; and on a fresh spawn
    /// until a reconnect re-attaches it (`TermEvent::Reattaching`, #1752).
    /// The frontend keeps xterm's answers to replayed queries out of the
    /// shell only when it is true (#1739).
    #[serde(rename = "replayEnds")]
    replay_ends: bool,
}

/// Event payload for `pty://exit`
#[derive(Serialize, Clone)]
struct PtyExitEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    code: Option<i32>,
}

/// Event payload for `pty://attention` — emitted by the daemon when a
/// session has been idle long enough after a meaningful burst of
/// output to be considered "waiting for user input."
///
/// `reason` is `idle` here; Claude Code hook signals arrive on the same event
/// as `permission` / `input` (`claude_hooks`).
#[derive(Serialize, Clone)]
struct PtyAttentionEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    reason: &'static str,
}

/// Event payload for `pty://foreground` — emitted when the PTY's foreground
/// process flips between the shell (idle) and a running command. `busy` is
/// true while a command is executing.
#[derive(Serialize, Clone)]
struct PtyForegroundEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    busy: bool,
    /// Short argv summary of the command that just took the foreground
    /// ("npm run dev"). `None` on the way back to idle, and wherever the
    /// platform can't resolve it.
    command: Option<String>,
    /// The PTY's foreground job (`{pgid, shell, command}`), working or quiet:
    /// an agent CLI parked at its prompt is not busy but is still the job.
    /// `None` (null) from a daemon that predates it. The session header
    /// follows it.
    job: Option<crate::pty_client::ForegroundJob>,
}

/// Event payload for `pty://restarted` — emitted when a terminal of a
/// workspace whose mission ships nothing, running from before the posture
/// changed, was replaced by a fresh shell behind the process barrier
/// (#1275). `cwd` is where the new shell starts.
#[derive(Serialize, Clone)]
struct PtyRestartedEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    cwd: String,
}

/// Event payload for `pty://barrier` — what the process barrier of a
/// terminal of a workspace whose mission ships nothing holds in its shell
/// (#1786). `state` is `unwrapped`: `shell`, as the OS says the terminal's
/// shell process runs it, is one whose startup files the barrier has no
/// wrapper for, so they can move the shims off the front of PATH. Sent by
/// the sweep's pass once per shell process ([`PtyManager::tell_unwrapped`]).
#[derive(Serialize, Clone)]
struct PtyBarrierEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    state: &'static str,
    shell: &'static str,
}

/// Event payload for `pty://barrier` — the credential blinds of a terminal
/// of a workspace whose mission ships nothing (#1790). `state` is `blinded`:
/// `tools`, on this Mac, find no sign-in there when they run outside the
/// check. Sent once as its shell starts ([`PtyManager::tell_blinded`]).
#[derive(Serialize, Clone)]
struct PtyBlindedEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    state: &'static str,
    tools: Vec<String>,
}

/// Event payload for `pty://reattached` — emitted once when a PTY is
/// reattached to a surviving daemon session (i.e., after an Octopush restart).
#[derive(Serialize, Clone)]
struct PtyReattachedEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
}

// ---------------------------------------------------------------------------
// EventSink — where a terminal's events go
// ---------------------------------------------------------------------------

/// Where [`PtyManager`] sends a terminal's events: the app's frontend
/// (an [`AppHandle`]), or a test's own sink.
pub trait EventSink: Clone + Send + 'static {
    fn send<P: Serialize + Clone>(&self, event: &str, payload: P);
}

impl<R: tauri::Runtime> EventSink for AppHandle<R> {
    fn send<P: Serialize + Clone>(&self, event: &str, payload: P) {
        let _ = self.emit(event, payload);
    }
}

// ---------------------------------------------------------------------------
// SpawnMode — result of spawn_or_attach
// ---------------------------------------------------------------------------

/// Indicates whether a session was freshly spawned or reattached to a
/// surviving daemon PTY.
#[derive(Debug, Clone, PartialEq)]
pub enum SpawnMode {
    /// A new shell was started in the daemon.
    Spawned { pid: u32 },
    /// An existing daemon PTY was found; scrollback is replayed from seq 0.
    Reattached,
}

// ---------------------------------------------------------------------------
// OutputHook type alias (preserved for scanner integration)
// ---------------------------------------------------------------------------

/// What a terminal's output hook is handed, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Output<'a> {
    /// A fresh shell began under the terminal's id (a spawn, or a restart
    /// behind the barrier): the daemon numbers its chunks from 0 again, so
    /// a mark kept on the earlier life's seqs no longer holds (#1805). Sent
    /// before the new life's first chunk, with that life.
    Began { life: &'a Life },
    /// A reattach to the shell the terminal runs: the life it attached to,
    /// sent before the replay's first chunk (#1808).
    Joined { life: &'a Life },
    /// A chunk and the daemon's sequence number for it, monotonic within
    /// one life — the scanner uses it to skip replayed scrollback. A chunk of
    /// the daemon's disk log is numbered down from `u64::MAX`
    /// (`pty_client::from_disk_log`).
    Data { seq: u64, bytes: &'a [u8] },
    /// The attach's replay is over (`TermEvent::ReplayDone`): it covered every
    /// seq below `next_seq` (`None` from a daemon that predates it). The
    /// scanner settles a disk-log replay here (#1799).
    ReplayDone { next_seq: Option<u64> },
}

/// Optional callback invoked with each [`Output`] of a terminal (for token
/// scanning). Args: `(session_id, output)`.
pub type OutputHook = Box<dyn Fn(&str, Output<'_>) + Send + 'static>;

// ---------------------------------------------------------------------------
// SpawnOptions (public API unchanged)
// ---------------------------------------------------------------------------

pub struct SpawnOptions {
    pub id: String,
    pub session_name: String,
    pub cwd: String,
    pub env: HashMap<String, String>,
    pub rows: u16,
    pub cols: u16,
    pub shell: Option<String>,
    /// If set, called with the session id and each [`Output`].
    pub on_output: Option<OutputHook>,
}

// ---------------------------------------------------------------------------
// PtyManager
// ---------------------------------------------------------------------------

pub struct PtyManager {
    /// Shared connection to the daemon.
    pub(crate) client: Arc<DaemonClient>,
    /// Track which session ids this manager has spawned.
    active: HashMap<String, ()>,
    /// Each terminal's reader generation: a reader thread whose generation
    /// is no longer the current one belongs to a shell that was replaced
    /// ([`Self::restart_or_attach`]), so its exit is not the terminal's.
    generations: Generations,
    /// Each terminal's shell lives (#1808): a fresh shell begins one.
    lives: Lives,
    /// The shells this manager put behind a ship-nothing barrier and the
    /// terminals it restarted behind one (#1713): what keeps a restart from
    /// feeding on itself when the OS can't say how a shell started.
    ledger: crate::ship_barrier::Ledger,
    /// How the ledger reads a shell (`ship_barrier::read_shell`; tests give
    /// their own answer).
    read: fn(u32, &str) -> crate::ship_barrier::ShellRead,
    /// What the OS shows of a shell for its proof (`ship_barrier::seen`;
    /// tests give their own answer).
    seen: fn(u32) -> crate::ship_barrier::Seen,
    /// Which shell a process runs (`ship_barrier::shell_of`; tests give
    /// their own answer).
    kind: fn(u32) -> Option<&'static str>,
}

/// What a reader scans its terminal's output for (#1787): the report of
/// the shell `pid` (the terminal's shell, never a process started inside
/// it) with `nonce`, whose proof it settles in `proofs`. `None`: the nonce
/// wasn't known at the reattach, so the ledger says whether a report counts
/// (`ship_barrier::reported_unread`, #1913).
struct Watch {
    nonce: Option<String>,
    pid: u32,
    proofs: crate::ship_barrier::Proofs,
}

/// The current reader generation of each terminal ([`PtyManager::generations`]).
type Generations = Arc<parking_lot::Mutex<HashMap<String, u64>>>;

/// Each terminal's shell lives (#1808): every fresh shell under a
/// terminal's id begins a new one, numbered by the manager under its own
/// lock, and every earlier life is over from then on. A reader hands its
/// hook the life it attached to ([`Output::Began`], [`Output::Joined`]), so
/// the token scanner tells a replaced shell's late output apart whenever
/// its engine was made. Kept per manager, so one per app: a shell the
/// daemon ran from before the app started is life 0.
#[derive(Clone, Default)]
pub struct Lives(Arc<parking_lot::Mutex<HashMap<String, LifeState>>>);

#[derive(Default)]
struct LifeState {
    number: u64,
    /// No hook has entered this life yet ([`Life::take_start`]).
    unstarted: bool,
}

impl Lives {
    /// A new life of terminal `id`: every earlier one is over from now on.
    pub fn begin(&self, id: &str) -> Life {
        let mut all = self.0.lock();
        let state = all.entry(id.to_string()).or_default();
        state.number += 1;
        state.unstarted = true;
        Life { lives: self.clone(), id: id.to_string(), number: state.number }
    }

    /// The life terminal `id` is in now.
    pub fn current(&self, id: &str) -> Life {
        let number = self.0.lock().get(id).map_or(0, |state| state.number);
        Life { lives: self.clone(), id: id.to_string(), number }
    }

    fn number(&self, id: &str) -> u64 {
        self.0.lock().get(id).map_or(0, |state| state.number)
    }
}

/// One life of one terminal's shell ([`Lives`]).
#[derive(Clone)]
pub struct Life {
    lives: Lives,
    id: String,
    number: u64,
}

impl Life {
    /// A later life of the terminal began: this shell was replaced.
    pub fn is_over(&self) -> bool {
        self.lives.number(&self.id) > self.number
    }

    /// True once per begun life, for the first to ask: the fresh shell's
    /// own hook, or an attach made for it that got there first (two
    /// spawn-or-attach calls for one pane can overlap).
    pub fn take_start(&self) -> bool {
        let mut all = self.lives.0.lock();
        match all.get_mut(&self.id) {
            Some(state) if state.number == self.number && state.unstarted => {
                state.unstarted = false;
                true
            }
            _ => false,
        }
    }
}

impl std::fmt::Debug for Life {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Life({} #{})", self.id, self.number)
    }
}

impl PartialEq for Life {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.lives.0, &other.lives.0) && self.id == other.id && self.number == other.number
    }
}

impl Eq for Life {}

impl PtyManager {
    /// Create a new manager.  The `client` is shared so that the spawner and
    /// the attach threads all use the same underlying socket.
    pub fn new(client: Arc<DaemonClient>) -> Self {
        Self {
            client,
            active: HashMap::new(),
            generations: Arc::new(parking_lot::Mutex::new(HashMap::new())),
            lives: Lives::default(),
            ledger: crate::ship_barrier::Ledger::default(),
            read: crate::ship_barrier::read_shell,
            seen: crate::ship_barrier::seen,
            kind: crate::ship_barrier::shell_of,
        }
    }

    /// Give a spawn whose `opts.env` names a ship-nothing barrier its own
    /// proof nonce (#1787, `ship_barrier::NONCE_ENV`), which the shell's
    /// report must carry, and return it. Every spawn, a restart's included,
    /// gets a fresh one, so a report of the shell it replaced never counts.
    /// `None` outside a barrier.
    fn arm(&self, opts: &mut SpawnOptions) -> Option<String> {
        crate::ship_barrier::terminal_bin(&opts.env)?;
        let nonce = crate::ship_barrier::new_nonce();
        opts.env.insert(crate::ship_barrier::NONCE_ENV.to_string(), nonce.clone());
        Some(nonce)
    }

    /// Ask the daemon to start terminal `opts.id`'s shell in `cwd`: the one
    /// spawn path, which [`Self::spawn`], [`Self::spawn_or_attach`] and the
    /// restarts ([`Self::restart_or_attach`], [`Self::restart_judged`])
    /// share (#1788), so the sessions restored at launch and the sweep's
    /// restarts start as a new terminal does. Behind a barrier it gives the
    /// spawn its nonce ([`Self::arm`]) and, when the caller names no shell,
    /// names the barrier's login wrapper (`ship_barrier::spawn_shell`),
    /// which starts the daemon's own `$SHELL` through the barrier's files.
    /// `opts.shell` stays the caller's, so the ledger notes what was asked
    /// for. Returns the shell's pid and its nonce.
    fn start(&self, opts: &mut SpawnOptions, cwd: &str) -> AppResult<(u32, Option<String>)> {
        let nonce = self.arm(opts);
        let shell = crate::ship_barrier::spawn_shell(&opts.env, opts.shell.as_deref());
        let pid = self.client.spawn(&opts.id, cwd, &opts.env, shell.as_deref(), opts.rows, opts.cols)?;
        Ok((pid, nonce))
    }

    /// What the reader of the shell just spawned as `pid` with `nonce`
    /// ([`Self::arm`]) scans for: that shell's own report.
    fn watch(&self, nonce: Option<String>, pid: u32) -> Option<Watch> {
        nonce.map(|nonce| Watch { nonce: Some(nonce), pid, proofs: self.ledger.proofs() })
    }

    /// What a reader reattached to terminal `id` scans for, when `env` names
    /// a barrier and the daemon names its process `pid` (#1787): the nonce
    /// in its shell's first environment (the leader of `pid`'s session), so
    /// a report the daemon replays proves it again after the app restarted
    /// (`Ledger::rewatch`). Read once, never waited for: when the OS doesn't
    /// show that environment yet, the sweep reads it again (#1913). A shell
    /// already watched keeps its proof, and a verdict it has is told to the
    /// new pane on the sweep's next pass.
    fn rewatch(&self, id: &str, env: &HashMap<String, String>, pid: Option<u32>) -> Option<Watch> {
        crate::ship_barrier::terminal_bin(env)?;
        let pid = pid?;
        let shell = crate::ship_barrier::session_of(pid).unwrap_or(pid);
        let nonce = self.ledger.rewatch(id, shell, (self.seen)(shell).env);
        Some(Watch { nonce, pid: shell, proofs: self.ledger.proofs() })
    }

    /// Judge the proof of each terminal in `running` (the sweep names those
    /// the daemon still runs whose mission still ships nothing) and tell
    /// the panes what changed (`pty://barrier`, #1787): a shell
    /// that hasn't reported within `ship_barrier::PROOF_WAIT`, or that an
    /// exec replaced, what a reattached shell reported before its nonce could
    /// be read (#1913), and a verdict once more to a pane opened again on its
    /// shell. Asked by the barrier sweep; never restarts anything.
    pub fn judge_proofs(&self, app: impl EventSink, running: &std::collections::HashSet<String>) {
        let notes = self.ledger.judge_proofs(std::time::Instant::now(), |id| running.contains(id), self.seen);
        for note in notes {
            app.send("pty://barrier", note);
        }
    }

    /// Note the shell just spawned for terminal `id` as `pid` (restarted
    /// behind the barrier when `restarted`) and read it once right away
    /// (`Ledger::first_read`): a kernel read that doesn't wait on the
    /// process, so it is fine under the manager's lock.
    fn note_spawn(&mut self, id: &str, opts: &SpawnOptions, pid: u32, restarted: bool) {
        if restarted {
            self.ledger.restarted(id, &opts.env, pid, opts.shell.as_deref());
        } else {
            self.ledger.spawned(id, &opts.env, pid, opts.shell.as_deref());
        }
        self.ledger.first_read(id, pid, self.read);
    }

    /// Whether terminal `id`, whose process the daemon names `pid`, must be
    /// restarted behind the ship-nothing barrier whose shims are in `bin`
    /// (#1275): never the shell this manager spawned behind it unless the OS
    /// says it started outside, and at most once per posture change ([`crate::ship_barrier::Ledger::must_restart`]).
    pub fn must_restart(&self, id: &str, pid: Option<u32>, bin: &str) -> bool {
        self.ledger.must_restart(id, pid, bin, self.read)
    }

    /// Tell terminal `id`'s pane (`pty://barrier`, `unwrapped`) when its
    /// shell, under the process the daemon names `pid`, is one the
    /// ship-nothing barrier has no wrapper for, as the OS says it runs: once
    /// per shell process and attachment ([`crate::ship_barrier::Ledger::unwrapped`]).
    /// The sweep calls it for a terminal it leaves behind the barrier.
    pub fn tell_unwrapped(&self, app: impl EventSink, id: &str, pid: Option<u32>) {
        if let Some(shell) = self.ledger.unwrapped(id, pid, self.kind) {
            app.send("pty://barrier", PtyBarrierEvent { session_id: id.to_string(), state: "unwrapped", shell });
        }
    }

    /// Tell terminal `id`'s pane (`pty://barrier`, `blinded`) which tools
    /// find no sign-in in the shell just started with `env`, when it names
    /// any (`ship_barrier::BLINDED_ENV`, #1790). Once per start: a pane
    /// attached to a shell that ran on isn't told.
    fn tell_blinded(&self, app: &impl EventSink, id: &str, env: &HashMap<String, String>) {
        let tools: Vec<String> = env.get(crate::ship_barrier::BLINDED_ENV).into_iter().flat_map(|t| t.split_whitespace()).map(str::to_string).collect();
        if !tools.is_empty() {
            app.send("pty://barrier", PtyBlindedEvent { session_id: id.to_string(), state: "blinded", tools });
        }
    }

    /// A new reader generation for `id`: every reader started before it is
    /// stale from now on.
    fn next_generation(&self, id: &str) -> u64 {
        let mut all = self.generations.lock();
        let generation = all.entry(id.to_string()).or_insert(0);
        *generation += 1;
        *generation
    }

    /// [`Self::spawn_or_attach`] for a terminal of a workspace whose mission
    /// ships nothing (its `opts.env` names the barrier,
    /// `ship_barrier::terminal_bin`), unless the daemon runs it from before
    /// the posture changed (#1275): then nothing is typed into it, it is
    /// removed, and a fresh shell starts behind the barrier where the OS says
    /// the old one sat (`ship_barrier::unheld_cwd`), attached here, and
    /// `pty://restarted` tells the pane. The old reader's exit is not
    /// forwarded. The new shell is noted as this manager's, behind the
    /// barrier, so neither this path nor the sweep restarts it again for
    /// the same posture (#1713).
    pub fn restart_or_attach(&mut self, app: impl EventSink, opts: SpawnOptions) -> AppResult<SpawnMode> {
        let here = crate::ship_barrier::unheld_cwd(&self.client, &self.ledger, &opts.id, &opts.env, &opts.cwd, self.read)
            .map_err(crate::error::AppError::Other)?;
        let Some(here) = here else { return self.spawn_or_attach(app, opts) };
        self.restart_at(app, opts, here)
    }

    /// Restart terminal `opts.id`, which the barrier sweep judged must be
    /// ([`Self::must_restart`]) while the daemon named `pid` for it, as
    /// [`Self::restart_or_attach`] does, without asking the OS again: a
    /// second read could disagree (a brief unknown would reattach the
    /// running terminal) and would warn twice (#1725). `Ok(None)` when the
    /// daemon no longer runs it as `pid` (it ended, or was restarted or
    /// spawned since), or it was restarted behind `opts.env`'s barrier since
    /// the verdict (a pane's [`Self::restart_or_attach`]; the pid alone can't
    /// tell with a daemon that names none): nothing happens, and the next
    /// sweep judges it afresh.
    pub fn restart_judged(&mut self, app: impl EventSink, opts: SpawnOptions, pid: Option<u32>) -> AppResult<Option<SpawnMode>> {
        if self.ledger.restarted_behind(&opts.id, &opts.env) {
            return Ok(None);
        }
        let live = self.client.list_terminals()?.into_iter().find(|t| t.id == opts.id && t.running);
        let Some(live) = live.filter(|t| t.pid == pid) else { return Ok(None) };
        let here = crate::ship_barrier::sat_in(live.pid, &opts.cwd);
        self.restart_at(app, opts, here).map(Some)
    }

    /// Replace terminal `opts.id`'s shell with a fresh one started in
    /// `here`, attached here, and noted as restarted behind the barrier
    /// `opts.env` names.
    fn restart_at(&mut self, app: impl EventSink, mut opts: SpawnOptions, here: String) -> AppResult<SpawnMode> {
        let id = opts.id.clone();
        let generation = self.next_generation(&id);
        self.client.remove(&id)?;
        let (pid, nonce) = self.start(&mut opts, &here)?;
        let life = self.lives.begin(&id);
        self.note_spawn(&id, &opts, pid, true);
        let watch = self.watch(nonce, pid);
        let rx = self.client.attach(&id, 0)?;
        start_reader_thread(app.clone(), id.clone(), rx, opts.on_output, watch, Begins::Fresh, life, Arc::clone(&self.generations), generation);
        self.active.insert(id.clone(), ());
        app.send("pty://restarted", PtyRestartedEvent { session_id: id.clone(), cwd: here });
        self.tell_blinded(&app, &id, &opts.env);
        Ok(SpawnMode::Spawned { pid })
    }

    /// Spawn a new PTY session via the daemon and start an attach thread that
    /// forwards events to the frontend.
    ///
    /// This is the legacy entry-point; prefer [`Self::spawn_or_attach`] for
    /// new call sites so that surviving daemon sessions are reused.
    pub fn spawn(&mut self, app: impl EventSink, mut opts: SpawnOptions) -> AppResult<()> {
        let client = Arc::clone(&self.client);
        let id = opts.id.clone();
        let cwd = opts.cwd.clone();

        // Ask the daemon to start the shell.
        let (pid, nonce) = self.start(&mut opts, &cwd)?;
        let life = self.lives.begin(&id);
        self.note_spawn(&id, &opts, pid, false);
        let watch = self.watch(nonce, pid);

        // Attach: get an event receiver for live output.
        let rx = client.attach(&id, 0)?;

        let generation = self.next_generation(&id);
        start_reader_thread(app.clone(), id.clone(), rx, opts.on_output, watch, Begins::Fresh, life, Arc::clone(&self.generations), generation);
        self.tell_blinded(&app, &id, &opts.env);

        self.active.insert(id, ());
        Ok(())
    }

    /// Spawn-or-attach: reuse an existing daemon PTY if one is already running
    /// for `opts.id`, otherwise start a new shell.
    ///
    /// On reattach the daemon replays all scrollback from seq 0, so xterm
    /// renders the prior session output as if the user never left.  A
    /// `pty://reattached` Tauri event is emitted once so the frontend can
    /// mark the terminal entry as `restored`.
    ///
    /// Returns [`SpawnMode`] indicating what happened.
    pub fn spawn_or_attach(
        &mut self,
        app: impl EventSink,
        mut opts: SpawnOptions,
    ) -> AppResult<SpawnMode> {
        let id = opts.id.clone();
        let client = Arc::clone(&self.client);

        // Check daemon for a live session with this id.
        let live_sessions = client.list_terminals().unwrap_or_default();
        let live = live_sessions
            .iter()
            .find(|s| s.id == id && s.running);

        let mode = if let Some(live) = live {
            // Reattach: the daemon already owns this PTY.
            tracing::info!(session_id = %id, "reattaching to surviving daemon PTY");
            let watch = self.rewatch(&id, &opts.env, live.pid);
            // Asked before the attach, so the replay's first chunk carries it.
            let replay_ends = client.marks_replay_end();
            let rx = client.attach(&id, 0)?;
            // The pane is new: the sweep names its shell to it again.
            self.ledger.reattached(&id);
            let generation = self.next_generation(&id);
            let life = self.lives.current(&id);
            start_reader_thread(app.clone(), id.clone(), rx, opts.on_output, watch, Begins::Reattach { marked: replay_ends }, life, Arc::clone(&self.generations), generation);
            SpawnMode::Reattached
        } else {
            // Spawn fresh.
            let cwd = opts.cwd.clone();
            let (pid, nonce) = self.start(&mut opts, &cwd)?;
            let life = self.lives.begin(&id);
            self.note_spawn(&id, &opts, pid, false);
            let watch = self.watch(nonce, pid);
            let rx = client.attach(&id, 0)?;
            let generation = self.next_generation(&id);
            start_reader_thread(app.clone(), id.clone(), rx, opts.on_output, watch, Begins::Fresh, life, Arc::clone(&self.generations), generation);
            self.tell_blinded(&app, &id, &opts.env);
            SpawnMode::Spawned { pid }
        };

        self.active.insert(id, ());
        Ok(mode)
    }

    pub fn write(&self, id: &str, data: &[u8]) -> AppResult<()> {
        self.client.write(id, data)
    }

    pub fn resize(&self, id: &str, rows: u16, cols: u16) -> AppResult<()> {
        self.client.resize(id, cols, rows)
    }

    pub fn kill(&mut self, id: &str) -> AppResult<()> {
        self.active.remove(id);
        self.client.kill(id, "TERM")
    }

    /// Permanently delete a terminal in the daemon: kills the shell if
    /// running, releases the session's fds and deletes its scrollback log.
    /// Used when the user deletes a terminal (vs. merely closing the pane).
    pub fn remove(&mut self, id: &str) -> AppResult<()> {
        self.active.remove(id);
        self.ledger.forget(id);
        self.client.remove(id)
    }

    /// Query the daemon for all live PTY sessions.
    ///
    /// Used by [`crate::commands::list_pty_sessions`] to reconcile DB-persisted
    /// terminal records with reality on startup.
    pub fn list_live_sessions(&self) -> AppResult<Vec<crate::pty_client::TerminalInfo>> {
        self.client.list_terminals()
    }

    pub fn has(&self, id: &str) -> bool {
        self.active.contains_key(id)
    }

    pub fn ids(&self) -> Vec<String> {
        self.active.keys().cloned().collect()
    }
}

// ---------------------------------------------------------------------------
// Shared reader-thread helper
// ---------------------------------------------------------------------------

/// How a reader's attachment began.
#[derive(Debug, Clone, Copy)]
enum Begins {
    /// A fresh shell: its own output is live from the start. Its attach
    /// (from seq 0) replays the new session's ring, which holds only what
    /// the new shell printed before the attach (a start-up query among it
    /// must be answered), unless the ring is still empty: then the daemon
    /// replays the terminal's disk log, which is an earlier life's output if
    /// the daemon kept one, and that is history (#1795, `start_reader_thread`).
    Fresh,
    /// A reattach: the daemon replays the session's history first. `marked`:
    /// the daemon is known to mark where that replay ends
    /// (`DaemonClient::marks_replay_end`).
    Reattach { marked: bool },
}

/// Spawn a background thread that forwards [`TermEvent`]s from `rx` to the
/// Tauri frontend as `pty://data` / `pty://exit` events.
///
/// On a reattach (`begins`), a `pty://reattached` event is fired once before
/// the normal event loop begins so the frontend can mark the terminal restored.
///
/// With a `watch`, each chunk, replayed ones included, is scanned for the
/// shell's barrier report (#1787, `ship_barrier::ReportScanner`): the first
/// one with its nonce and its shell's pid settles the terminal's proof, and
/// `pty://barrier` tells the pane what changed.
#[allow(clippy::too_many_arguments)]
fn start_reader_thread(
    app: impl EventSink,
    id: String,
    rx: std::sync::mpsc::Receiver<TermEvent>,
    on_output: Option<OutputHook>,
    watch: Option<Watch>,
    begins: Begins,
    life: Life,
    generations: Generations,
    generation: u64,
) {
    let is_reattach = matches!(begins, Begins::Reattach { .. });
    let fresh = matches!(begins, Begins::Fresh);
    let mut replay_ends = matches!(begins, Begins::Reattach { marked: true });
    // A reader whose shell was replaced: its exit isn't the terminal's.
    let replaced = move |id: &str| generations.lock().get(id).copied() != Some(generation);
    let thread_name = format!("pty-attach-{id}");
    std::thread::Builder::new()
        .name(thread_name)
        .spawn(move || {
            // The output hook (the token scanner) takes the app's database
            // lock for every chunk, and any command can hold that lock for a
            // while. It gets the chunks in order on a thread of its own, so a
            // wait there never holds back the pane's output (#1739). It ends
            // once this thread does and it has caught up.
            let hook = on_output.and_then(|hook| spawn_output_hook(&id, hook));
            // A fresh shell's seqs start at 0 again: the hook hears so
            // before its first chunk (#1805). Either way it hears which life
            // it scans (#1808).
            if let Some(hook) = &hook {
                let _ = hook.send(if fresh { Hooked::Began(life) } else { Hooked::Joined(life) });
            }
            // Signal the frontend that this is a reattach before the data
            // stream starts arriving.
            if is_reattach {
                app.send(
                    "pty://reattached",
                    PtyReattachedEvent {
                        session_id: id.clone(),
                    },
                );
            }

            // Until the daemon marks the replay done, every chunk of a
            // reattach is history. A fresh spawn starts live (a disk-log
            // chunk aside, below): its ring holds at most the shell's own
            // first prompt at attach time, and this also keeps a daemon that
            // predates `replay_done` fully working for new terminals. For a
            // reattach to such a daemon the flag
            // never clears and that pane's output stays tagged as history —
            // the safe failure: OSC 52 is ignored there until the daemon is
            // replaced, never a stale clipboard.
            let mut replaying = is_reattach;
            let mut scanner = watch.map(|w| (crate::ship_barrier::ReportScanner::new(w.nonce.as_deref().unwrap_or_default(), w.pid), w));
            // A reattach's first chunk says whether the replay reaches back
            // to the shell's start: the ring's chunk 0 does; the disk log
            // (its seqs are numbered from the top) or a ring that dropped
            // its first chunks may not hold the shell's report any more.
            let mut first = is_reattach;

            loop {
                match rx.recv() {
                    Ok(TermEvent::Data { seq, bytes }) => {
                        // A chunk of the daemon's disk log is history, and
                        // surely so, however this attach began and whether or
                        // not the daemon marks its replay's end (#1795): a
                        // fresh shell's attach replays an earlier life's log
                        // when the daemon kept one, and a reattach to a daemon
                        // that may not mark the end replays the log once the
                        // ring no longer reaches back to seq 0. Tagged exact,
                        // the pane keeps xterm's answers to the queries in it
                        // out of the shell. The ring's chunks keep the tags
                        // above: on a fresh spawn they are the new shell's own
                        // start-up output, live.
                        let logged = crate::pty_client::from_disk_log(seq);
                        app.send(
                            "pty://data",
                            PtyDataEvent {
                                session_id: id.clone(),
                                bytes: bytes.clone(),
                                replay: replaying || logged,
                                replay_ends: replay_ends || logged,
                            },
                        );
                        if let Some((scan, w)) = scanner.as_mut() {
                            if std::mem::take(&mut first) && seq == 0 {
                                crate::ship_barrier::replayed_whole(&w.proofs, &id, w.nonce.as_deref(), w.pid);
                            }
                            let note = match &w.nonce {
                                Some(nonce) => scan.feed(&bytes).and_then(|report| crate::ship_barrier::reported(&w.proofs, &id, nonce, &report)),
                                None => crate::ship_barrier::reported_unread(&w.proofs, &id, w.pid, &scan.bodies(&bytes)),
                            };
                            if let Some(note) = note {
                                app.send("pty://barrier", note);
                            }
                        }
                        // A fresh shell's disk-log chunks are an earlier
                        // life's output, scanned in that life: its numbers say
                        // nothing about this one's, so the hook never sees
                        // them (#1805).
                        if let (Some(hook), false) = (&hook, fresh && logged) {
                            let _ = hook.send(Hooked::Data(seq, bytes));
                        }
                    }
                    Ok(TermEvent::Exit { .. }) if replaced(&id) => break,
                    Ok(TermEvent::Exit { code }) => {
                        app.send(
                            "pty://exit",
                            PtyExitEvent {
                                session_id: id.clone(),
                                code,
                            },
                        );
                        break;
                    }
                    Ok(TermEvent::Error { .. }) if replaced(&id) => break,
                    Ok(TermEvent::Error { message }) => {
                        tracing::warn!(
                            session_id = %id,
                            error = %message,
                            "pty daemon event error"
                        );
                        app.send(
                            "pty://exit",
                            PtyExitEvent {
                                session_id: id.clone(),
                                code: None,
                            },
                        );
                        break;
                    }
                    // A terminal whose Claude Code reports through hooks
                    // gets its attention from them alone (while the setting is on).
                    Ok(TermEvent::Attention) if crate::claude_hooks::has_hook_signals(&id) => {}
                    Ok(TermEvent::Attention) => {
                        app.send(
                            "pty://attention",
                            PtyAttentionEvent {
                                session_id: id.clone(),
                                reason: "idle",
                            },
                        );
                    }
                    Ok(TermEvent::Foreground { busy, command, job }) => {
                        app.send(
                            "pty://foreground",
                            PtyForegroundEvent {
                                session_id: id.clone(),
                                busy,
                                command,
                                job,
                            },
                        );
                    }
                    Ok(TermEvent::ReplayDone { next_seq }) => {
                        replaying = false;
                        if let Some(ref hook) = hook {
                            let _ = hook.send(Hooked::ReplayDone(next_seq));
                        }
                    }
                    // A reconnect is attaching this pane again: what the
                    // daemon sends until its `replay_done` (the output missed
                    // while the connection was down) is history (#1743), and
                    // tagged as exact when the daemon marks its end, so the
                    // pane keeps xterm's answers to queries in it out of the
                    // shell whichever way the pane began (#1752).
                    Ok(TermEvent::Reattaching { marked }) => {
                        replaying = true;
                        replay_ends = marked;
                    }
                    Err(_) => {
                        // The event channel was closed because this attach was
                        // superseded by a newer one for the same terminal (the
                        // pane was reopened) or the subscriber was removed. This
                        // is NOT a process exit — a real PTY exit always arrives
                        // as an explicit `TermEvent::Exit` above. Terminate this
                        // stale reader thread silently so we don't emit a bogus
                        // `pty://exit` that would tear down the live pane.
                        break;
                    }
                }
            }
        })
        .ok(); // spawn failure is logged implicitly; we don't propagate
}

/// An [`Output`] on its way to the hook's thread.
enum Hooked {
    Began(Life),
    Joined(Life),
    Data(u64, Vec<u8>),
    ReplayDone(Option<u64>),
}

/// Run `hook` on its own thread for terminal `id`: it is called with each
/// output sent to the returned channel, in order, until the channel's sender
/// is dropped. `None` (logged) if the thread could not start.
fn spawn_output_hook(id: &str, hook: OutputHook) -> Option<std::sync::mpsc::Sender<Hooked>> {
    let (tx, rx) = std::sync::mpsc::channel::<Hooked>();
    let owner = id.to_string();
    let spawned = std::thread::Builder::new()
        .name(format!("pty-scan-{id}"))
        .spawn(move || {
            for out in rx {
                match out {
                    Hooked::Began(life) => hook(&owner, Output::Began { life: &life }),
                    Hooked::Joined(life) => hook(&owner, Output::Joined { life: &life }),
                    Hooked::Data(seq, bytes) => hook(&owner, Output::Data { seq, bytes: &bytes }),
                    Hooked::ReplayDone(next_seq) => hook(&owner, Output::ReplayDone { next_seq }),
                }
            }
        });
    match spawned {
        Ok(_) => Some(tx),
        Err(e) => {
            tracing::warn!(session_id = %id, error = %e, "could not start the terminal's output scanner");
            None
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::ship_barrier::ShellRead;

    /// A sink that drops every event: these tests read the ledger.
    #[derive(Clone)]
    struct Quiet;

    impl EventSink for Quiet {
        fn send<P: Serialize + Clone>(&self, _event: &str, _payload: P) {}
    }

    /// A sink that keeps the `pty://data` chunks it is sent.
    #[derive(Clone, Default)]
    struct DataRecorder(Arc<parking_lot::Mutex<Vec<Vec<u8>>>>);

    impl EventSink for DataRecorder {
        fn send<P: Serialize + Clone>(&self, event: &str, payload: P) {
            if event != "pty://data" {
                return;
            }
            let v = serde_json::to_value(payload).unwrap();
            let bytes = v["bytes"].as_array().unwrap().iter().map(|b| b.as_u64().unwrap() as u8).collect();
            self.0.lock().push(bytes);
        }
    }

    /// Poll `done` for up to `secs` seconds.
    fn eventually(secs: u64, done: impl Fn() -> bool) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
        while std::time::Instant::now() < deadline {
            if done() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        done()
    }

    /// #1739: the output hook (the token scanner) waits on the app's
    /// database lock, which any command can hold for a while. That wait must
    /// never hold back the pane's output: every chunk reaches the pane while
    /// the hook is still stuck on the first, and the hook still sees every
    /// chunk, in order, once it gets going.
    #[test]
    fn a_slow_output_hook_never_holds_back_the_panes_output() {
        const CHUNKS: u64 = 300;
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        // The hook blocks until `release` is dropped.
        let (release, held) = std::sync::mpsc::channel::<()>();
        let scanned = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hook: OutputHook = {
            let scanned = Arc::clone(&scanned);
            Box::new(move |id, out| {
                let Output::Data { seq, bytes } = out else { return };
                let _ = held.recv_timeout(std::time::Duration::from_secs(20));
                assert_eq!((id, bytes), ("slow-scan", &[b'a' + (seq % 26) as u8][..]));
                scanned.lock().push(seq);
            })
        };
        let sink = DataRecorder::default();
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("slow-scan".to_string(), 1)])));
        start_reader_thread(sink.clone(), "slow-scan".to_string(), rx, Some(hook), None, Begins::Fresh, test_life("slow-scan"), generations, 1);

        for seq in 0..CHUNKS {
            tx.send(TermEvent::Data { seq, bytes: vec![b'a' + (seq % 26) as u8] }).unwrap();
        }
        let shown = eventually(5, || sink.0.lock().len() as u64 == CHUNKS);
        assert!(
            shown,
            "the pane got {} of {CHUNKS} chunks while the output hook waited",
            sink.0.lock().len()
        );
        let expected: Vec<Vec<u8>> = (0..CHUNKS).map(|seq| vec![b'a' + (seq % 26) as u8]).collect();
        assert_eq!(*sink.0.lock(), expected, "the pane's chunks arrive in order");

        drop(release);
        assert!(eventually(5, || scanned.lock().len() as u64 == CHUNKS), "the hook catches up");
        assert_eq!(*scanned.lock(), (0..CHUNKS).collect::<Vec<_>>());
        drop(tx);
    }

    /// Sends on its channel when dropped: tells a test that whatever owned
    /// it (here, the output hook) is gone.
    struct DropSignal(std::sync::mpsc::Sender<()>);

    impl Drop for DropSignal {
        fn drop(&mut self) {
            let _ = self.0.send(());
        }
    }

    /// #1739 review: the `pty-scan-<id>` thread ends once the terminal's
    /// feed closes (its forwarder ends), after the hook has seen every
    /// chunk; a thread per terminal that outlived it would pile up for
    /// every session ever opened. The hook is dropped exactly when its
    /// thread returns.
    #[test]
    fn the_output_hook_thread_ends_when_its_feed_closes() {
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let (ended_tx, ended) = std::sync::mpsc::channel::<()>();
        let scanned = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hook: OutputHook = {
            let scanned = Arc::clone(&scanned);
            let signal = DropSignal(ended_tx);
            Box::new(move |_id, out| {
                let _keep = &signal;
                if let Output::Data { seq, .. } = out {
                    scanned.lock().push(seq);
                }
            })
        };
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("ends".to_string(), 1)])));
        start_reader_thread(Quiet, "ends".to_string(), rx, Some(hook), None, Begins::Fresh, test_life("ends"), generations, 1);
        for seq in 0..50 {
            tx.send(TermEvent::Data { seq, bytes: vec![b'x'] }).unwrap();
        }
        assert!(
            ended.recv_timeout(std::time::Duration::from_millis(300)).is_err(),
            "the hook thread must live while the feed is open"
        );
        drop(tx);
        assert!(
            ended.recv_timeout(std::time::Duration::from_secs(5)).is_ok(),
            "the hook thread outlived its closed feed"
        );
        assert_eq!(*scanned.lock(), (0..50).collect::<Vec<_>>(), "it saw every chunk before ending");
    }

    /// A life for a reader started by hand in a test.
    fn test_life(id: &str) -> Life {
        Lives::default().begin(id)
    }

    /// What the output hook of a reader with `begins` is handed for: a
    /// disk-log chunk, then two chunks of the session's own counter.
    /// `Began(n)` / `Joined(n)` stand for [`Output::Began`] /
    /// [`Output::Joined`] with life `n`.
    #[derive(Clone, Debug, PartialEq)]
    enum Handed {
        Began(u64),
        Joined(u64),
        Data(u64),
    }

    fn hooked(begins: Begins, life: Life) -> Vec<Handed> {
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let (ended_tx, ended) = std::sync::mpsc::channel::<()>();
        let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hook: OutputHook = {
            let seen = Arc::clone(&seen);
            let signal = DropSignal(ended_tx);
            Box::new(move |_id, out| {
                let _keep = &signal;
                seen.lock().push(match out {
                    Output::Began { life } => Handed::Began(life.number),
                    Output::Joined { life } => Handed::Joined(life.number),
                    Output::Data { seq, .. } => Handed::Data(seq),
                    Output::ReplayDone { .. } => panic!("no replay end was sent"),
                });
            })
        };
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("life".to_string(), 1)])));
        start_reader_thread(Quiet, "life".to_string(), rx, Some(hook), None, begins, life, generations, 1);
        for seq in [u64::MAX, 0, 1] {
            tx.send(TermEvent::Data { seq, bytes: vec![b'x'] }).unwrap();
        }
        drop(tx);
        assert!(ended.recv_timeout(std::time::Duration::from_secs(5)).is_ok());
        let seen = seen.lock().clone();
        seen
    }

    /// #1805: a fresh shell under a terminal's id numbers its chunks from 0
    /// again. Its hook hears that a new life began before any chunk, and
    /// never sees the earlier life's disk log; a reattach is the same life,
    /// so its hook hears it joined that life instead (#1808).
    #[test]
    fn a_fresh_shell_tells_its_output_hook_a_new_life_began() {
        let lives = Lives::default();
        let first = lives.begin("life");
        assert_eq!(hooked(Begins::Fresh, first), vec![Handed::Began(1), Handed::Data(0), Handed::Data(1)]);
        assert_eq!(
            hooked(Begins::Reattach { marked: true }, lives.current("life")),
            vec![Handed::Joined(1), Handed::Data(u64::MAX), Handed::Data(0), Handed::Data(1)]
        );
    }

    /// #1808: the manager numbers a terminal's lives. Each fresh shell
    /// begins one, which ends every earlier one; a reattach is in the
    /// current one; and the first hook to enter a begun life starts it,
    /// once, whichever attach it belongs to.
    #[test]
    fn a_fresh_shell_ends_the_earlier_lives_of_its_terminal() {
        let lives = Lives::default();
        let before_the_app = lives.current("term-1");
        assert!(!before_the_app.is_over(), "a shell from before the app started is life 0");
        assert!(!before_the_app.take_start(), "and nothing starts it");
        let first = lives.begin("term-1");
        assert!(before_the_app.is_over());
        let attached = lives.current("term-1");
        assert_eq!(attached, first);
        assert!(attached.take_start(), "an attach that gets there first starts the life");
        assert!(!first.take_start(), "and the fresh shell's own hook doesn't again");
        let second = lives.begin("term-1");
        assert!(first.is_over() && attached.is_over() && !second.is_over());
        assert!(!first.take_start(), "a life over starts nothing");
        assert!(!lives.current("term-2").is_over(), "lives are per terminal");
    }

    /// #1799: the token scanner hears where an attach's replay ended, in
    /// order with the chunks around it, so it can settle a disk-log replay
    /// and move its live mark past what the replay covered.
    #[test]
    fn the_output_hook_hears_where_the_replay_ended() {
        #[derive(Debug, PartialEq)]
        enum Heard {
            Data(u64, Vec<u8>),
            Done(Option<u64>),
        }
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let heard = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hook: OutputHook = {
            let heard = Arc::clone(&heard);
            Box::new(move |_id, out| match out {
                Output::Data { seq, bytes } => heard.lock().push(Heard::Data(seq, bytes.to_vec())),
                Output::ReplayDone { next_seq } => heard.lock().push(Heard::Done(next_seq)),
                Output::Joined { .. } => {}
                Output::Began { .. } => panic!("a reattach is the same life"),
            })
        };
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("replay-end".to_string(), 1)])));
        start_reader_thread(Quiet, "replay-end".to_string(), rx, Some(hook), None, Begins::Reattach { marked: true }, test_life("replay-end"), generations, 1);
        tx.send(TermEvent::Data { seq: u64::MAX - 1, bytes: b"old".to_vec() }).unwrap();
        tx.send(TermEvent::ReplayDone { next_seq: Some(7) }).unwrap();
        tx.send(TermEvent::Data { seq: 7, bytes: b"new".to_vec() }).unwrap();
        assert!(eventually(5, || heard.lock().len() == 3), "{:?}", heard.lock());
        assert_eq!(
            *heard.lock(),
            vec![Heard::Data(u64::MAX - 1, b"old".to_vec()), Heard::Done(Some(7)), Heard::Data(7, b"new".to_vec())]
        );
        drop(tx);
    }

    /// A sink that keeps each `pty://data` payload as JSON.
    #[derive(Clone, Default)]
    struct DataPayloads(Arc<parking_lot::Mutex<Vec<serde_json::Value>>>);

    impl EventSink for DataPayloads {
        fn send<P: Serialize + Clone>(&self, event: &str, payload: P) {
            if event == "pty://data" {
                self.0.lock().push(serde_json::to_value(payload).unwrap());
            }
        }
    }

    /// `(replay, replayEnds)` of each chunk a reader with `begins` forwards
    /// for: two chunks, the daemon's end-of-replay marker if it sends one
    /// (`marker`), one more chunk.
    fn replay_tags(begins: Begins, marker: bool) -> Vec<(bool, bool)> {
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let sink = DataPayloads::default();
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("tags".to_string(), 1)])));
        start_reader_thread(sink.clone(), "tags".to_string(), rx, None, None, begins, test_life("tags"), generations, 1);
        tx.send(TermEvent::Data { seq: 0, bytes: vec![b'a'] }).unwrap();
        tx.send(TermEvent::Data { seq: 1, bytes: vec![b'b'] }).unwrap();
        if marker {
            tx.send(TermEvent::ReplayDone { next_seq: None }).unwrap();
        }
        tx.send(TermEvent::Data { seq: 2, bytes: vec![b'c'] }).unwrap();
        assert!(eventually(5, || sink.0.lock().len() == 3));
        drop(tx);
        let tags = sink.0.lock().iter().map(|v| (v["replay"].as_bool().unwrap(), v["replayEnds"].as_bool().unwrap())).collect();
        tags
    }

    /// #1739 review: `replayEnds` tells the pane whether `replay` is exact.
    /// From a daemon known to mark the end, the history is tagged and so is
    /// that fact; from one that may not, every chunk stays tagged as history
    /// (OSC 52's safe failure) but says the tag can't be trusted to end, so
    /// the pane still answers live queries; a fresh spawn is live.
    #[test]
    fn tags_whether_the_daemon_marks_the_end_of_its_replay() {
        assert_eq!(replay_tags(Begins::Reattach { marked: true }, true), vec![(true, true), (true, true), (false, true)]);
        // A daemon that may not send the marker, and doesn't: its live chunk
        // is tagged as history too, so it must not claim the tag is exact.
        assert_eq!(replay_tags(Begins::Reattach { marked: false }, false), vec![(true, false), (true, false), (true, false)]);
        assert_eq!(replay_tags(Begins::Fresh, false), vec![(false, false), (false, false), (false, false)]);
    }

    /// #1743 review: after a reconnect re-attaches a live pane, what the
    /// daemon replays (the output missed meanwhile) is tagged as history
    /// until its `replay_done`, so an OSC 52 in it never reaches the
    /// clipboard; then output is live again. #1752: on a pane that began
    /// fresh too, that replay says it is exact when the daemon marks its
    /// end, so the pane keeps xterm's answers to queries in it out of the
    /// shell; from a daemon that may not, it says it can't be trusted to end.
    #[test]
    fn a_reconnect_reattach_tags_its_replay_as_history() {
        let tags = |begins: Begins, marked: bool| -> Vec<(bool, bool)> {
            let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
            let sink = DataPayloads::default();
            let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("re".to_string(), 1)])));
            start_reader_thread(sink.clone(), "re".to_string(), rx, None, None, begins, test_life("re"), generations, 1);
            tx.send(TermEvent::Data { seq: 0, bytes: vec![b'a'] }).unwrap();
            tx.send(TermEvent::Reattaching { marked }).unwrap();
            tx.send(TermEvent::Data { seq: 1, bytes: vec![b'b'] }).unwrap();
            tx.send(TermEvent::ReplayDone { next_seq: None }).unwrap();
            tx.send(TermEvent::Data { seq: 2, bytes: vec![b'c'] }).unwrap();
            assert!(eventually(5, || sink.0.lock().len() == 3));
            drop(tx);
            let tags = sink.0.lock().iter().map(|v| (v["replay"].as_bool().unwrap(), v["replayEnds"].as_bool().unwrap())).collect();
            tags
        };
        assert_eq!(tags(Begins::Fresh, true), [(false, false), (true, true), (false, true)]);
        assert_eq!(tags(Begins::Fresh, false), [(false, false), (true, false), (false, false)]);
        // A reattached pane whose daemon may not mark its end learns it does.
        assert_eq!(tags(Begins::Reattach { marked: false }, true), [(true, false), (true, true), (false, true)]);
    }

    /// A sink that keeps the `pty://data` and `pty://barrier` events it is
    /// sent, by name.
    #[derive(Clone, Default)]
    struct Events(Arc<parking_lot::Mutex<Vec<(String, serde_json::Value)>>>);

    impl EventSink for Events {
        fn send<P: Serialize + Clone>(&self, event: &str, payload: P) {
            if event == "pty://data" || event == "pty://barrier" {
                self.0.lock().push((event.to_string(), serde_json::to_value(payload).unwrap()));
            }
        }
    }

    /// #1787: a reader with a watch scans its terminal's output for the
    /// shell's barrier report, split across chunks, and settles the proof
    /// once: `pty://barrier` says so once, a report with the same nonce from
    /// another process (a zsh started inside the shell) counts for nothing,
    /// a later report (a program printing one) changes nothing, and the
    /// pane still gets every byte.
    #[test]
    fn the_reader_settles_the_shells_proof_from_its_report() {
        use crate::ship_barrier::{Ledger, Proof, BIN_ENV, NONCE_ENV};
        let mut ledger = Ledger::default();
        let env: HashMap<String, String> =
            [(BIN_ENV.to_string(), "/data/ship-nothing/ws-1".to_string()), (NONCE_ENV.to_string(), "n1".to_string())].into();
        ledger.spawned("proof", &env, 42, None);
        let watch = Watch { nonce: Some("n1".to_string()), pid: 42, proofs: ledger.proofs() };
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let sink = Events::default();
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("proof".to_string(), 1)])));
        start_reader_thread(sink.clone(), "proof".to_string(), rx, None, Some(watch), Begins::Fresh, test_life("proof"), generations, 1);
        let report = b"\x1b]6973;barrier=n1:42:1:0:1:1:1\x07";
        let chunks: [&[u8]; 5] = [
            b"$ ",
            b"\x1b]6973;barrier=n1:43:0:3:0:0:0\x07",
            &report[..9],
            &report[9..],
            b"\x1b]6973;barrier=n1:42:0:3:0:0:0\x07",
        ];
        for (seq, bytes) in chunks.iter().enumerate() {
            tx.send(TermEvent::Data { seq: seq as u64, bytes: bytes.to_vec() }).unwrap();
        }
        let data = |sink: &Events| sink.0.lock().iter().filter(|(e, _)| e == "pty://data").count();
        assert!(eventually(5, || data(&sink) == 5), "every chunk reaches the pane");
        drop(tx);
        let notes: Vec<serde_json::Value> = sink.0.lock().iter().filter(|(e, _)| e == "pty://barrier").map(|(_, v)| v.clone()).collect();
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert_eq!((notes[0]["sessionId"].as_str(), notes[0]["state"].as_str(), notes[0]["late"].as_bool()), (Some("proof"), Some("proven"), Some(false)));
        assert_eq!(ledger.proof("proof"), Some(Proof::Proven));
    }

    /// #1787: a reattached reader starts its shell's wait only when the
    /// daemon's replay begins with the ring's chunk 0, the shell's first
    /// output. A replay of the disk log, or of a ring that dropped its
    /// first chunks (the report scrolled out of it), leaves the shell
    /// `Waiting` with no verdict, so the pane is never told it is unproven
    /// when its report merely can't be read again. The same when the shell's
    /// nonce can't be read until after the replay (#1913).
    #[test]
    fn a_reattached_reader_starts_the_wait_only_from_the_shells_first_output() {
        use crate::ship_barrier::{Ledger, Proof, Seen, NONCE_ENV, PROOF_WAIT};
        let seen = |_: u32| Seen { env: Some(vec![format!("{NONCE_ENV}=n1")]), runner: Some(false) };
        let verdicts = |first: Vec<u64>, read: Option<&str>| {
            let ledger = Ledger::default();
            let nonce = ledger.rewatch("proof", 1, read.map(|n| vec![format!("{NONCE_ENV}={n}")]));
            assert_eq!(nonce.as_deref(), read);
            let watch = Watch { nonce, pid: 1, proofs: ledger.proofs() };
            let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
            let sink = Events::default();
            let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("proof".to_string(), 1)])));
            start_reader_thread(sink.clone(), "proof".to_string(), rx, None, Some(watch), Begins::Reattach { marked: true }, test_life("proof"), generations, 1);
            let sent = first.len();
            for seq in first {
                tx.send(TermEvent::Data { seq, bytes: b"no report here\r\n".to_vec() }).unwrap();
            }
            tx.send(TermEvent::ReplayDone { next_seq: None }).unwrap();
            let data = |sink: &Events| sink.0.lock().iter().filter(|(e, _)| e == "pty://data").count();
            assert!(eventually(5, || data(&sink) == sent), "every chunk reaches the pane");
            drop(tx);
            let at = std::time::Instant::now();
            assert!(ledger.judge_proofs(at, |_| true, seen).is_empty());
            let notes = ledger.judge_proofs(at + PROOF_WAIT, |_| true, seen);
            (notes.iter().map(|n| n.state).collect::<Vec<_>>(), ledger.proof("proof"))
        };
        for read in [Some("n1"), None] {
            assert_eq!(verdicts(vec![0, 1, 2], read), (vec!["unproven"], Some(Proof::Unproven)), "the whole ring: a missing report was never printed");
            assert_eq!(verdicts(vec![u64::MAX - 2, u64::MAX - 1, 7], read), (vec![], Some(Proof::Waiting)), "the disk log: no verdict");
            assert_eq!(verdicts(vec![40, 41], read), (vec![], Some(Proof::Waiting)), "a ring past its first chunks: no verdict");
        }
    }

    /// #1790: as its shell starts, a terminal's pane is told which tools on
    /// this Mac find no sign-in there, and nothing when there is none.
    #[test]
    fn a_pane_is_told_which_tools_have_no_sign_in_there() {
        let pty = PtyManager::new(DaemonClient::stub());
        let told = |env: &[(&str, &str)]| {
            let sink = Events::default();
            pty.tell_blinded(&sink, "t", &env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect());
            let sent = sink.0.lock().clone();
            sent
        };
        let tools = serde_json::json!({ "sessionId": "t", "state": "blinded", "tools": ["podman", "cargo"] });
        assert_eq!(told(&[(crate::ship_barrier::BLINDED_ENV, "podman cargo")]), [("pty://barrier".to_string(), tools)]);
        assert!(told(&[("PATH", "/usr/bin")]).is_empty());
    }

    /// #1913: a reattach that can't read its shell's environment doesn't
    /// wait for it. The report in the replay, split across chunks, is held
    /// and said nothing of; once a sweep reads the nonce, the pane is told
    /// what that report says.
    #[test]
    fn a_report_replayed_before_its_nonce_is_read_counts_once_it_is() {
        use crate::ship_barrier::{Proof, Seen, BIN_ENV, NONCE_ENV};
        let pid = 2_000_000_000;
        let running: std::collections::HashSet<String> = ["early".to_string()].into();
        let mut pty = PtyManager::new(DaemonClient::stub());
        pty.seen = |_| Seen::default();
        let env: HashMap<String, String> = [(BIN_ENV.to_string(), "/data/ship-nothing/ws-1".to_string())].into();
        let watch = pty.rewatch("early", &env, Some(pid)).expect("watched before its nonce is read");
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let sink = Events::default();
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("early".to_string(), 1)])));
        start_reader_thread(sink.clone(), "early".to_string(), rx, None, Some(watch), Begins::Reattach { marked: true }, test_life("early"), generations, 1);
        let report = format!("\x1b]6973;barrier=n1:{pid}:0:1:1:1:1\x07");
        // A chunk reaches the pane before it is scanned: the last one says
        // the report was.
        for (seq, bytes) in [&report[..20], &report[20..], "$ "].iter().enumerate() {
            tx.send(TermEvent::Data { seq: seq as u64, bytes: bytes.as_bytes().to_vec() }).unwrap();
        }
        let sent = |event: &str| sink.0.lock().iter().filter(|(e, _)| e == event).map(|(_, v)| v.clone()).collect::<Vec<_>>();
        assert!(eventually(5, || sent("pty://data").len() == 3), "every chunk reaches the pane");
        pty.judge_proofs(sink.clone(), &running);
        assert_eq!((sent("pty://barrier"), pty.ledger.proof("early")), (vec![], Some(Proof::Waiting)));
        pty.seen = |_| Seen { env: Some(vec![format!("{NONCE_ENV}=n1")]), runner: Some(false) };
        pty.judge_proofs(sink.clone(), &running);
        assert_eq!(sent("pty://barrier").iter().map(|v| v["state"].as_str().unwrap()).collect::<Vec<_>>(), ["fell"]);
        drop(tx);
    }

    /// #1787: every spawn behind a barrier carries a fresh nonce in its
    /// shell's first environment, a restart's included, and is watched for
    /// its report; after the app restarts, a reattach reads that nonce back
    /// from the shell, on the sweep when the OS doesn't show it at once
    /// (#1913); a spawn outside a barrier carries none.
    #[test]
    #[serial_test::serial]
    fn each_spawn_behind_a_barrier_gets_its_own_nonce() {
        use crate::ship_barrier::{Proof, BIN_ENV, NONCE_ENV};
        let d = crate::talk_procs::e2e::boot();
        let client = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let mut pty = PtyManager::new(Arc::clone(&client));
        let cwd = d.tmp.path().to_string_lossy().into_owned();
        let env: HashMap<String, String> = [(BIN_ENV.to_string(), "/data/ship-nothing/ws-1".to_string())].into();
        let running = |id: &str| client.list_terminals().unwrap().into_iter().find(|t| t.id == id && t.running).and_then(|t| t.pid);
        let settle = |id: &str, pid: u32| assert!(eventually(30, || running(id) == Some(pid)), "{id} runs as {pid}");
        // The shell's first environment, once the OS shows it: a read holding
        // `mark`, an entry only its spawn gave it. On a loaded runner a fresh
        // process's environment can read empty for many seconds (#1851), so
        // this waits for that entry, up to a generous bound, and a read that
        // never shows it fails here rather than as a missing nonce.
        let first_env = |pid: u32, mark: &str| -> Vec<String> {
            let env = std::cell::RefCell::new(Vec::new());
            let read = eventually(30, || {
                *env.borrow_mut() = crate::ship_barrier::seen(pid).env.unwrap_or_default();
                env.borrow().iter().any(|e| e == mark)
            });
            let keys: Vec<String> = env.borrow().iter().map(|e| e.split('=').next().unwrap_or_default().to_string()).collect();
            assert!(read, "{pid}'s own environment, with {mark}, reads; it reads keys {keys:?}");
            env.into_inner()
        };
        let key = format!("{NONCE_ENV}=");
        let nonce_of = |pid: u32, mark: &str| first_env(pid, mark).iter().find_map(|e| e.strip_prefix(key.as_str()).map(str::to_string));
        let barrier = format!("{BIN_ENV}=/data/ship-nothing/ws-1");

        let SpawnMode::Spawned { pid: a } = pty.spawn_or_attach(Quiet, opts("proof-a", &cwd, &env)).unwrap() else {
            panic!("proof-a spawned fresh")
        };
        settle("proof-a", a);
        let first = nonce_of(a, barrier.as_str()).expect("a nonce in its first environment");
        assert_eq!(pty.ledger.proof("proof-a"), Some(Proof::Waiting));
        let Some(SpawnMode::Spawned { pid: b }) = pty.restart_judged(Quiet, opts("proof-a", &cwd, &env), Some(a)).unwrap() else {
            panic!("proof-a restarted")
        };
        settle("proof-a", b);
        let second = nonce_of(b, barrier.as_str()).expect("a nonce after the restart");
        assert_ne!(first, second, "a fresh nonce per spawn");
        assert_eq!(pty.ledger.proof("proof-a"), Some(Proof::Waiting), "the last shell's proof forgotten");

        // After the app restarts: a reattach reads the shell's own nonce,
        // or the sweep does when that read finds nothing.
        for reads in [true, false] {
            let mut fresh = PtyManager::new(Arc::clone(&client));
            if !reads {
                fresh.seen = |_| crate::ship_barrier::Seen::default();
            }
            assert_eq!(fresh.spawn_or_attach(Quiet, opts("proof-a", &cwd, &env)).unwrap(), SpawnMode::Reattached);
            assert_eq!(fresh.ledger.proof("proof-a"), Some(Proof::Waiting));
            fresh.seen = crate::ship_barrier::seen;
            let watched = || {
                fresh.judge_proofs(Quiet, &["proof-a".to_string()].into());
                fresh.ledger.rewatch("proof-a", b, None)
            };
            assert!(eventually(30, || watched().is_some()), "its nonce reads");
            assert_eq!(watched().as_ref(), Some(&second), "watched for the shell's own nonce");
        }

        // No barrier, only an entry that tells its own environment apart.
        let mark = "OCTOPUSH_TEST_SPAWN=proof-c";
        let outside: HashMap<String, String> = [("OCTOPUSH_TEST_SPAWN".to_string(), "proof-c".to_string())].into();
        pty.spawn(Quiet, opts("proof-c", &cwd, &outside)).unwrap();
        assert!(eventually(30, || running("proof-c").is_some()), "proof-c runs");
        let c = running("proof-c").expect("proof-c runs");
        assert_eq!(nonce_of(c, mark), None, "outside a barrier: no nonce");
        assert_eq!(pty.ledger.proof("proof-c"), None);
        for id in ["proof-a", "proof-c"] {
            let _ = pty.remove(id);
        }
    }

    /// #1788: the one spawn path names the barrier's login wrapper whenever
    /// the spawn's environment names a barrier and the caller no shell, so a
    /// session restored at launch (`spawn`, as `lib.rs` restores one), a new
    /// terminal (`spawn_or_attach`) and the sweep's restart
    /// (`restart_judged`) all start the daemon's `$SHELL` through it: a real
    /// bash, whose profile puts `/usr/bin` first and exports a token, proves
    /// the barrier with its report each time. Without the wrapper that bash
    /// reports nothing.
    #[test]
    #[serial_test::serial]
    fn a_restored_session_and_a_sweep_restart_start_through_the_login_wrapper() {
        use crate::ship_barrier::Proof;
        use std::os::unix::fs::PermissionsExt;
        let Some(bash) = ["/bin/bash", "/usr/bin/bash"].into_iter().find(|p| std::path::Path::new(p).exists()) else {
            return;
        };
        let d = crate::talk_procs::e2e::boot();
        let client = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let mut pty = PtyManager::new(Arc::clone(&client));
        let ws = d.tmp.path().join("ws");
        let home = d.tmp.path().join("home");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join(".bash_profile"), "export PATH=/usr/bin:/bin:$PATH\nexport GITHUB_TOKEN=ghp_profile\n").unwrap();
        let root = d.tmp.path().join("root");
        let path = std::env::var("PATH").unwrap_or_default();
        let barrier = crate::ship_barrier::Barrier::install(&root, &ws, &path, &crate::test_support::mcp_bin()).unwrap();
        let mut env = barrier.terminal_env("/usr/bin:/bin");
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        env.insert("SHELL".to_string(), bash.to_string());
        let cwd = ws.to_string_lossy().into_owned();
        let login = |id: &str| SpawnOptions { shell: None, ..opts(id, &cwd, &env) };
        let running = |id: &str| client.list_terminals().unwrap().into_iter().find(|t| t.id == id && t.running).and_then(|t| t.pid);

        pty.spawn(Quiet, login("restored")).unwrap();
        assert!(eventually(90, || pty.ledger.proof("restored") == Some(Proof::Proven)), "restored: {:?}", pty.ledger.proof("restored"));
        let SpawnMode::Spawned { .. } = pty.spawn_or_attach(Quiet, login("fresh")).unwrap() else { panic!("fresh spawned") };
        assert!(eventually(90, || pty.ledger.proof("fresh") == Some(Proof::Proven)), "fresh: {:?}", pty.ledger.proof("fresh"));
        let old = running("restored").expect("restored runs");
        let Some(SpawnMode::Spawned { pid }) = pty.restart_judged(Quiet, login("restored"), Some(old)).unwrap() else {
            panic!("restored restarted")
        };
        assert_ne!(pid, old);
        assert!(eventually(90, || pty.ledger.proof("restored") == Some(Proof::Proven)), "restarted: {:?}", pty.ledger.proof("restored"));

        for id in ["restored", "fresh"] {
            let _ = pty.remove(id);
        }
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let _ = std::fs::set_permissions(entry.path(), std::fs::Permissions::from_mode(0o755));
            }
        }
    }

    /// #1787: a pane opened again in the same app run on a shell already
    /// judged (`fell`, `unproven`) is sent the verdict once more by the
    /// sweep's next pass, `fell` with what the shell lacks; the report the
    /// new reader finds in the replay adds nothing.
    #[test]
    fn a_pane_reattached_in_the_same_run_hears_its_shells_verdict_again() {
        use crate::ship_barrier::{reported, ReportScanner, Seen, BIN_ENV, NONCE_ENV, PROOF_WAIT};
        let pid = 2_000_000_000;
        let running: std::collections::HashSet<String> = ["fell".to_string(), "silent".to_string()].into();
        let mut pty = PtyManager::new(DaemonClient::stub());
        pty.seen = |_| Seen { env: Some(vec![format!("{NONCE_ENV}=n1")]), runner: Some(false) };
        let env = |nonce: &str| -> HashMap<String, String> {
            [(BIN_ENV.to_string(), "/data/ship-nothing/ws-1".to_string()), (NONCE_ENV.to_string(), nonce.to_string())].into()
        };
        pty.ledger.spawned("fell", &env("n1"), pid, None);
        pty.ledger.spawned("silent", &env("n1"), pid, None);
        let report = ReportScanner::new("n1", pid).feed(format!("\x1b]6973;barrier=n1:{pid}:0:0:1:1:1\x07").as_bytes()).expect("a report");
        let fell = reported(&pty.ledger.proofs(), "fell", "n1", &report).expect("a note");
        let sink = BarrierPayloads::default();
        // The first sweep past the wait: `silent` reads unproven.
        let late = std::time::Instant::now() + PROOF_WAIT;
        let notes = pty.ledger.judge_proofs(late, |id| running.contains(id), pty.seen);
        assert_eq!(notes.iter().map(|n| (n.id.as_str(), n.state)).collect::<Vec<_>>(), [("silent", "unproven")]);
        pty.judge_proofs(sink.clone(), &running);
        assert!(sink.0.lock().is_empty(), "nothing new to say");
        // Both panes close and open again: a reattach to the same shells.
        for id in ["fell", "silent"] {
            assert!(pty.rewatch(id, &env("n1"), Some(pid)).is_some());
        }
        assert_eq!(reported(&pty.ledger.proofs(), "fell", "n1", &report), None, "the replayed report adds nothing");
        pty.judge_proofs(sink.clone(), &running);
        let mut told = sink.0.lock().clone();
        told.sort_by_key(|v| v["sessionId"].as_str().unwrap_or_default().to_string());
        assert_eq!(told, vec![serde_json::to_value(&fell).unwrap(), serde_json::json!({ "sessionId": "silent", "state": "unproven", "pushHeld": false, "blinds": 0, "late": false })]);
        assert_eq!(told[0]["state"], "fell");
        assert_eq!(told[0]["missing"].as_str(), fell.missing.as_deref());
        pty.judge_proofs(sink.clone(), &running);
        assert_eq!(sink.0.lock().len(), 2, "once per attachment");
    }

    /// A sink that keeps each `pty://barrier` payload as JSON.
    #[derive(Clone, Default)]
    struct BarrierPayloads(Arc<parking_lot::Mutex<Vec<serde_json::Value>>>);

    impl EventSink for BarrierPayloads {
        fn send<P: Serialize + Clone>(&self, event: &str, payload: P) {
            if event == "pty://barrier" {
                self.0.lock().push(serde_json::to_value(payload).unwrap());
            }
        }
    }

    /// #1786: the sweep tells a pane once per shell process when its
    /// terminal's shell, as the OS says it runs, has no wrapper of the
    /// barrier's, and never for a zsh, or a bash, sh or dash, which the
    /// login wrapper starts through the barrier's files (#1788).
    #[test]
    fn tells_the_pane_once_when_its_shell_has_no_wrapper() {
        let mut pty = PtyManager::new(DaemonClient::stub());
        let sink = BarrierPayloads::default();
        pty.kind = |_| Some("fish");
        for _ in 0..3 {
            pty.tell_unwrapped(sink.clone(), "term-1", Some(2_000_000_000));
        }
        assert_eq!(*sink.0.lock(), vec![serde_json::json!({ "sessionId": "term-1", "state": "unwrapped", "shell": "fish" })]);
        pty.kind = |_| Some("zsh");
        pty.tell_unwrapped(sink.clone(), "term-2", Some(2_000_000_000));
        pty.kind = |_| Some("bash");
        pty.tell_unwrapped(sink.clone(), "term-3", Some(2_000_000_000));
        pty.kind = |_| Some("dash");
        pty.tell_unwrapped(sink.clone(), "term-4", Some(2_000_000_000));
        assert_eq!(sink.0.lock().len(), 1, "a zsh, bash or dash terminal is quiet");
    }

    /// The `(replay, replayEnds)` of each `pty://data` chunk a reader that
    /// began as `begins` forwards for `events`, in order.
    fn tags_for(begins: Begins, events: Vec<TermEvent>) -> Vec<(bool, bool)> {
        let chunks = events.iter().filter(|e| matches!(e, TermEvent::Data { .. })).count();
        let (tx, rx) = std::sync::mpsc::channel::<TermEvent>();
        let sink = DataPayloads::default();
        let generations: Generations = Arc::new(parking_lot::Mutex::new(HashMap::from([("log".to_string(), 1)])));
        start_reader_thread(sink.clone(), "log".to_string(), rx, None, None, begins, test_life("log"), generations, 1);
        for event in events {
            tx.send(event).unwrap();
        }
        assert!(eventually(5, || sink.0.lock().len() == chunks));
        drop(tx);
        let tags = sink.0.lock().iter().map(|v| (v["replay"].as_bool().unwrap(), v["replayEnds"].as_bool().unwrap())).collect();
        tags
    }

    /// A chunk of the daemon's disk log, numbered down from `u64::MAX` as
    /// the daemon numbers them.
    fn logged(back: u64) -> TermEvent {
        TermEvent::Data { seq: u64::MAX - back, bytes: b"\x1b[c\x1b]11;?\x07".to_vec() }
    }

    /// A chunk of the session's own output (ring or live), numbered by its
    /// counter.
    fn own(seq: u64) -> TermEvent {
        TermEvent::Data { seq, bytes: b"$ \x1b]11;?\x07".to_vec() }
    }

    /// #1795: a fresh shell's attach replays the terminal's disk log when
    /// the new session's ring is still empty; if the daemon kept an earlier
    /// life's log, that is history, and surely so, whether or not the daemon
    /// marks its replay's end: the pane keeps xterm's answers to the queries
    /// in it out of the new shell. The new shell's own output (its ring at
    /// the attach, then live output) stays live, so a query it makes at
    /// start-up is answered. Without a log, nothing changes.
    #[test]
    fn a_fresh_shell_tags_an_earlier_lifes_log_as_history() {
        // A daemon that ends the replay with its marker.
        assert_eq!(
            tags_for(Begins::Fresh, vec![logged(2), logged(1), TermEvent::ReplayDone { next_seq: Some(0) }, own(0), own(1)]),
            [(true, true), (true, true), (false, false), (false, false)]
        );
        // One that doesn't (it predates the marker): the log is still known.
        assert_eq!(tags_for(Begins::Fresh, vec![logged(2), logged(1), own(0)]), [(true, true), (true, true), (false, false)]);
        // The new shell printed before the attach: its ring is replayed, and
        // it is the new shell's own output, live.
        assert_eq!(
            tags_for(Begins::Fresh, vec![own(0), own(1), TermEvent::ReplayDone { next_seq: Some(2) }, own(2)]),
            [(false, false), (false, false), (false, false)]
        );
    }

    /// #1795: the disk log a reattach replays (the ring no longer reaches
    /// back to seq 0) is surely history even from a daemon that may not mark
    /// its replay's end, so the pane drops xterm's answers to the queries in
    /// it there too. The ring's chunks and live output from such a daemon
    /// keep their tags: history that can't be trusted to end, so a live
    /// program's queries are still answered. A daemon that marks its end is
    /// unchanged.
    #[test]
    fn a_reattachs_disk_log_is_history_from_any_daemon() {
        assert_eq!(
            tags_for(Begins::Reattach { marked: false }, vec![logged(2), logged(1), own(7)]),
            [(true, true), (true, true), (true, false)]
        );
        assert_eq!(
            tags_for(Begins::Reattach { marked: false }, vec![own(0), own(1), own(2)]),
            [(true, false), (true, false), (true, false)]
        );
        assert_eq!(
            tags_for(Begins::Reattach { marked: true }, vec![logged(2), logged(1), TermEvent::ReplayDone { next_seq: Some(7) }, own(7)]),
            [(true, true), (true, true), (false, true)]
        );
    }

    /// A stand-in for the daemon on a socket of its own, enough for
    /// `PtyManager`'s spawns and reattaches: `version` answers `version` and
    /// lists `features`; `list_terminals` names `running` as running with
    /// pid 4242; `spawn` answers pid 4242; `remove` is fine; and an `attach`
    /// is answered as the daemon answers one: `ok`, the terminal's disk log
    /// from `logs` (numbered down from `u64::MAX`; for a fresh spawn, an
    /// earlier life's output, replayed while the new session's ring is still
    /// empty), the session's own chunks from `ring` (numbered from 0),
    /// `replay_done` when `marker`, then one live chunk, which asks for the
    /// background colour.
    fn fake_daemon(
        version: &'static str,
        features: &'static [&'static str],
        running: Option<&'static str>,
        logs: HashMap<&'static str, Vec<&'static [u8]>>,
        ring: HashMap<&'static str, Vec<&'static [u8]>>,
        marker: bool,
    ) -> (tempfile::TempDir, String) {
        use base64::Engine;
        use std::io::{BufRead, Write};
        let tmp = tempfile::TempDir::new().unwrap();
        let sock = tmp.path().join("fake.sock");
        let listener = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        std::thread::spawn(move || {
            let Ok((conn, _)) = listener.accept() else { return };
            let mut w = conn.try_clone().unwrap();
            let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
            for line in std::io::BufReader::new(conn).lines() {
                let Ok(line) = line else { break };
                let req: serde_json::Value = serde_json::from_str(&line).unwrap();
                let (reqid, id) = (req["reqid"].clone(), req["id"].as_str().unwrap_or("").to_string());
                let mut out = Vec::new();
                match req["method"].as_str() {
                    Some("version") => out.push(serde_json::json!({ "type": "version", "reqid": reqid,
                        "version": version, "protocol_version": 2, "features": features })),
                    Some("list_terminals") => {
                        let terminals: Vec<_> = running.iter().map(|t| serde_json::json!({ "id": t, "running": true, "pid": 4242 })).collect();
                        out.push(serde_json::json!({ "type": "terminals", "reqid": reqid, "terminals": terminals }));
                    }
                    Some("spawn") => out.push(serde_json::json!({ "type": "spawned", "reqid": reqid, "id": id, "pid": 4242 })),
                    Some("remove") => out.push(serde_json::json!({ "type": "ok", "reqid": reqid })),
                    Some("attach") => {
                        out.push(serde_json::json!({ "type": "ok", "reqid": reqid }));
                        let log = logs.get(id.as_str()).cloned().unwrap_or_default();
                        let n = log.len() as u64;
                        for (i, chunk) in log.iter().enumerate() {
                            out.push(serde_json::json!({ "event": "data", "id": id, "seq": u64::MAX - (n - i as u64), "bytes": b64(chunk) }));
                        }
                        let own = ring.get(id.as_str()).cloned().unwrap_or_default();
                        for (seq, chunk) in own.iter().enumerate() {
                            out.push(serde_json::json!({ "event": "data", "id": id, "seq": seq, "bytes": b64(chunk) }));
                        }
                        let next = own.len();
                        if marker {
                            out.push(serde_json::json!({ "event": "replay_done", "id": id, "next_seq": next }));
                        }
                        out.push(serde_json::json!({ "event": "data", "id": id, "seq": next, "bytes": b64(b"$ \x1b]11;?\x07") }));
                    }
                    _ => {}
                }
                for msg in out {
                    if writeln!(w, "{msg}").is_err() {
                        return;
                    }
                }
            }
        });
        let sock = sock.to_string_lossy().into_owned();
        (tmp, sock)
    }

    /// #1795, through the manager's own fresh spawns (`spawn`, the launch
    /// restore's; `spawn_or_attach`, a pane's; and `restart_judged`'s
    /// restart): an earlier life's log the attach replays reaches the pane
    /// as exact history, whatever the daemon says about its marker, and the
    /// new shell's own output after it is live. A terminal with no log is
    /// live from its first byte, as before.
    #[test]
    fn every_fresh_spawn_tags_a_replayed_log_as_history() {
        for (features, marker) in [(&["foreground_job", "replay_done"][..], true), (&[][..], false)] {
            let old: &'static [u8] = b"\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b[?2026$p\x1b[c\x1b[>c";
            let logs = HashMap::from([("t-spawn", vec![old, old]), ("t-pane", vec![old]), ("t-restart", vec![old])]);
            let (_tmp, sock) = fake_daemon("test", features, Some("t-restart"), logs, HashMap::new(), marker);
            let client = DaemonClient::connect_to(&sock).unwrap();
            let mut pty = PtyManager::new(Arc::clone(&client));
            pty.read = |_: u32, _: &str| ShellRead::Unknown;
            let sink = DataPayloads::default();
            let cwd = std::env::temp_dir().to_string_lossy().into_owned();
            let env = HashMap::new();

            pty.spawn(sink.clone(), opts("t-spawn", &cwd, &env)).unwrap();
            assert!(matches!(pty.spawn_or_attach(sink.clone(), opts("t-pane", &cwd, &env)).unwrap(), SpawnMode::Spawned { .. }));
            assert!(matches!(pty.spawn_or_attach(sink.clone(), opts("t-new", &cwd, &env)).unwrap(), SpawnMode::Spawned { .. }));
            assert!(pty.restart_judged(sink.clone(), opts("t-restart", &cwd, &env), Some(4242)).unwrap().is_some());

            let of = |id: &str| -> Vec<(bool, bool)> {
                sink.0
                    .lock()
                    .iter()
                    .filter(|v| v["sessionId"] == id)
                    .map(|v| (v["replay"].as_bool().unwrap(), v["replayEnds"].as_bool().unwrap()))
                    .collect()
            };
            assert!(eventually(5, || sink.0.lock().len() == 3 + 2 + 1 + 2), "features {features:?}: {:?}", sink.0.lock());
            let (history, live) = ((true, true), (false, false));
            assert_eq!(of("t-spawn"), [history, history, live], "spawn, features {features:?}");
            assert_eq!(of("t-pane"), [history, live], "spawn_or_attach, features {features:?}");
            assert_eq!(of("t-new"), [live], "a terminal with no log, features {features:?}");
            assert_eq!(of("t-restart"), [history, live], "restart_judged, features {features:?}");
        }
    }

    /// #1795: a pane reattached to a daemon from v0.4.88 on that lists
    /// neither feature (v0.4.88–v0.4.173) knows by the daemon's version that
    /// its replay ends with `replay_done`, so its ring history is exact and
    /// xterm's answers to the queries in it stay out of the shell; live
    /// output after the marker is live. One from before v0.4.88 sends no
    /// marker and is not counted on: its ring history and live output stay
    /// tagged as history that can't be trusted to end, as before.
    #[test]
    fn a_reattach_knows_the_marker_by_the_daemons_version() {
        let old: &'static [u8] = b"\x1b]11;?\x07\x1b[?2026$p\x1b[c";
        for (version, marker, expected) in [
            ("0.4.120", true, [(true, true), (true, true), (false, true)]),
            ("0.4.87", false, [(true, false), (true, false), (true, false)]),
        ] {
            let ring = HashMap::from([("t-alive", vec![old, old])]);
            let (_tmp, sock) = fake_daemon(version, &[], Some("t-alive"), HashMap::new(), ring, marker);
            let client = DaemonClient::connect_to(&sock).unwrap();
            let mut pty = PtyManager::new(Arc::clone(&client));
            let sink = DataPayloads::default();
            let cwd = std::env::temp_dir().to_string_lossy().into_owned();
            assert_eq!(pty.spawn_or_attach(sink.clone(), opts("t-alive", &cwd, &HashMap::new())).unwrap(), SpawnMode::Reattached);
            assert!(eventually(5, || sink.0.lock().len() == 3), "version {version}: {:?}", sink.0.lock());
            let tags: Vec<(bool, bool)> =
                sink.0.lock().iter().map(|v| (v["replay"].as_bool().unwrap(), v["replayEnds"].as_bool().unwrap())).collect();
            assert_eq!(tags, expected, "version {version}");
        }
    }

    fn opts(id: &str, cwd: &str, env: &HashMap<String, String>) -> SpawnOptions {
        SpawnOptions {
            id: id.to_string(),
            session_name: id.to_string(),
            cwd: cwd.to_string(),
            env: env.clone(),
            rows: 24,
            cols: 80,
            shell: Some("/bin/sh".to_string()),
            on_output: None,
        }
    }

    /// The manager keeps the ledger the barrier sweep asks (#1713, #1720):
    /// `spawn` and `spawn_or_attach` record the shell they start behind a
    /// barrier and whether it is the setup runner, `restart_or_attach` and
    /// `restart_judged` mark the restart, a later respawn keeps the mark,
    /// and `remove` forgets the terminal.
    #[test]
    #[serial_test::serial]
    fn the_manager_keeps_the_barrier_ledger() {
        let d = crate::talk_procs::e2e::boot();
        let client = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let mut pty = PtyManager::new(Arc::clone(&client));
        let cwd = d.tmp.path().to_string_lossy().into_owned();
        let bin = "/data/ship-nothing/ws-1";
        let env: HashMap<String, String> = [(crate::ship_barrier::BIN_ENV.to_string(), bin.to_string())].into();
        let unknown = |_: u32, _: &str| ShellRead::Unknown;
        let outside = |_: u32, _: &str| ShellRead::Outside;
        let running = |id: &str| client.list_terminals().unwrap().into_iter().find(|t| t.id == id && t.running).and_then(|t| t.pid);

        // `spawn` records its shell: trusted when the OS can't say.
        pty.spawn(Quiet, opts("term-a", &cwd, &env)).unwrap();
        let a = running("term-a");
        assert!(a.is_some(), "term-a runs");
        assert!(!pty.ledger.must_restart("term-a", a, bin, unknown), "spawn records the shell");
        let setup = |_: u32, _: &str| ShellRead::Setup;
        assert!(pty.ledger.must_restart("term-a", a, bin, setup), "spawned with /bin/sh, not the setup runner: never spared as one");
        assert!(PtyManager::new(Arc::clone(&client)).ledger.must_restart("term-a", a, bin, unknown), "a shell no manager recorded");

        // So does `spawn_or_attach`, for a fresh shell.
        let SpawnMode::Spawned { pid: b } = pty.spawn_or_attach(Quiet, opts("term-b", &cwd, &env)).unwrap() else {
            panic!("term-b spawned fresh")
        };
        assert!(!pty.ledger.must_restart("term-b", Some(b), bin, unknown), "spawn_or_attach records the shell");

        // `restart_or_attach` restarts a terminal from before the posture
        // changed and marks it: an outside read doesn't restart it again,
        // where one of a shell only spawned would.
        let old = client.spawn("term-c", &cwd, &HashMap::new(), Some("/bin/sh"), 24, 80).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while running("term-c").is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(running("term-c").is_some(), "term-c runs");
        let SpawnMode::Spawned { pid: c } = pty.restart_or_attach(Quiet, opts("term-c", &cwd, &env)).unwrap() else {
            panic!("term-c restarted")
        };
        assert_ne!(c, old, "a fresh shell");
        assert!(!pty.ledger.must_restart("term-c", Some(c), bin, outside), "restart_or_attach marks the restart");
        assert!(pty.ledger.must_restart("term-a", a, bin, outside), "a shell only spawned, read outside");

        // The mark outlives a later respawn behind the same barrier, by
        // `spawn` or `spawn_or_attach` (#1725): one posture, one restart.
        client.remove("term-c").unwrap();
        pty.spawn(Quiet, opts("term-c", &cwd, &env)).unwrap();
        let c = running("term-c");
        assert!(c.is_some(), "term-c respawned");
        assert!(!pty.ledger.must_restart("term-c", c, bin, outside), "spawn keeps the restart mark");
        client.remove("term-c").unwrap();
        let SpawnMode::Spawned { pid: c } = pty.spawn_or_attach(Quiet, opts("term-c", &cwd, &env)).unwrap() else {
            panic!("term-c spawned fresh")
        };
        assert!(!pty.ledger.must_restart("term-c", Some(c), bin, outside), "spawn_or_attach keeps the restart mark");

        // `restart_judged` takes the sweep's verdict without reading the
        // shell again, and only while the daemon still names the pid judged.
        let d_old = client.spawn("term-d", &cwd, &HashMap::new(), Some("/bin/sh"), 24, 80).unwrap();
        // The daemon can name a startup job for a moment: wait for the shell.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while running("term-d") != Some(d_old) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(running("term-d"), Some(d_old), "term-d runs");
        assert!(pty.restart_judged(Quiet, opts("term-d", &cwd, &env), Some(d_old + 1)).unwrap().is_none(), "another pid: left to the next sweep");
        assert_eq!(running("term-d"), Some(d_old), "left as it was");
        let Some(SpawnMode::Spawned { pid: d_new }) = pty.restart_judged(Quiet, opts("term-d", &cwd, &env), Some(d_old)).unwrap() else {
            panic!("term-d restarted")
        };
        assert_ne!(d_new, d_old, "a fresh shell");
        assert!(!pty.ledger.must_restart("term-d", Some(d_new), bin, outside), "restart_judged marks the restart");
        assert!(pty.restart_judged(Quiet, opts("term-d", &cwd, &env), Some(d_old)).unwrap().is_none(), "a judged pid restarts once");
        // Restarted since the verdict (a pane's `restart_or_attach`), the
        // pid still matching as it does with a daemon that names none: not
        // restarted a second time for the posture.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while running("term-d") != Some(d_new) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert_eq!(running("term-d"), Some(d_new), "the daemon names the fresh shell");
        assert!(pty.restart_judged(Quiet, opts("term-d", &cwd, &env), Some(d_new)).unwrap().is_none(), "one restart per posture");
        assert_eq!(running("term-d"), Some(d_new), "left as it was");
        let _ = pty.remove("term-d");

        // `remove` forgets the terminal.
        pty.remove("term-a").unwrap();
        assert!(pty.ledger.must_restart("term-a", a, bin, unknown), "spawn's record is forgotten");
        pty.remove("term-c").unwrap();
        assert!(pty.ledger.must_restart("term-c", Some(c), bin, outside), "the restart mark is forgotten");
        let _ = pty.remove("term-b");
    }

    /// A terminal the manager starts with the setup runner as its shell is
    /// noted as the runner, by `spawn`, `spawn_or_attach`,
    /// `restart_or_attach` and `restart_judged` alike, and read once right
    /// after the spawn (#1742): spared while it reads as the runner only if
    /// that first read did too, since the app's runner starts behind the
    /// barrier and one that reads otherwise was replaced before the sweep.
    #[test]
    #[serial_test::serial]
    fn a_terminal_spawned_as_the_runner_is_noted_and_read_at_once() {
        let d = crate::talk_procs::e2e::boot();
        let client = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let mut pty = PtyManager::new(Arc::clone(&client));
        let cwd = d.tmp.path().to_string_lossy().into_owned();
        let bin = "/data/ship-nothing/ws-1";
        let env: HashMap<String, String> = [(crate::ship_barrier::BIN_ENV.to_string(), bin.to_string())].into();
        // The app's own runner, where its setup terminals find it (rewritten
        // as the app writes it, so the daemon can start it): under test, a
        // folder of the test's own, never the app's data folder (#1751).
        let runner = crate::workspace_setup::ensure_runner(&crate::workspace_setup::runner_dir()).unwrap();
        assert_eq!(runner, crate::workspace_setup::runner_path());
        assert!(runner.starts_with(std::env::temp_dir()), "{}", runner.display());
        // It hands over to `$SHELL`, which must exist here.
        let mut runner_env = env.clone();
        runner_env.insert("SHELL".to_string(), "/bin/sh".to_string());
        let as_runner = |id: &str| SpawnOptions { shell: Some(runner.to_string_lossy().into_owned()), ..opts(id, &cwd, &runner_env) };
        let setup = |_: u32, _: &str| ShellRead::Setup;
        let running = |id: &str| client.list_terminals().unwrap().into_iter().find(|t| t.id == id && t.running).and_then(|t| t.pid);
        // The daemon can name a startup job for a moment: wait for the shell.
        let settle = |id: &str, pid: u32| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while running(id) != Some(pid) && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            assert_eq!(running(id), Some(pid), "{id} runs");
        };

        // Its first read is the runner's: spared, by `spawn` and by
        // `spawn_or_attach`.
        pty.read = |_: u32, _: &str| ShellRead::Setup;
        pty.spawn(Quiet, as_runner("setup-a")).unwrap();
        assert!(pty.ledger.spawned_as_runner("setup-a"), "spawn notes the runner");
        assert!(!pty.ledger.must_restart("setup-a", None, bin, setup), "spawn: spared as the runner");
        let SpawnMode::Spawned { pid: b } = pty.spawn_or_attach(Quiet, as_runner("setup-b")).unwrap() else {
            panic!("setup-b spawned fresh")
        };
        assert!(pty.ledger.spawned_as_runner("setup-b"), "spawn_or_attach notes the runner");
        assert!(!pty.ledger.must_restart("setup-b", Some(b), bin, setup), "spawn_or_attach: spared as the runner");
        assert!(!pty.ledger.handed_over("setup-a") && !pty.ledger.handed_over("setup-b"), "first read as the runner");

        // A restart notes it too, and reads the fresh shell once:
        // `restart_or_attach` (the terminal is judged first, unknown to this
        // manager) and `restart_judged`.
        let old = client.spawn("setup-c", &cwd, &HashMap::new(), Some("/bin/sh"), 24, 80).unwrap();
        settle("setup-c", old);
        pty.read = |_: u32, _: &str| ShellRead::Outside;
        let SpawnMode::Spawned { pid: c } = pty.restart_or_attach(Quiet, as_runner("setup-c")).unwrap() else {
            panic!("setup-c restarted")
        };
        assert_ne!(c, old, "a fresh shell");
        assert!(pty.ledger.spawned_as_runner("setup-c"), "restart_or_attach notes the runner");
        assert!(pty.ledger.handed_over("setup-c"), "restart_or_attach reads the fresh shell: not the runner, never spared");
        let d_old = client.spawn("setup-d", &cwd, &HashMap::new(), Some("/bin/sh"), 24, 80).unwrap();
        settle("setup-d", d_old);
        // `restart_judged` takes the verdict as given, so only its first
        // read of the fresh shell asks `read`.
        pty.read = |_: u32, _: &str| ShellRead::Setup;
        assert!(pty.restart_judged(Quiet, as_runner("setup-d"), Some(d_old)).unwrap().is_some(), "setup-d restarted");
        assert!(pty.ledger.spawned_as_runner("setup-d"), "restart_judged notes the runner");
        assert!(!pty.ledger.handed_over("setup-d"), "restart_judged reads the fresh shell: the runner, so spared");
        let h_old = client.spawn("setup-h", &cwd, &HashMap::new(), Some("/bin/sh"), 24, 80).unwrap();
        settle("setup-h", h_old);
        pty.read = |_: u32, _: &str| ShellRead::Behind;
        assert!(pty.restart_judged(Quiet, as_runner("setup-h"), Some(h_old)).unwrap().is_some(), "setup-h restarted");
        assert!(pty.ledger.handed_over("setup-h"), "restart_judged reads the fresh shell: not the runner, never spared");

        // Its first read is anything else (it reads behind the barrier, as
        // the app's runner does, or the OS can't say yet): judged once it
        // reads as the runner, which only an exec into it without the
        // barrier's variable makes it.
        let firsts: [(&str, fn(u32, &str) -> ShellRead); 2] =
            [("setup-e", |_, _| ShellRead::Behind), ("setup-f", |_, _| ShellRead::Unknown)];
        for (id, first) in firsts {
            pty.read = first;
            let SpawnMode::Spawned { pid } = pty.spawn_or_attach(Quiet, as_runner(id)).unwrap() else {
                panic!("{id} spawned fresh")
            };
            assert!(pty.ledger.must_restart(id, Some(pid), bin, setup), "{id}: first read not the runner's, then the runner: judged");
        }
        // A shell spawned as anything else is never noted as the runner.
        pty.spawn(Quiet, opts("term-g", &cwd, &env)).unwrap();
        assert!(!pty.ledger.spawned_as_runner("term-g"));
        for id in ["setup-a", "setup-b", "setup-c", "setup-d", "setup-e", "setup-f", "term-g", "setup-h"] {
            let _ = pty.remove(id);
        }
    }
}
