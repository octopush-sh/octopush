//! Per-PTY session state: ring buffer, log file, seq counter, attached client.

use crate::protocol::{Event, ForegroundJob};
use crate::storage::{append_pty_log, open_pty_log};
use base64::Engine as _;
use portable_pty::{Child, MasterPty, PtySize};
use std::collections::VecDeque;
use std::fs::File;
use std::io::Write;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tracing::{debug, warn};

/// Capacity of the in-memory ring buffer (64 KiB).
pub const RING_CAP: usize = 64 * 1024;

/// Unique identifier for a terminal.
pub type TerminalId = String;

/// Newtype wrapping a send handle to a client's write loop.
/// Sending `None` signals the client to close.
pub type ClientSender = mpsc::UnboundedSender<Vec<u8>>;

/// Shared state for a single PTY session, protected by a `Mutex` in
/// `ServerState`.
pub struct Session {
    pub id: TerminalId,
    pub label: String,
    pub cwd: String,
    pub started_at: i64,
    pub running: bool,
    pub pid: Option<u32>,

    /// Monotonically increasing sequence number for each chunk.
    seq: Arc<AtomicU64>,

    /// Ring buffer: (seq, bytes). Oldest items are popped from the front when
    /// RING_CAP is exceeded.
    ring: VecDeque<(u64, Vec<u8>)>,
    ring_bytes: usize,

    /// Disk log file handle (append mode).
    log_file: Option<File>,

    /// Optional attached client channel; at most one at a time.
    attached: Option<ClientSender>,

    // ── Attention-detection state ─────────────────────────────────
    // Implementation note: previous releases tried to detect "the
    // inner program is waiting on input" purely from the byte
    // stream (idle timer + byte threshold + content patterns + alt-
    // screen). Every variant had false positives or misses on
    // INK-based TUIs like Claude Code. Switching to kernel signals:
    //
    //   - `tcgetpgrp(master_fd)` (exposed via portable_pty's
    //     `process_group_leader()`) tells us which process group
    //     currently owns the PTY. When it transitions away from a
    //     child and back to the shell, the child just exited:
    //     `Event::Attention` for "command finished".
    //
    //   - `proc_pidinfo(PROC_PIDTASKINFO)` gives us the foreground
    //     process's total CPU nanoseconds. Two consecutive samples
    //     1s apart whose delta is <1% of elapsed wall time mean the
    //     process is parked (blocked on `read()`). When the fg
    //     process is parked AND the byte stream has been quiet
    //     AND there was substantial recent output, fire
    //     `Event::Attention` for "TUI waiting on input".
    /// Wall-clock time of the most recent `push_output`.
    last_data_at: Instant,
    /// Bytes written since the last Attention event was emitted (or
    /// since session start). Used to filter out empty-shell-prompt
    /// false positives — small bursts under MIN_BYTES_FOR_ATTENTION
    /// never fire.
    bytes_since_attention: u64,
    /// Latched so we don't re-emit Attention for the same idle
    /// window. Cleared on the next chunk of output.
    attention_pending: bool,
    /// PID of the *shell* process spawned at session start. We
    /// compare the PTY's current foreground pgroup against this to
    /// classify "child is running" vs "shell is at prompt".
    pub shell_pid: Option<i32>,
    /// Previous foreground pgroup observed by `check_attention`.
    /// `None` until the first tick.
    last_fg_pgroup: Option<i32>,
    /// Last CPU sample: (when, total ns). The next tick computes
    /// (delta_ns, elapsed_ns) and decides whether the process is
    /// idle this tick.
    last_cpu_sample: Option<(Instant, u64)>,
    /// Number of consecutive ticks the foreground process has been
    /// observed at <1% CPU. We require two in a row before firing
    /// to filter out single quiet-tick blips.
    consecutive_idle_ticks: u8,
    /// Instant before which attention detection is fully suppressed.
    /// Set on every client (re)attach. The frontend fires a SIGWINCH
    /// "wiggle" right after a reattach to force alt-screen TUIs (Claude
    /// Code, vim, htop) to redraw; that redraw is a large output burst
    /// followed by the process parking again — indistinguishable from
    /// a genuine busy→idle transition. Without this window every
    /// backgrounded-but-idle TUI fired an alert the moment the app
    /// reattached on startup, lighting up several workspaces at once.
    /// `None` once the window has elapsed (cleared lazily).
    attention_grace_until: Option<Instant>,
    /// Whether the foreground process has been observed actually doing
    /// work (a *measured* >1% CPU tick) since the last (re)attach.
    /// Event B (TUI-parked) only fires on a real busy→idle transition:
    /// a TUI that was already parked when the client connected never
    /// produces a busy tick, so it never alerts on open. Reset on
    /// every attach.
    saw_fg_activity: bool,
    /// Whether a non-shell child owns the PTY and has written something in
    /// the last [`FG_BUSY_QUIET_MS`] (a command is at work; see
    /// `check_foreground`). Tracked independently of the attention latches
    /// so the rail's "processing" bar reflects reality immediately. The
    /// daemon emits `Event::Foreground` when this flips and when the
    /// foreground job changes (`fg_job`); see `foreground_tick`.
    fg_busy: bool,
    /// The PTY's foreground job as last reported to the attached client:
    /// its process group, whether that is the shell, and its leader's argv
    /// summary. Independent of output: an agent CLI parked at its prompt
    /// makes none, so it reads idle (`fg_busy`), yet it is still the job; the
    /// app's session header follows this. `None` until the current
    /// attachment has heard it (see `on_attach`).
    fg_job: Option<ForegroundJob>,
}

/// Output-quiet window before considering the byte stream "calm"
/// enough to even consider a notification. Short — kernel signals
/// do most of the discriminating now.
pub const OUTPUT_QUIET_MS: u64 = 2_000;

/// A foreground child must have produced output within this window to count as
/// "actively working" for the rail's processing bar. 2s comfortably spans
/// Claude Code's ~1s spinner redraw and inter-token gaps, so the bar stays lit
/// through a task and falls quiet ~2s after the agent parks at its prompt.
pub const FG_BUSY_QUIET_MS: u64 = 2_000;

/// Minimum bytes since the last attention emit. Filters out a
/// freshly-spawned shell whose only output is the prompt itself.
pub const MIN_BYTES_FOR_ATTENTION: u64 = 200;

/// Grace window after a client (re)attaches during which no attention
/// fires. Must comfortably outlast the frontend's post-reattach
/// SIGWINCH redraw (~600ms) plus the time the TUI takes to repaint and
/// settle, so that redraw burst is never mistaken for a fresh
/// busy→idle transition.
pub const ATTACH_GRACE_MS: u64 = 3_000;

impl Session {
    pub fn new(id: TerminalId, label: String, cwd: String, started_at: i64) -> Self {
        let log_file = match open_pty_log(&id) {
            Ok(f) => Some(f),
            Err(e) => {
                warn!(id = %id, error = %e, "failed to open pty log file");
                None
            }
        };
        Self {
            id,
            label,
            cwd,
            started_at,
            running: true,
            pid: None,
            seq: Arc::new(AtomicU64::new(0)),
            ring: VecDeque::new(),
            ring_bytes: 0,
            log_file,
            attached: None,
            last_data_at: Instant::now(),
            bytes_since_attention: 0,
            attention_pending: false,
            shell_pid: None,
            last_fg_pgroup: None,
            last_cpu_sample: None,
            consecutive_idle_ticks: 0,
            attention_grace_until: None,
            saw_fg_activity: false,
            fg_busy: false,
            fg_job: None,
        }
    }

    /// Record a chunk of output from the PTY reader thread.
    ///
    /// 1. Assigns the next seq number.
    /// 2. Stores in ring buffer (evicting oldest if over RING_CAP).
    /// 3. Appends to disk log.
    /// 4. Forwards to attached client (if any).
    pub fn push_output(&mut self, data: &[u8]) {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed);

        // ---- attention-detection state ----
        self.last_data_at = Instant::now();
        self.bytes_since_attention = self.bytes_since_attention.saturating_add(data.len() as u64);
        // New output → reset the latch so the next idle window can
        // re-fire if conditions remain met.
        self.attention_pending = false;

        // ---- ring buffer ----
        self.ring.push_back((seq, data.to_vec()));
        self.ring_bytes += data.len();
        while self.ring_bytes > RING_CAP {
            if let Some((_, old)) = self.ring.pop_front() {
                self.ring_bytes = self.ring_bytes.saturating_sub(old.len());
            } else {
                break;
            }
        }

        // ---- disk log ----
        if let Some(ref mut f) = self.log_file {
            if let Err(e) = append_pty_log(f, data) {
                warn!(id = %self.id, error = %e, "pty log write failed");
            }
        }

        // ---- attached client ----
        if let Some(ref tx) = self.attached {
            let event = Event::Data {
                id: self.id.clone(),
                seq,
                bytes: base64::engine::general_purpose::STANDARD.encode(data),
            };
            let line = event.to_line();
            if tx.send(line).is_err() {
                debug!(id = %self.id, "attached client disconnected during push");
                self.attached = None;
            }
        }
    }

    /// Mark the PTY as exited and notify attached client.
    ///
    /// Deliberately does NOT close the disk log: `cmd_kill` calls this right
    /// after signalling, while the shell may still be flushing output that
    /// must reach the log. The reader thread closes the log via
    /// [`Self::close_log`] once the PTY actually EOFs.
    pub fn mark_exit(&mut self, code: Option<i32>) {
        self.running = false;
        if let Some(ref tx) = self.attached {
            let event = Event::Exit {
                id: self.id.clone(),
                code,
            };
            let _ = tx.send(event.to_line());
        }
        self.attached = None;
    }

    /// Close the disk-log handle. An exited session only serves scrollback
    /// replays, which read the log from disk by path — keeping the fd open
    /// would leak it for the daemon's lifetime (sessions outlive their shells
    /// so reattach keeps working across app restarts).
    pub fn close_log(&mut self) {
        self.log_file = None;
    }

    /// Attach a client.  Returns the backlog of (seq, bytes) tuples with
    /// seq >= since_seq so the caller can replay them.
    pub fn attach(&mut self, client: ClientSender, since_seq: u64) -> Vec<(u64, Vec<u8>)> {
        // Drop previous attachment if any (send nothing; the old client's TCP
        // loop will get an error on next read and close gracefully).
        self.attached = Some(client);

        // Collect backlog from ring buffer.
        self.ring
            .iter()
            .filter(|(s, _)| *s >= since_seq)
            .map(|(s, d)| (*s, d.clone()))
            .collect()
    }

    /// Detach whichever client is currently attached.
    pub fn detach(&mut self) {
        self.attached = None;
    }

    /// Reset attention bookkeeping for a fresh (re)attach.
    ///
    /// Sessions outlive the app (the daemon survives restarts), so a
    /// session that has been parked for hours retains "idle" state.
    /// When the UI reconnects it also fires a SIGWINCH that makes
    /// alt-screen TUIs redraw. Both look like a busy→idle transition to
    /// the detector. We arm a grace window and clear the activity latch
    /// + sampling baselines so the *next* alert only fires on a genuine
    /// transition observed live after this attach — not on whatever the
    /// session happened to be doing when the client showed up.
    pub fn on_attach(&mut self) {
        self.attention_grace_until =
            Some(Instant::now() + Duration::from_millis(ATTACH_GRACE_MS));
        self.attention_pending = false;
        self.reset_attention_baselines();
        // Forget the foreground state too. `check_foreground` only speaks on a
        // FLIP, so a client attaching to a session that is already mid-command
        // (the normal case after an app restart) would never hear about it —
        // the rail would show an idle shell while a build runs. Clearing the
        // latch makes the next tick report the true state, with its command.
        self.fg_busy = false;
        // The same for the foreground job: the next determinate tick reports
        // it to the new attachment, whatever it is.
        self.fg_job = None;
    }

    /// Wipe the live attention baselines — byte counter, CPU sample,
    /// idle-tick counter, foreground-pgroup history and activity latch —
    /// so detection restarts from a clean slate with no stale diff.
    ///
    /// Shared by [`Self::on_attach`] (at connect time) and the grace
    /// expiry in [`Self::check_attention`]: the latter discards the
    /// reattach SIGWINCH redraw burst, which lands *during* the grace
    /// window, so its bytes and the transient repaint CPU never seed the
    /// first post-grace measurement.
    fn reset_attention_baselines(&mut self) {
        self.saw_fg_activity = false;
        self.bytes_since_attention = 0;
        self.last_cpu_sample = None;
        self.consecutive_idle_ticks = 0;
        self.last_fg_pgroup = None;
        self.last_data_at = Instant::now();
    }

    /// Returns whether there is a LIVE attached client. A sender whose
    /// receiving end is gone (its connection's writer thread exited without
    /// the per-connection cleanup running, e.g. on a panic) counts as
    /// detached — otherwise a quiet session would hold a dead attachment
    /// forever and pin the daemon's idle auto-exit.
    pub fn has_client(&self) -> bool {
        self.attached.as_ref().is_some_and(|tx| !tx.is_closed())
    }

    /// Returns whether the attached client (if any) sends through the same
    /// channel as `tx` — i.e. whether `tx`'s connection owns the attachment.
    pub fn is_attached_to(&self, tx: &ClientSender) -> bool {
        self.attached
            .as_ref()
            .is_some_and(|a| a.same_channel(tx))
    }

    /// Returns the current highest seq (0 if nothing received yet).
    #[allow(dead_code)] // Used in Phase 2 for attach optimisation
    pub fn current_seq(&self) -> u64 {
        self.seq.load(Ordering::Relaxed)
    }

    /// Returns the oldest seq still in the ring buffer, or `u64::MAX` if empty.
    pub fn ring_oldest_seq(&self) -> u64 {
        self.ring.front().map(|(s, _)| *s).unwrap_or(u64::MAX)
    }

    /// Called by the periodic tick task. Uses kernel signals
    /// (foreground pgroup + foreground process CPU delta) to decide
    /// whether the session is waiting on the user.
    ///
    /// `fg_pgroup` is the result of `tcgetpgrp(master_fd)` —
    /// supplied by the caller because only the caller can access
    /// the `MasterPty` handles. `None` means "couldn't determine"
    /// (we bail safely).
    ///
    /// Two events can fire, both reported as a single boolean:
    ///   - **command-finished**: fg pgroup transitioned away from a
    ///     non-shell child back to the shell. The child just exited
    ///     (npm install done, tests finished, etc.).
    ///   - **tui-parked**: fg is not the shell, the foreground
    ///     process's CPU usage has been <1% for two consecutive
    ///     ticks, and the byte stream has been quiet for
    ///     OUTPUT_QUIET_MS. The process is blocked on `read()` —
    ///     classic "Claude Code is waiting" signature.
    pub fn check_attention(&mut self, fg_pgroup: Option<i32>) -> bool {
        if !self.running {
            return false;
        }
        // Post-(re)attach grace: ignore everything (including the
        // SIGWINCH redraw burst the reattach itself provokes) until the
        // window elapses. We deliberately touch no other state here so
        // that when detection resumes the baselines are exactly what
        // `on_attach` reset them to — a clean slate, not a stale diff.
        if let Some(until) = self.attention_grace_until {
            if Instant::now() < until {
                return false;
            }
            // Grace just elapsed: discard the reattach redraw burst (and
            // any pre-grace CPU/pgroup readings) so detection resumes
            // from a genuinely clean slate, not a stale diff.
            self.attention_grace_until = None;
            self.reset_attention_baselines();
        }
        if self.attention_pending {
            return false;
        }
        if self.bytes_since_attention < MIN_BYTES_FOR_ATTENTION {
            return false;
        }

        let Some(fg) = fg_pgroup else {
            return false;
        };
        if fg <= 0 {
            return false;
        }
        let Some(shell_pid) = self.shell_pid else {
            return false;
        };

        let prev_fg = self.last_fg_pgroup;
        self.last_fg_pgroup = Some(fg);

        // ── Event A: command-finished ─────────────────────────────
        // Shell just regained PTY control after a non-shell child.
        if fg == shell_pid {
            // Reset CPU tracking — we only care about CPU while a
            // child is foreground.
            self.last_cpu_sample = None;
            self.consecutive_idle_ticks = 0;
            if let Some(prev) = prev_fg {
                if prev != 0 && prev != shell_pid {
                    self.attention_pending = true;
                    self.bytes_since_attention = 0;
                    return true;
                }
            }
            return false;
        }

        // ── Event B: TUI parked ───────────────────────────────────
        // A child process is foreground; sample CPU and check if
        // it's been quiet on both fronts (CPU + bytes).
        let total_ns = match proc_total_cpu_ns(fg) {
            Some(n) => n,
            None => {
                self.consecutive_idle_ticks = 0;
                return false;
            }
        };
        let now = Instant::now();
        // Whether we have a real prior sample to diff against. The very
        // first post-attach sample is "unknown" (no baseline) — it must
        // count as neither idle nor activity, otherwise reattaching onto
        // a parked TUI would record a phantom busy tick.
        let had_prev_sample = self.last_cpu_sample.is_some();
        let is_idle_now = match self.last_cpu_sample {
            Some((t, prev_ns)) => {
                let wall_ns = now.duration_since(t).as_nanos() as u64;
                if wall_ns == 0 {
                    false
                } else {
                    let cpu_delta = total_ns.saturating_sub(prev_ns);
                    // <1% CPU over the sample window.
                    cpu_delta.saturating_mul(100) < wall_ns
                }
            }
            None => false, // First sample — can't tell yet.
        };
        self.last_cpu_sample = Some((now, total_ns));

        if is_idle_now {
            self.consecutive_idle_ticks = self.consecutive_idle_ticks.saturating_add(1);
        } else {
            self.consecutive_idle_ticks = 0;
            // A *measured* busy tick (we had a baseline and CPU moved)
            // marks the session as having genuinely worked since attach.
            if had_prev_sample {
                self.saw_fg_activity = true;
            }
        }

        let quiet = self.last_data_at.elapsed() >= Duration::from_millis(OUTPUT_QUIET_MS);

        // Only fire on a busy→idle transition we actually witnessed
        // (`saw_fg_activity`). A TUI that was already parked when the
        // client attached produces idle ticks forever but never a busy
        // one, so it stays silent — which is the whole point.
        if self.consecutive_idle_ticks >= 2 && quiet && self.saw_fg_activity {
            self.attention_pending = true;
            self.bytes_since_attention = 0;
            self.consecutive_idle_ticks = 0;
            return true;
        }
        false
    }

    /// Emit an `Event::Attention` to the attached client, if any.
    /// Caller is expected to have just gotten `true` from
    /// `check_attention()`.
    pub fn emit_attention(&self) {
        if let Some(ref tx) = self.attached {
            let event = Event::Attention {
                id: self.id.clone(),
            };
            let _ = tx.send(event.to_line());
        }
    }

    /// Update the "actively working" state and return `Some(new_state)` when it
    /// FLIPS (else `None`). The rail's processing bar should mean *a command is
    /// doing something now*, so busy requires both:
    ///   1. a non-shell child owns the PTY (`fg != shell`), and
    ///   2. that child has produced output within [`FG_BUSY_QUIET_MS`].
    ///
    /// Condition 2 is what makes a long-running TUI like Claude Code behave:
    /// while it works it streams a spinner + tokens + tool output (so output is
    /// recent → busy), and when it parks at its prompt waiting for input the
    /// stream falls quiet (→ idle), even though it's still the foreground
    /// process the whole session. Process-group ownership alone would mark the
    /// bar busy for the entire time such a TUI is open.
    ///
    /// No latch or grace window — unlike `check_attention`, this reads only
    /// `fg`, `shell_pid`, and `last_data_at`, so it never perturbs attention. An
    /// indeterminate fg reading leaves the state unchanged (no flicker).
    ///
    /// The `!running` branch only keeps internal state honest — by the time a
    /// session is dead its client has already detached, so it emits nothing; the
    /// frontend clears `busy` off the `pty://exit` event instead.
    pub fn check_foreground(&mut self, fg_pgroup: Option<i32>) -> Option<bool> {
        if !self.running {
            return self.set_fg_busy(false);
        }
        let (Some(fg), Some(shell)) = (fg_pgroup, self.shell_pid) else {
            return None;
        };
        if fg <= 0 {
            return None;
        }
        let child_fg = fg != shell;
        let active = self.last_data_at.elapsed() < Duration::from_millis(FG_BUSY_QUIET_MS);
        self.set_fg_busy(child_fg && active)
    }

    /// Set `fg_busy`, returning `Some(value)` only on a change.
    fn set_fg_busy(&mut self, busy: bool) -> Option<bool> {
        if busy == self.fg_busy {
            None
        } else {
            self.fg_busy = busy;
            Some(busy)
        }
    }

    /// Note the PTY's foreground job: `true` when its process group changed
    /// (a job took the terminal, left it to the next one or back to the
    /// shell), or when the current attachment hasn't heard it yet. `resolve`
    /// reads the new group leader's argv summary (`foreground_command`); it
    /// runs only on a change, and never for the shell. An indeterminate
    /// reading, or a session that has exited, changes nothing.
    ///
    /// Unlike [`Self::check_foreground`] this reads no output: an agent CLI
    /// parked at its prompt, silent for minutes, is still the job. What it
    /// runs stays in its process group and doesn't change the job either; a
    /// new group is a different job (a nested shell's next command, the
    /// second command of `claude; npm run dev`).
    pub fn check_job(&mut self, fg_pgroup: Option<i32>, resolve: impl Fn(i32) -> Option<String>) -> bool {
        if !self.running {
            return false;
        }
        let (Some(fg), Some(shell)) = (fg_pgroup, self.shell_pid) else {
            return false;
        };
        if fg <= 0 || self.fg_job.as_ref().is_some_and(|j| j.pgid == fg) {
            return false;
        }
        let is_shell = fg == shell;
        self.fg_job = Some(ForegroundJob {
            pgid: fg,
            shell: is_shell,
            command: if is_shell { None } else { resolve(fg) },
        });
        true
    }

    /// The job's leader read again as the job turns busy (`command`, already
    /// resolved for the busy transition): the first reading can fall between
    /// the shell's fork and the program's exec and name the shell's copy.
    /// `true` when it changed what the job says.
    fn refresh_job_command(&mut self, fg_pgroup: Option<i32>, command: &str) -> bool {
        match self.fg_job.as_mut() {
            Some(job) if !job.shell && Some(job.pgid) == fg_pgroup && job.command.as_deref() != Some(command) => {
                job.command = Some(command.to_string());
                true
            }
            _ => false,
        }
    }

    /// One tick of the foreground signals for `fg_pgroup`: the event to send,
    /// when `busy` flipped or the job changed (else `None`). Every event
    /// carries the current job; `command` is the busy transition's (only on
    /// the way into busy), as before.
    ///
    /// `fg_pgroup` is a process GROUP id, read as a pid by `resolve`: the shell
    /// makes each job's leader its own group, so they coincide, the same
    /// assumption `proc_total_cpu_ns(fg)` relies on. The argv lookups happen
    /// only on a change, not once per tick.
    pub fn foreground_tick(
        &mut self,
        fg_pgroup: Option<i32>,
        resolve: impl Fn(i32) -> Option<String>,
    ) -> Option<Event> {
        let busy_flip = self.check_foreground(fg_pgroup);
        let mut job_changed = self.check_job(fg_pgroup, &resolve);
        let command = if busy_flip == Some(true) {
            fg_pgroup.and_then(&resolve)
        } else {
            None
        };
        if let Some(c) = command.as_deref() {
            job_changed |= self.refresh_job_command(fg_pgroup, c);
        }
        if busy_flip.is_none() && !job_changed {
            return None;
        }
        Some(Event::Foreground {
            id: self.id.clone(),
            busy: self.fg_busy,
            command,
            job: self.fg_job.clone(),
        })
    }

    /// Send an event to the attached client, if any.
    pub fn send_event(&self, event: Event) {
        if let Some(ref tx) = self.attached {
            let _ = tx.send(event.to_line());
        }
    }
}

/// A short, human-readable summary of the command running as `pid` — the
/// executable's basename plus up to two arguments ("npm run dev",
/// "cargo build --release"). `None` whenever the platform can't answer, which
/// callers treat as "unknown", never as an error.
///
/// The frontend needs argv, not just the executable name: every JS toolchain
/// reports its leader as `node`, so `node` alone cannot tell a dev server from
/// a test run.
pub fn foreground_command(pid: i32) -> Option<String> {
    platform_command(pid)
}

#[cfg(target_os = "macos")]
fn platform_command(pid: i32) -> Option<String> {
    // KERN_PROCARGS2 is the only route to another process's argv on
    // Darwin. Layout: [argc: i32][exec path\0][NUL padding][argv0\0]…
    // The constants are defined here rather than taken from libc so the
    // build doesn't depend on which of them that version happens to
    // re-export for apple targets.
    const CTL_KERN: libc::c_int = 1;
    const KERN_PROCARGS2: libc::c_int = 49;
    // The probe returns the process's whole (page-rounded) argument space,
    // not the argv length. Darwin takes at most ARG_MAX bytes of arguments and
    // environment together: 1 MiB, and 256 KiB on older macOS (`sandbox.rs`
    // has a test that asks the system). The cap is a sanity bound on what we
    // will allocate for a kernel answer, not a promise about argv's size.
    const MAX_ARGS_BYTES: libc::size_t = 1 << 20;

    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    // SAFETY: `sysctl` with a null oldp writes only `size`, telling us how
    // big the buffer must be. `mib` is a 3-element array and we pass 3.
    let ret = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if ret != 0 || size == 0 || size > MAX_ARGS_BYTES {
        return None;
    }
    let mut buf = vec![0u8; size];
    // SAFETY: the buffer is exactly `size` bytes, which is what the probe
    // above asked the kernel for; `size` is updated to the bytes written.
    let ret = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            buf.as_mut_ptr() as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if ret != 0 || size > buf.len() {
        return None;
    }
    buf.truncate(size);
    parse_procargs2(&buf)
}

// The daemon is macOS-only today (its CPU sampling uses `proc_pidinfo`
// unconditionally), so this branch cannot be exercised yet. It is kept so the
// day the daemon is ported the role vocabulary comes with it, not after it.
#[cfg(target_os = "linux")]
fn platform_command(pid: i32) -> Option<String> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    summarise_argv(raw.split(|b| *b == 0).map(String::from_utf8_lossy))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn platform_command(_pid: i32) -> Option<String> {
    None
}

/// Pull argv out of a `KERN_PROCARGS2` blob and summarise it. Kept separate
/// from the syscall so the parsing is unit-testable on any platform.
#[allow(dead_code)] // only called on macOS; tested everywhere
fn parse_procargs2(buf: &[u8]) -> Option<String> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc <= 0 {
        return None;
    }
    // After the count comes the exec path, then NUL padding, then exactly
    // `argc` NUL-terminated argv entries, then envp. Empties are only skipped
    // while they ARE the padding: filtering them throughout would drop a
    // legitimately empty argument (`mytool "" --x`) and slide the take-window
    // one slot into the environment, leaking `KEY=value` into the UI.
    let mut parts = buf[4..].split(|b| *b == 0);
    let exec = loop {
        let s = parts.next()?;
        if !s.is_empty() {
            break String::from_utf8_lossy(s);
        }
    };
    let mut argv: Vec<std::borrow::Cow<'_, str>> = Vec::new();
    let mut started = false;
    for s in parts {
        if !started {
            if s.is_empty() {
                continue; // still in the alignment padding
            }
            started = true;
        }
        if argv.len() == argc as usize {
            break;
        }
        argv.push(String::from_utf8_lossy(s));
    }
    // argv[0] is normally the same string as the exec path; prefer argv when
    // it is there, and fall back to the exec path for a bare process.
    if argv.is_empty() {
        summarise_argv(std::iter::once(exec))
    } else {
        summarise_argv(argv.into_iter())
    }
}

/// Basename of argv[0] plus up to two **non-flag** arguments, capped so a
/// pathological command line can never turn into a wall of text on the wire.
///
/// Flags are dropped here rather than downstream because the window is only
/// three tokens wide: `npm --silent run dev` would otherwise arrive as
/// "npm --silent run" and classify as nothing at all. The frontend
/// (`lib/sessionRole.ts`) reads the subcommand, which is what survives.
fn summarise_argv<'a>(args: impl Iterator<Item = std::borrow::Cow<'a, str>>) -> Option<String> {
    const MAX_LEN: usize = 96;
    let mut parts = args.filter(|s| !s.is_empty());
    let first = parts.next()?;
    let mut out = first.rsplit('/').next().unwrap_or(&first).to_string();
    if out.is_empty() {
        return None;
    }
    for arg in parts.filter(|a| !a.starts_with('-')).take(2) {
        if out.len() + arg.len() + 1 > MAX_LEN {
            break;
        }
        out.push(' ');
        out.push_str(&arg);
    }
    Some(out)
}

/// Sum of user + system CPU time for `pid` in nanoseconds, as
/// reported by `proc_pidinfo(PROC_PIDTASKINFO)`. Returns `None` if
/// the process has gone away or libc rejects the call.
///
/// We only sum the parent's CPU because the cost of walking the
/// whole process group every second would be too high for what is
/// already a heuristic; modern TUIs (Claude Code, vim, less) keep
/// almost all CPU in the parent process anyway. If we ever need
/// process-group totals the right tool is `proc_listpidspath` or a
/// `kqueue` walk.
fn proc_total_cpu_ns(pid: i32) -> Option<u64> {
    let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    // SAFETY: `proc_pidinfo` is documented to write exactly `size`
    // bytes when it returns `size`, and our buffer is exactly that
    // big. `pid` may be invalid; libc handles that by returning <= 0.
    let ret = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTASKINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        )
    };
    if ret == size {
        Some(info.pti_total_user + info.pti_total_system)
    } else {
        None
    }
}

/// Most input a session holds for its program before it refuses more (1 MiB).
/// A single write larger than this is still taken when nothing is waiting, so
/// one big paste always goes through.
pub const INPUT_QUEUE_CAP: usize = 1024 * 1024;

/// Why a session's input queue turned a write away.
#[derive(Debug, PartialEq, Eq)]
pub enum InputRefused {
    /// [`INPUT_QUEUE_CAP`] bytes are already waiting: the program isn't reading.
    Full,
    /// The writer thread is gone: the PTY refused a write (the program exited).
    Closed,
}

/// A session's input side. A dedicated `pty-writer-*` thread owns the PTY
/// writer and drains a FIFO of chunks into it. A PTY write blocks once the
/// program on the other end stops reading (stopped with Ctrl+Z, busy, a big
/// paste into a slow TUI); on its own thread that block holds up this
/// session's input only, never the daemon's lock or the client connection
/// that sent it (the app sends every terminal's requests over one connection).
#[derive(Clone)]
pub struct PtyInput {
    tx: std::sync::mpsc::Sender<Vec<u8>>,
    /// Bytes queued or being written that the PTY has not taken yet.
    pending: Arc<AtomicUsize>,
}

impl PtyInput {
    pub fn spawn(id: &str, mut writer: Box<dyn Write + Send>) -> std::io::Result<Self> {
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let pending = Arc::new(AtomicUsize::new(0));
        let drained = Arc::clone(&pending);
        let thread_id = id.to_string();
        std::thread::Builder::new()
            .name(format!("pty-writer-{id}"))
            .spawn(move || {
                // Ends when every sender is gone (the session's handles were
                // dropped) or the PTY refuses a write (the program exited);
                // either way the writer's fd closes with the thread.
                while let Ok(chunk) = rx.recv() {
                    let res = writer.write_all(&chunk).and_then(|_| writer.flush());
                    drained.fetch_sub(chunk.len(), Ordering::AcqRel);
                    if let Err(e) = res {
                        debug!(id = %thread_id, error = %e, "pty write failed; input closed");
                        break;
                    }
                }
            })?;
        Ok(Self { tx, pending })
    }

    /// Queue `data` for the program without waiting for it to be read.
    pub fn send(&self, data: Vec<u8>) -> Result<(), InputRefused> {
        let len = data.len();
        let before = self.pending.fetch_add(len, Ordering::AcqRel);
        if before > 0 && before + len > INPUT_QUEUE_CAP {
            self.pending.fetch_sub(len, Ordering::AcqRel);
            return Err(InputRefused::Full);
        }
        if self.tx.send(data).is_err() {
            self.pending.fetch_sub(len, Ordering::AcqRel);
            return Err(InputRefused::Closed);
        }
        Ok(())
    }

    /// Bytes waiting for the program to read them.
    pub fn pending(&self) -> usize {
        self.pending.load(Ordering::Acquire)
    }
}

/// Owned PTY handles held separately from the `Session` so we can take them
/// out of the lock when starting the reader thread.
pub struct PtyHandles {
    pub master: Box<dyn MasterPty + Send>,
    pub input: PtyInput,
    pub child: Box<dyn Child + Send + Sync>,
}

impl PtyHandles {
    pub fn resize(&mut self, rows: u16, cols: u16) -> anyhow::Result<()> {
        self.master
            .resize(PtySize {
                rows: rows.max(1),
                cols: cols.max(1),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| anyhow::anyhow!("resize: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_evicts_oldest_when_full() {
        let tmp = tempfile::TempDir::new().unwrap();
        std::env::set_var("HOME", tmp.path());

        let mut sess = Session::new("ring-test".into(), "label".into(), "/tmp".into(), 0);
        // Push exactly RING_CAP + 1 bytes in two chunks.
        let big = vec![0u8; RING_CAP];
        sess.push_output(&big);
        sess.push_output(b"tail");
        // Ring should have evicted the big chunk.
        assert!(sess.ring_bytes <= RING_CAP);
        // The most recent chunk should still be present.
        assert!(sess.ring.back().map(|(_, d)| d.as_slice()) == Some(b"tail".as_ref()));
    }

    #[test]
    fn attach_returns_backlog_since_seq() {
        let tmp = tempfile::TempDir::new().unwrap();
        std::env::set_var("HOME", tmp.path());

        let mut sess = Session::new("bl-test".into(), "label".into(), "/tmp".into(), 0);
        sess.push_output(b"first"); // seq 0
        sess.push_output(b"second"); // seq 1
        sess.push_output(b"third"); // seq 2

        let (tx, _rx) = mpsc::unbounded_channel();
        let backlog = sess.attach(tx, 1);
        // Should get seq 1 and seq 2.
        assert_eq!(backlog.len(), 2);
        assert_eq!(backlog[0].0, 1);
        assert_eq!(backlog[0].1, b"second");
        assert_eq!(backlog[1].0, 2);
        assert_eq!(backlog[1].1, b"third");
    }

    fn new_sess() -> Session {
        let tmp = tempfile::TempDir::new().unwrap();
        std::env::set_var("HOME", tmp.path());
        Session::new("attn-test".into(), "label".into(), "/tmp".into(), 0)
    }

    /// KERN_PROCARGS2 blob: argc, the exec path, NUL padding, then argv.
    fn procargs2(argc: i32, exec: &str, argv: &[&str]) -> Vec<u8> {
        let mut buf = argc.to_ne_bytes().to_vec();
        buf.extend_from_slice(exec.as_bytes());
        buf.extend_from_slice(&[0, 0, 0]); // terminator + alignment padding
        for a in argv {
            buf.extend_from_slice(a.as_bytes());
            buf.push(0);
        }
        buf
    }

    #[test]
    fn procargs2_summarises_argv_not_the_exec_path() {
        let blob = procargs2(3, "/usr/local/bin/node", &["/usr/local/bin/npm", "run", "dev"]);
        assert_eq!(parse_procargs2(&blob).as_deref(), Some("npm run dev"));
    }

    /// A bare process (argv beyond the exec path never materialised) still
    /// reports something useful rather than nothing.
    #[test]
    fn procargs2_falls_back_to_the_exec_path() {
        let mut buf = 1i32.to_ne_bytes().to_vec();
        buf.extend_from_slice(b"/bin/zsh");
        buf.push(0);
        assert_eq!(parse_procargs2(&buf).as_deref(), Some("zsh"));
    }

    /// An empty argument must be counted, not skipped — skipping it would
    /// slide the take-window one slot into envp and leak `KEY=value`.
    #[test]
    fn procargs2_does_not_leak_the_environment() {
        let mut buf = 3i32.to_ne_bytes().to_vec();
        buf.extend_from_slice(b"/usr/bin/mytool");
        buf.extend_from_slice(&[0, 0]);
        for entry in ["mytool", "", "--x"] {
            buf.extend_from_slice(entry.as_bytes());
            buf.push(0);
        }
        buf.extend_from_slice(b"SECRET=hunter2\0");
        let out = parse_procargs2(&buf).unwrap();
        assert!(!out.contains("SECRET"), "env leaked into: {out}");
        assert_eq!(out, "mytool");
    }

    /// Flags are dropped so the three-token window carries the subcommand the
    /// frontend classifies on.
    #[test]
    fn argv_summary_drops_flags_to_keep_the_subcommand() {
        let args = ["/usr/local/bin/npm", "--silent", "run", "dev"];
        let summary = summarise_argv(args.iter().map(|s| std::borrow::Cow::Borrowed(*s)));
        assert_eq!(summary.as_deref(), Some("npm run dev"));
    }

    #[test]
    fn procargs2_rejects_garbage() {
        assert_eq!(parse_procargs2(&[]), None);
        assert_eq!(parse_procargs2(&0i32.to_ne_bytes()), None);
        assert_eq!(parse_procargs2(&(-1i32).to_ne_bytes()), None);
    }

    #[test]
    fn argv_summary_keeps_three_tokens_and_caps_length() {
        let args = ["/opt/homebrew/bin/cargo", "build", "--release", "--locked"];
        let summary = summarise_argv(args.iter().map(|s| std::borrow::Cow::Borrowed(*s)));
        assert_eq!(summary.as_deref(), Some("cargo build"), "flags are dropped");

        let long = "x".repeat(200);
        let args = ["git", long.as_str()];
        let summary = summarise_argv(args.iter().map(|s| std::borrow::Cow::Borrowed(*s)));
        assert_eq!(summary.as_deref(), Some("git"), "an oversized arg is dropped whole");
    }

    /// Busy requires a non-shell child AND recent output; it flips only on a
    /// change, and a foreground TUI that goes quiet (parks at its prompt) drops
    /// to idle even though it still owns the PTY.
    #[test]
    fn foreground_busy_requires_child_and_recent_output() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now(); // fresh output

        // Shell at prompt → not busy; no change from the default false.
        assert_eq!(sess.check_foreground(Some(100)), None);
        // A child with recent output → busy=true (a flip).
        assert_eq!(sess.check_foreground(Some(200)), Some(true));
        // Still the same active child → no re-emit.
        assert_eq!(sess.check_foreground(Some(200)), None);
        // The child stays foreground but the stream goes quiet (parked at its
        // prompt) → idle, even though it still owns the PTY.
        sess.last_data_at = Instant::now() - Duration::from_millis(FG_BUSY_QUIET_MS + 500);
        assert_eq!(sess.check_foreground(Some(200)), Some(false));
        // Output resumes (next task) → busy again.
        sess.last_data_at = Instant::now();
        assert_eq!(sess.check_foreground(Some(200)), Some(true));
        // Shell regains control → busy=false.
        assert_eq!(sess.check_foreground(Some(100)), Some(false));
        // An indeterminate reading (no fg pgroup) leaves state unchanged.
        assert_eq!(sess.check_foreground(None), None);
    }

    /// Independent of attention: busy tracks output even inside the attention
    /// grace window (it never reads or writes attention state).
    #[test]
    fn foreground_busy_ignores_attention_grace() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now();
        sess.attention_grace_until = Some(Instant::now() + Duration::from_secs(60));
        assert_eq!(sess.check_foreground(Some(200)), Some(true));
    }

    /// A stand-in for `foreground_command`: argv summaries by pid.
    fn argv(pid: i32) -> Option<String> {
        match pid {
            200 => Some("bash".into()),
            300 => Some("claude".into()),
            400 => Some("npm run dev".into()),
            _ => None,
        }
    }

    /// The job each tick's event reports, if it sent one.
    fn job_of(ev: Option<Event>) -> Option<Option<ForegroundJob>> {
        match ev {
            Some(Event::Foreground { job, .. }) => Some(job),
            Some(_) => panic!("not a foreground event"),
            None => None,
        }
    }

    fn job(pgid: i32, command: Option<&str>) -> Option<ForegroundJob> {
        Some(ForegroundJob { pgid, shell: false, command: command.map(str::to_string) })
    }

    fn shell_job() -> Option<ForegroundJob> {
        Some(ForegroundJob { pgid: 100, shell: true, command: None })
    }

    /// The job is ownership alone: an agent that parks at its prompt (busy
    /// drops) is still the job, and that change alone sends nothing about
    /// the job; the shell taking the terminal back does.
    #[test]
    fn foreground_job_ignores_output() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now();

        // The first determinate reading is always reported: the shell.
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), Some(shell_job()));
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), None);
        // The agent takes the terminal, writing as it starts.
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), Some(job(300, Some("claude"))));
        // It parks: busy drops (that is sent), the job is unchanged.
        sess.last_data_at = Instant::now() - Duration::from_millis(FG_BUSY_QUIET_MS + 500);
        match sess.foreground_tick(Some(300), argv) {
            Some(Event::Foreground { busy, job: j, .. }) => {
                assert!(!busy);
                assert_eq!(j, job(300, Some("claude")));
            }
            other => panic!("expected the busy flip, got {other:?}"),
        }
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), None);
        // Indeterminate readings change nothing.
        assert_eq!(job_of(sess.foreground_tick(None, argv)), None);
        assert_eq!(job_of(sess.foreground_tick(Some(0), argv)), None);
        // The shell takes the terminal back: a job-only change, sent.
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), Some(shell_job()));
    }

    /// A nested shell: its own next command is a new job, and quitting the
    /// agent hands the terminal back to the nested shell, which is not the
    /// agent, though the session's own shell never got it back.
    #[test]
    fn foreground_job_follows_a_nested_shell() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now() - Duration::from_secs(60); // quiet throughout
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), Some(shell_job()));
        assert_eq!(job_of(sess.foreground_tick(Some(200), argv)), Some(job(200, Some("bash"))));
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), Some(job(300, Some("claude"))));
        assert_eq!(job_of(sess.foreground_tick(Some(200), argv)), Some(job(200, Some("bash"))));
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), Some(shell_job()));
    }

    /// `claude; npm run dev`: one job straight after the other, never the
    /// shell in between, and no busy flip either (both write).
    #[test]
    fn foreground_job_follows_chained_commands() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now();
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), Some(job(300, Some("claude"))));
        assert_eq!(job_of(sess.foreground_tick(Some(400), argv)), Some(job(400, Some("npm run dev"))));
    }

    /// A reading that fell between the shell's fork and the program's exec
    /// named the shell's copy; the job is read again when it turns busy.
    #[test]
    fn foreground_job_is_read_again_when_it_turns_busy() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now() - Duration::from_secs(60);
        let before_exec = |_: i32| Some("-zsh".to_string());
        assert_eq!(job_of(sess.foreground_tick(Some(300), before_exec)), Some(job(300, Some("-zsh"))));
        sess.last_data_at = Instant::now();
        match sess.foreground_tick(Some(300), argv) {
            Some(Event::Foreground { busy, command, job: j, .. }) => {
                assert!(busy);
                assert_eq!(command.as_deref(), Some("claude"));
                assert_eq!(j, job(300, Some("claude")));
            }
            other => panic!("expected the busy flip, got {other:?}"),
        }
    }

    /// A new attachment hears the job on the next tick, even when nothing
    /// changed: it has no other way to learn it. An exited session reports
    /// nothing (the app clears it on `exit`).
    #[test]
    fn foreground_job_is_reported_again_after_attach() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now() - Duration::from_secs(60);
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), Some(job(300, Some("claude"))));
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), None);
        sess.on_attach();
        assert_eq!(job_of(sess.foreground_tick(Some(300), argv)), Some(job(300, Some("claude"))));
        sess.running = false;
        assert!(!sess.check_job(Some(100), argv));
    }

    /// The shell as the job never turns busy, so nothing but the job tells a
    /// client attaching to a session at its prompt whose the terminal is: it
    /// must still hear "shell" (an app that last saw an agent there would
    /// otherwise keep its header).
    #[test]
    fn a_reattaching_client_hears_the_shell_is_the_job() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        // Fresh output: a prompt redraw is still the shell's, never busy.
        sess.last_data_at = Instant::now();
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), Some(shell_job()));
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), None);
        sess.on_attach();
        assert_eq!(job_of(sess.foreground_tick(Some(100), argv)), Some(shell_job()));
    }

    /// The tick sends a busy-only change and a job-only change, with the
    /// current state of the other, and nothing when neither changed.
    #[test]
    fn foreground_tick_sends_each_kind_of_change() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now() - Duration::from_secs(60);
        sess.foreground_tick(Some(300), argv);
        // Busy only: the job is the same agent.
        sess.last_data_at = Instant::now();
        match sess.foreground_tick(Some(300), argv) {
            Some(Event::Foreground { busy, command, job: j, .. }) => {
                assert!(busy);
                assert_eq!(command.as_deref(), Some("claude"));
                assert_eq!(j, job(300, Some("claude")));
            }
            other => panic!("expected a busy-only event, got {other:?}"),
        }
        // Job only: still busy, a new group.
        match sess.foreground_tick(Some(400), argv) {
            Some(Event::Foreground { busy, command, job: j, .. }) => {
                assert!(busy);
                assert_eq!(command, None);
                assert_eq!(j, job(400, Some("npm run dev")));
            }
            other => panic!("expected a job-only event, got {other:?}"),
        }
        assert!(sess.foreground_tick(Some(400), argv).is_none());
    }

    /// A writer that blocks like a PTY whose program stopped reading: each
    /// write waits for a token on `gate`, then records what it took.
    struct GatedWriter {
        gate: std::sync::mpsc::Receiver<()>,
        taken: Arc<std::sync::Mutex<Vec<u8>>>,
    }

    impl Write for GatedWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.gate
                .recv()
                .map_err(|_| std::io::Error::from(std::io::ErrorKind::BrokenPipe))?;
            self.taken.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn gated_input() -> (PtyInput, std::sync::mpsc::Sender<()>, Arc<std::sync::Mutex<Vec<u8>>>) {
        let (open, gate) = std::sync::mpsc::channel();
        let taken = Arc::new(std::sync::Mutex::new(Vec::new()));
        let writer = GatedWriter { gate, taken: Arc::clone(&taken) };
        (PtyInput::spawn("gated", Box::new(writer)).unwrap(), open, taken)
    }

    fn wait_until(what: &str, cond: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Input to a program that isn't reading is queued and the call returns
    /// at once; the queue refuses more past its cap, and once the program
    /// reads again everything arrives in order (#1741).
    #[test]
    fn input_queues_without_blocking_and_refuses_past_the_cap() {
        let (input, open, taken) = gated_input();

        let started = Instant::now();
        input.send(b"first ".to_vec()).unwrap();
        input.send(b"second".to_vec()).unwrap();
        assert!(started.elapsed() < Duration::from_secs(1), "send waited for the writer");
        assert_eq!(input.pending(), 12);

        // Past the cap: refused, and the queue is unchanged.
        assert_eq!(input.send(vec![b'x'; INPUT_QUEUE_CAP]), Err(InputRefused::Full));
        assert_eq!(input.pending(), 12);

        // The program reads again: both chunks arrive, in order.
        open.send(()).unwrap();
        open.send(()).unwrap();
        wait_until("the queue to drain", || input.pending() == 0);
        assert_eq!(taken.lock().unwrap().as_slice(), b"first second");
    }

    /// One write larger than the cap still goes through when nothing waits.
    #[test]
    fn input_takes_one_oversized_write_when_empty() {
        let (input, open, taken) = gated_input();
        input.send(vec![b'p'; INPUT_QUEUE_CAP + 1]).unwrap();
        open.send(()).unwrap();
        wait_until("the paste to drain", || input.pending() == 0);
        assert_eq!(taken.lock().unwrap().len(), INPUT_QUEUE_CAP + 1);
    }

    /// When the PTY refuses a write (the program exited), later input is
    /// turned away instead of piling up.
    #[test]
    fn input_closes_when_the_pty_refuses_a_write() {
        let (input, open, _taken) = gated_input();
        drop(open); // every write now fails
        input.send(b"lost".to_vec()).unwrap();
        wait_until("the writer thread to stop", || input.send(b"x".to_vec()).is_err());
        assert_eq!(input.send(b"more".to_vec()), Err(InputRefused::Closed));
    }

    /// A dead session is never busy.
    #[test]
    fn foreground_clears_when_not_running() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.last_data_at = Instant::now();
        assert_eq!(sess.check_foreground(Some(200)), Some(true));
        sess.running = false;
        assert_eq!(sess.check_foreground(Some(200)), Some(false));
    }

    /// Event A (command-finished): the foreground pgroup transitions from
    /// a non-shell child back to the shell → fire, once the grace window
    /// has elapsed and there was substantial output.
    #[test]
    fn command_finished_fires_after_grace() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.bytes_since_attention = MIN_BYTES_FOR_ATTENTION;
        sess.attention_grace_until = None; // grace already elapsed

        // Tick 1: a child owns the PTY. Records prev_fg, doesn't fire.
        assert!(!sess.check_attention(Some(200)));
        // Tick 2: shell regained control → the child exited → fire.
        assert!(sess.check_attention(Some(100)));
        // Latched: a second identical tick must not re-fire.
        assert!(!sess.check_attention(Some(100)));
    }

    /// During the post-attach grace window, even a clean command-finished
    /// transition is suppressed — this is what stops several workspaces
    /// lighting up the instant the app reattaches on startup.
    #[test]
    fn grace_suppresses_command_finished() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.bytes_since_attention = MIN_BYTES_FOR_ATTENTION;
        // Wide-open grace window.
        sess.attention_grace_until = Some(Instant::now() + Duration::from_secs(60));

        // The child→shell transition happens entirely inside the grace
        // window and must not fire.
        assert!(!sess.check_attention(Some(200)));
        assert!(!sess.check_attention(Some(100)));
    }

    /// `on_attach` arms the grace window and wipes the activity latch and
    /// sampling baselines so a session that was parked before the client
    /// connected can't fire until it does fresh work.
    #[test]
    fn on_attach_resets_attention_state() {
        let mut sess = new_sess();
        // Simulate a session that had accumulated "ready to fire" state.
        sess.bytes_since_attention = 10_000;
        sess.attention_pending = true;
        sess.saw_fg_activity = true;
        sess.consecutive_idle_ticks = 5;
        sess.last_fg_pgroup = Some(200);
        sess.last_cpu_sample = Some((Instant::now(), 123));

        sess.on_attach();

        assert!(sess.attention_grace_until.is_some());
        assert!(!sess.saw_fg_activity);
        assert!(!sess.attention_pending);
        assert_eq!(sess.bytes_since_attention, 0);
        assert_eq!(sess.consecutive_idle_ticks, 0);
        assert!(sess.last_fg_pgroup.is_none());
        assert!(sess.last_cpu_sample.is_none());
    }

    /// When the grace window expires, the bytes/CPU/pgroup baselines are
    /// wiped so the reattach redraw burst that landed during grace can't
    /// seed the first post-grace measurement.
    #[test]
    fn grace_expiry_discards_redraw_baseline() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        // Simulate the redraw burst + stale readings accumulated during grace.
        sess.bytes_since_attention = 10_000;
        sess.saw_fg_activity = true;
        sess.consecutive_idle_ticks = 4;
        sess.last_fg_pgroup = Some(200);
        sess.last_cpu_sample = Some((Instant::now(), 999));
        // A grace deadline already in the past → next tick treats it as expired.
        sess.attention_grace_until =
            Instant::now().checked_sub(Duration::from_millis(50));
        assert!(sess.attention_grace_until.is_some(), "test precondition");

        // The expiry tick wipes the baselines and does not fire.
        assert!(!sess.check_attention(Some(100)));
        assert!(sess.attention_grace_until.is_none());
        assert_eq!(sess.bytes_since_attention, 0);
        assert!(!sess.saw_fg_activity);
        assert_eq!(sess.consecutive_idle_ticks, 0);
        assert!(sess.last_cpu_sample.is_none());
    }

    /// A tiny output burst (under the byte threshold) never fires, even
    /// after grace — filters out a bare shell prompt redrawing.
    #[test]
    fn below_byte_threshold_never_fires() {
        let mut sess = new_sess();
        sess.shell_pid = Some(100);
        sess.attention_grace_until = None;
        sess.bytes_since_attention = MIN_BYTES_FOR_ATTENTION - 1;

        assert!(!sess.check_attention(Some(200)));
        assert!(!sess.check_attention(Some(100)));
    }
}
