//! TALK shell — a persistent bash PTY per chat thread for `$`-direct execution
//! and the agent's `run_command` (the unified shell).
//!
//! Reuses the `octopush-pty-server` daemon (the same PTY infra that backs RUN
//! mode) in a *capture* access pattern: the backend is the sole attached client,
//! hands the shell a command, and drains output until the shell's next prompt.
//!
//! A command isn't typed into the terminal (#1949): it goes in a private file,
//! and a short line has the shell read it, check it is the text that was sent,
//! and run it in place ([`RUNNER_LINES`], [`run_line`]).
//!
//! Completion is detected by a **prompt marker**: `PS1` is set to emit
//! `␞␞OCTO_DONE_<nonce>:<exit>:<cwd>␞␞` (the RS bytes come from a variable so the
//! marker bytes appear only in *output*, never in echoed *input*). bash prints
//! it whenever it returns to its prompt — after a command finishes, exits, or is
//! killed — so an interactive process can't consume it and SIGINT can't flush
//! it (the failure modes of the old queued-trailer approach).
//!
//! A command that doesn't finish within a short *promotion* window is handed off
//! as a **live process**: the receiver is moved out of the session and the
//! caller streams raw output (for an xterm panel, with interactive stdin) until
//! the process exits. One shell per thread keeps cwd/env across commands and
//! across an Octopush restart (reattach); each session has its own lock so a
//! long command in one thread never blocks another.

use crate::error::{AppError, AppResult};
use crate::pty_client::{CaptureLimits, CaptureRx, DaemonClient, TermEvent};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The bash every Talk command runs in: this shell, and `chat_engine`'s
/// `run_command` and sandboxed writes. Pinned, so the login PATH can't swap
/// in another bash (Homebrew's 5.x, a conda or nix wrapper) and the agent's
/// commands behave as the user's `$` commands do.
pub(crate) const TALK_BASH: &str = "/bin/bash";

/// Git's own hardening for every Talk command, in every mode (#1231): a
/// bare repository is used only when named (`safe.bareRepository=explicit`),
/// so one planted in a folder can't bring its config (hooks,
/// `core.fsmonitor`) into a `git status`. Set by the engine through
/// `GIT_CONFIG_COUNT`, after any entries the environment already holds.
pub(crate) fn git_hardening_env() -> Vec<(String, String)> {
    git_hardening_after(std::env::var("GIT_CONFIG_COUNT").ok().as_deref())
}

/// [`git_hardening_env`] after `count` entries already set. Pure.
pub(crate) fn git_hardening_after(count: Option<&str>) -> Vec<(String, String)> {
    git_config_after(count, &[("safe.bareRepository", "explicit")])
}

/// `pairs` as `GIT_CONFIG_*` variables after `count` entries already set:
/// the new count, then each key and value. Pure.
pub(crate) fn git_config_after(count: Option<&str>, pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    let n = count.and_then(|c| c.trim().parse::<usize>().ok()).unwrap_or(0);
    let mut env = vec![("GIT_CONFIG_COUNT".to_string(), (n + pairs.len()).to_string())];
    for (i, (key, value)) in pairs.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{}", n + i), key.to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{}", n + i), value.to_string()));
    }
    env
}

/// Cap on a `$` command's captured output (bytes), so it can't bloat the DB
/// row / chat render. The agent's capture keeps up to
/// `chat_history::COMMAND_CAPTURE_BYTES`, leaving room for its notes within
/// `COMMAND_KEEP_BYTES`; the chat engine cuts the row's and the
/// model's copy and keeps the rest for recall.
const MAX_OUTPUT_BYTES: usize = crate::chat_history::COMMAND_SHOWN_BYTES;

/// Upper bound on a complete prompt marker (incl. a long cwd). The live filter
/// won't hold back a marker-prefix tail longer than this — beyond it the leading
/// RS byte was stray, not a forming marker.
const MAX_MARKER_LEN: usize = 4160;

/// Outcome of running one command in a TALK shell.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellResult {
    pub output: String,
    pub exit_code: i32,
    pub ok: bool,
    pub cwd: String,
    /// The cwd relativized for display (computed by the chat engine; empty at the
    /// workspace root). Single source of the cwd badge; rendered verbatim.
    #[serde(default)]
    pub cwd_label: String,
    /// True when the command was promoted to a live process.
    #[serde(default)]
    pub live: bool,
}

/// What `run` decided about a command.
pub enum RunOutcome {
    Done(ShellResult),
    Live(LiveRun),
    /// A live process is already occupying this thread's shell.
    Busy,
}

/// Result of a capture-only run (the agent loop): completed, or busy.
pub enum CaptureOutcome {
    Done(ShellResult),
    Busy,
}

/// Hand-off for a promoted long-running command. The caller drives
/// [`LiveRun::stream`] to pump output until the process exits, then the session
/// is restored for the next command.
pub struct LiveRun {
    rx: CaptureRx,
    /// Raw output already seen during the promotion window, to paint first.
    pub initial: String,
    nonce: String,
    cwd: String,
    handle: Arc<Mutex<Session>>,
    client: Arc<DaemonClient>,
    thread_id: String,
    /// Where the cwd its prompt reports is kept (#1231).
    cwd_store: CwdStore,
}

/// Terminal state of a streamed live process.
#[derive(Debug, Clone)]
pub struct LiveExit {
    pub exit_code: i32,
    pub cwd: String,
    pub full_output: String,
}

/// A live bash PTY bound to one chat thread.
struct Session {
    id: String,
    /// The sole capture subscriber. `None` while a live process owns it.
    rx: Option<CaptureRx>,
    cwd: String,
    /// Per-session random token mixed into the prompt marker.
    nonce: String,
    /// Whether [`apply_strict_shell`] has run in it since it was attached,
    /// and no command has run in it since while its thread wasn't strict
    /// (#1231).
    strict: bool,
    /// Whether it was spawned behind its mission's process barrier and
    /// proved it holds it (`ship_barrier`, #1275).
    barrier: bool,
    /// A promoted command ended the shell itself (`exit`), so the next
    /// command gets a new one where this one was (#1949).
    ended: bool,
}

impl Session {
    /// Whether it can run a command for a thread strict for `why`: strict,
    /// and behind the barrier when its mission ships nothing.
    fn holds(&self, why: StrictFor) -> bool {
        self.strict && (why != StrictFor::ShipsNothing || self.barrier)
    }
}

pub struct TalkShell {
    client: Mutex<Option<Arc<DaemonClient>>>,
    sessions: Mutex<HashMap<String, Arc<Mutex<Session>>>>,
    /// Per thread, the variables its shell is spawned with besides PATH (the
    /// workspace's ports, #1219). A shell already running keeps its env.
    spawn_env: Mutex<HashMap<String, Vec<(String, String)>>>,
    /// The threads whose shell runs strict, and why
    /// ([`TalkShell::set_strict_for`]).
    strict: Mutex<HashMap<String, StrictFor>>,
    /// Where each thread's shell last said it sits, kept on disk (#1231).
    cwd_store: Mutex<CwdStore>,
    /// Where a command waits for its shell to read it (#1949).
    command_dir: Mutex<CommandDir>,
}

impl TalkShell {
    pub fn new() -> Self {
        Self {
            client: Mutex::new(None),
            sessions: Mutex::new(HashMap::new()),
            spawn_env: Mutex::new(HashMap::new()),
            strict: Mutex::new(HashMap::new()),
            cwd_store: Mutex::new(CwdStore::default()),
            command_dir: Mutex::new(CommandDir::default()),
        }
    }

    /// Hand commands to the shells through files in `dir` (#1949), which is
    /// made private and swept of what a crash left there. It must be a
    /// folder no sandboxed process can write (`~/.octopush/talk-run`).
    pub fn set_command_dir(&self, dir: std::path::PathBuf) {
        let dir = CommandDir(dir);
        dir.sweep(Duration::from_secs(60));
        *self.command_dir.lock() = dir;
    }

    /// Keep where each thread's shell last said it sits in `dir` (`None`:
    /// nowhere), so a shell reattached after a restart can be replaced
    /// there when the OS can't say ([`replacement_dir`], #1231).
    pub fn set_cwd_store(&self, dir: Option<std::path::PathBuf>) {
        *self.cwd_store.lock() = CwdStore(dir);
    }

    /// Run the thread's shell strict, or not, from its next command: in a
    /// mission that ships nothing its commands run in a shell without the
    /// profile's aliases and functions ([`apply_strict_shell`]), so a plain
    /// word such as `gp` can't stand for `git push`. Turning it off leaves
    /// a shell that already ran strict as it is; a command run while it is
    /// off means a fresh shell once it is on again (#1231).
    pub fn set_strict(&self, thread_id: &str, strict: bool) {
        self.set_strict_for(thread_id, strict.then_some(StrictFor::ShipsNothing));
    }

    /// [`Self::set_strict`], with why the shell runs strict: its mission
    /// ships nothing, or its conversation is in Ask first or Plan only
    /// (#1231), where a word the command check reads as a reader (`ls`,
    /// `git`) must run the reader. Why names the refusal and the terminal's
    /// "Shell restarted for ..." line. `None`: not strict.
    pub fn set_strict_for(&self, thread_id: &str, why: Option<StrictFor>) {
        let mut threads = self.strict.lock();
        match why {
            Some(why) => {
                threads.insert(thread_id.to_string(), why);
            }
            None => {
                threads.remove(thread_id);
            }
        }
    }

    /// Set the variables the thread's shell starts with the next time it is
    /// spawned (its first command, or after a recycle).
    pub fn set_spawn_env(&self, thread_id: &str, env: Vec<(String, String)>) {
        self.spawn_env.lock().insert(thread_id.to_string(), env);
    }

    pub fn set_client(&self, client: Option<Arc<DaemonClient>>) {
        *self.client.lock() = client;
    }

    /// Whether a daemon client is attached — i.e. the shared shell is usable.
    pub fn available(&self) -> bool {
        self.client.lock().is_some()
    }

    /// Where the thread's shell is now, as it last reported (`None` before
    /// its first command): where an agent command's relative paths land.
    pub fn cwd(&self, thread_id: &str) -> Option<String> {
        let handle = self.sessions.lock().get(thread_id).cloned()?;
        let cwd = handle.lock().cwd.clone();
        (!cwd.is_empty()).then_some(cwd)
    }

    /// Run a command in the thread's shell.
    ///
    /// `promote = true` ($-direct): if it hasn't finished within `timeout`,
    /// return [`RunOutcome::Live`] so the caller streams the rest.
    /// `promote = false` (agent capture): never promote — on `timeout`, interrupt
    /// (Ctrl-C) and return the partial output, keeping the shell (env preserved).
    pub fn run(
        &self,
        thread_id: &str,
        workspace_path: &str,
        command: &str,
        timeout: Duration,
        promote: bool,
    ) -> AppResult<RunOutcome> {
        let keep = if promote { MAX_OUTPUT_BYTES } else { crate::chat_history::COMMAND_CAPTURE_BYTES };
        self.run_kept(thread_id, workspace_path, command, timeout, promote, keep)
    }

    /// The agent's command in the thread's shell (#1160): captured as
    /// [`Self::run_capture`] captures it (up to
    /// `chat_history::COMMAND_CAPTURE_BYTES`), but a command still running at
    /// `timeout` is promoted to a live process ([`RunOutcome::Live`]), as a
    /// long `$` command is, instead of being interrupted.
    pub fn run_agent(&self, thread_id: &str, workspace_path: &str, command: &str, timeout: Duration) -> AppResult<RunOutcome> {
        self.run_kept(thread_id, workspace_path, command, timeout, true, crate::chat_history::COMMAND_CAPTURE_BYTES)
    }

    /// [`Self::run`], keeping up to `keep` bytes of a finished command's output.
    fn run_kept(
        &self,
        thread_id: &str,
        workspace_path: &str,
        command: &str,
        timeout: Duration,
        promote: bool,
        keep: usize,
    ) -> AppResult<RunOutcome> {
        let client = self
            .client
            .lock()
            .clone()
            .ok_or_else(|| AppError::Other("terminal daemon unavailable".into()))?;

        let existing = {
            let map = self.sessions.lock();
            map.get(thread_id).cloned()
        };
        let commands = self.command_dir.lock().clone();
        let extra = self.spawn_env.lock().get(thread_id).cloned().unwrap_or_default();
        let strict = self.strict.lock().get(thread_id).copied();
        // In a mission that ships nothing the shell starts behind the
        // process barrier (#1275), checked (and put back where it changed)
        // before every command; no command runs without it.
        let barrier = match strict {
            Some(StrictFor::ShipsNothing) => Some(
                crate::ship_barrier::Barrier::for_workspace(std::path::Path::new(workspace_path))
                    .map_err(|e| AppError::Other(format!("{STRICT_SHELL_REFUSED} couldn't be put behind the process barrier ({e}).")))?,
            ),
            _ => None,
        };
        let handle = match existing {
            Some(h) => h,
            None => {
                let recorded = self.cwd_store.lock().read(thread_id);
                let session = Self::ensure_session(&client, &commands, thread_id, workspace_path, &extra, strict, recorded, barrier.as_ref())?;
                let h = Arc::new(Mutex::new(session));
                let mut map = self.sessions.lock();
                Arc::clone(map.entry(thread_id.to_string()).or_insert(h))
            }
        };

        // A shell that ran before its mission came to ship nothing, or
        // before its conversation entered Ask first or Plan only (#1231), is
        // never cleaned in place: what ran in it can outlast any cleanup (a
        // function named `unset`, an `ls` defined in Edit freely). A fresh
        // `bash -l` takes its place, where it was, is made strict before
        // this command, and the terminal says so. So does one spawned
        // without the process barrier its mission now needs, and one behind
        // the barrier whose thread is no longer strict. So does one a promoted
        // command ended, with nothing to say: its result said it (#1949).
        let (replace, ended) = {
            let session = handle.lock();
            let changed = match strict {
                Some(why) => !session.holds(why),
                None => session.barrier,
            };
            (changed || session.ended, session.ended)
        };
        if replace {
            let (id, cwd) = {
                let mut session = handle.lock();
                if session.rx.take().is_none() {
                    return Ok(RunOutcome::Busy);
                }
                (session.id.clone(), session.cwd.clone())
            };
            let _ = client.remove(&id);
            let start = if std::path::Path::new(&cwd).is_dir() { cwd.as_str() } else { workspace_path };
            match Self::ensure_session(&client, &commands, thread_id, start, &extra, strict, None, barrier.as_ref()) {
                Ok(fresh) => {
                    if let (Some(why), Some(rx), false) = (strict, fresh.rx.as_ref(), ended) {
                        note_restart(&client, &fresh.id, rx, &fresh.nonce, why);
                    }
                    *handle.lock() = fresh;
                }
                Err(e) => {
                    self.sessions.lock().remove(thread_id);
                    return Err(e);
                }
            }
        }

        // The command, for the shell to read; removed when this returns, if
        // the shell hasn't already (#1949).
        let file = commands.write(command)?;

        // Take the receiver out under the lock, then drop the lock so the drain
        // never blocks another thread. A concurrent run for THIS thread finds
        // `rx == None` and returns Busy.
        let (rx, nonce, id, cwd) = {
            let mut session = handle.lock();
            let Some(rx) = session.rx.take() else {
                return Ok(RunOutcome::Busy);
            };
            // What a command leaves while its thread isn't strict (an alias,
            // a function, a trap) is unknown: the shell starts fresh once the
            // thread is strict again (#1231).
            if strict.is_none() {
                session.strict = false;
            }
            (rx, session.nonce.clone(), session.id.clone(), session.cwd.clone())
        };

        // Discard any stale bytes (the idle prompt left in the buffer) so the
        // next prompt marker we see is unambiguously THIS command's completion.
        drain_pending(&rx);
        if let Err(e) = client.write(&id, run_line(&file.name, &file.digest).as_bytes()) {
            handle.lock().rx = Some(rx);
            return Err(e);
        }

        match probe_command(&rx, timeout, &nonce, &just_started) {
            Probe::Done { output, exit_code, cwd: new_cwd } => {
                let final_cwd = if new_cwd.is_empty() { cwd } else { new_cwd };
                self.cwd_store.lock().record(thread_id, &final_cwd);
                let mut session = handle.lock();
                session.rx = Some(rx);
                session.cwd = final_cwd.clone();
                Ok(RunOutcome::Done(ShellResult {
                    output: cap_output(output, keep, exit_code != 0),
                    exit_code,
                    ok: exit_code == 0,
                    cwd: final_cwd,
                    cwd_label: String::new(),
                    live: false,
                }))
            }
            Probe::Dead { output, code } => {
                let _ = client.remove(&id);
                match Self::ensure_session(&client, &commands, thread_id, &cwd, &extra, strict, None, barrier.as_ref()) {
                    Ok(fresh) => *handle.lock() = fresh,
                    Err(e) => {
                        self.sessions.lock().remove(thread_id);
                        return Err(e);
                    }
                }
                // A command that ran `exit`, or failed under `set -e`, ended
                // the shell, as it does when typed: its result has that exit
                // code and says so (#1949).
                let exit_code = code.unwrap_or(-1);
                let ended = if code.is_some() { SHELL_ENDED } else { "" };
                Ok(RunOutcome::Done(ShellResult {
                    output: cap_output(join_nonempty(&[&output, ended]), keep, exit_code != 0),
                    exit_code,
                    ok: exit_code == 0,
                    cwd,
                    cwd_label: String::new(),
                    live: false,
                }))
            }
            Probe::NotYet { raw } if promote => Ok(RunOutcome::Live(LiveRun {
                rx,
                initial: raw,
                nonce,
                cwd,
                handle,
                client,
                thread_id: thread_id.to_string(),
                cwd_store: self.cwd_store.lock().clone(),
            })),
            // Capture-only timeout: interrupt, then read the prompt marker bash
            // prints once the killed command returns control — keeping the shell
            // (env preserved). Ctrl-C can't lose the marker now (it's a prompt,
            // not queued input). Recycle only if the marker never comes.
            Probe::NotYet { raw } => {
                let note = format!(
                    "(command was still running after {}s and was interrupted — the output \
                     above may be incomplete, and any process it backgrounded may still be \
                     running)",
                    timeout.as_secs()
                );
                let partial = strip_octo_markers(&clean_output(&raw), &nonce);
                let _ = client.write(&id, b"\x03");
                match probe(&rx, Duration::from_secs(3), &nonce) {
                    // The interrupt landed and the shell returned to its prompt —
                    // env/cwd preserved. Include any output the command emitted
                    // during the post-interrupt window (cleanup / SIGINT handler).
                    Probe::Done { output: tail, cwd: new_cwd, .. } => {
                        let final_cwd = if new_cwd.is_empty() { cwd } else { new_cwd };
                        self.cwd_store.lock().record(thread_id, &final_cwd);
                        let body = join_nonempty(&[&partial, &tail, &note]);
                        let mut session = handle.lock();
                        session.rx = Some(rx);
                        session.cwd = final_cwd.clone();
                        Ok(RunOutcome::Done(ShellResult {
                            output: cap_output(body, keep, true),
                            exit_code: -1,
                            ok: false,
                            cwd: final_cwd,
                            cwd_label: String::new(),
                            live: false,
                        }))
                    }
                    // The command ignored SIGINT and never returned to a prompt —
                    // recycle as a last resort (this DOES lose the shell's env/cwd).
                    _ => {
                        let body = join_nonempty(&[&partial, &note]);
                        let _ = client.remove(&id);
                        match Self::ensure_session(&client, &commands, thread_id, &cwd, &extra, strict, None, barrier.as_ref()) {
                            Ok(fresh) => *handle.lock() = fresh,
                            Err(e) => {
                                self.sessions.lock().remove(thread_id);
                                return Err(e);
                            }
                        }
                        Ok(RunOutcome::Done(ShellResult {
                            output: cap_output(body, keep, true),
                            exit_code: -1,
                            ok: false,
                            cwd,
                            cwd_label: String::new(),
                            live: false,
                        }))
                    }
                }
            }
        }
    }

    /// Capture-only run for the agent loop (never promotes to a live process).
    pub fn run_capture(
        &self,
        thread_id: &str,
        workspace_path: &str,
        command: &str,
        timeout: Duration,
    ) -> AppResult<CaptureOutcome> {
        match self.run(thread_id, workspace_path, command, timeout, false)? {
            RunOutcome::Done(r) => Ok(CaptureOutcome::Done(r)),
            RunOutcome::Busy | RunOutcome::Live(_) => Ok(CaptureOutcome::Busy),
        }
    }

    /// Send SIGINT (Ctrl-C) to a thread's live process.
    pub fn interrupt(&self, thread_id: &str) {
        if let Some(client) = self.client.lock().clone() {
            let _ = client.write(&format!("talk-{thread_id}"), b"\x03");
        }
    }

    /// Forward keystrokes to a thread's live process (interactive stdin).
    pub fn write_stdin(&self, thread_id: &str, data: &[u8]) {
        if let Some(client) = self.client.lock().clone() {
            let _ = client.write(&format!("talk-{thread_id}"), data);
        }
    }

    /// Resize a thread's PTY so a full-screen TUI lays out to the panel size.
    pub fn resize(&self, thread_id: &str, cols: u16, rows: u16) {
        if let Some(client) = self.client.lock().clone() {
            let _ = client.resize(&format!("talk-{thread_id}"), cols, rows);
        }
    }

    /// Drop a thread's shell (on thread delete / cleanup).
    pub fn close(&self, thread_id: &str) {
        let client = self.client.lock().clone();
        let handle = self.sessions.lock().remove(thread_id);
        self.spawn_env.lock().remove(thread_id);
        self.strict.lock().remove(thread_id);
        self.cwd_store.lock().forget(thread_id);
        if let (Some(client), Some(handle)) = (client, handle) {
            let _ = client.remove(&handle.lock().id);
        }
    }

    /// Reattach to a surviving daemon PTY (so the shell persists across an
    /// Octopush restart) or spawn fresh; then (re-)install the prompt marker with
    /// a fresh nonce and wait until the shell confirms ready. Returns the cwd.
    /// A `strict` shell is never reattached: the surviving one may have run
    /// before its mission came to ship nothing, or in Edit freely (#1231),
    /// so it is replaced by a fresh `bash -l` where it was, and the terminal
    /// says so. One that isn't strict and still sits behind the process
    /// barrier, from before no mission put it there (#2155), is marked so
    /// ([`still_behind`]), and [`Self::run_kept`] starts a fresh one where it
    /// was. Nothing is ever typed into a shell to be made strict first: an init would run its
    /// DEBUG trap, `PROMPT_COMMAND` and functions, with no card. Where it
    /// sat comes from the OS ([`replacement_dir`]; `recorded`, the directory
    /// its prompt last reported, when the OS can't say), and a job from
    /// before the restart that holds its terminal keeps it alive. A strict
    /// shell runs [`apply_strict_shell`] before anything else, and no
    /// command runs in it unless that proved it clean. With a `barrier` (a
    /// mission that ships nothing) it is spawned behind it, and the cleanup
    /// puts it back after the profile and proves it holds.
    #[allow(clippy::too_many_arguments)]
    fn ensure_session(
        client: &Arc<DaemonClient>,
        commands: &CommandDir,
        thread_id: &str,
        cwd: &str,
        extra: &[(String, String)],
        strict: Option<StrictFor>,
        recorded: Option<String>,
        barrier: Option<&crate::ship_barrier::Barrier>,
    ) -> AppResult<Session> {
        let id = format!("talk-{thread_id}");
        let live = client.list_terminals().unwrap_or_default().into_iter().find(|t| t.id == id && t.running);
        let mut reattaching = live.is_some();
        let mut cwd = cwd.to_string();
        let replaced = reattaching && strict.is_some();
        if replaced {
            let process = live.and_then(|t| t.pid).map(shell_process).unwrap_or_default();
            if process.busy {
                return Err(AppError::Other(SHELL_BUSY.into()));
            }
            cwd = replacement_dir(process.cwd, recorded, &cwd);
            client.remove(&id)?;
            reattaching = false;
        }

        // The PATH CLI stages spawn with, and no other login-shell variable.
        let path = crate::orchestrator::cli_runner::resolved_cli_path();
        // Without the login shell's own PATH (its probe failed or timed out),
        // `path` is only the app's PATH and the common dirs, which puts
        // `/usr/bin` ahead of Homebrew: leave `bash -l`'s PATH alone then.
        let has_login_path = crate::orchestrator::cli_runner::login_env_path().is_some();
        if !reattaching {
            Self::spawn_bash(client, &id, &cwd, &spawn_env(&path, extra), barrier)?;
        }
        let nonce = gen_nonce();
        // A capture: between two commands nobody reads it while a job the
        // shell left running may print, so it keeps only the newest output
        // (#1739), which `drain_pending` throws away before the next command.
        let rx = client.attach_capture(&id, 0, CaptureLimits::TALK_SHELL)?;

        match init_and_wait_ready(client, &id, &rx, &nonce) {
            Ok(ready_cwd) => {
                if has_login_path {
                    apply_login_path(client, &id, &rx, &nonce, &path, commands);
                }
                if let Some(reason) = strict {
                    if let Err(why) = apply_strict_shell(client, &id, &rx, &nonce, barrier) {
                        let _ = client.remove(&id);
                        return Err(AppError::Other(format!("{} {why}.", reason.refused())));
                    }
                    if replaced {
                        note_restart(client, &id, &rx, &nonce, reason);
                    }
                }
                // A reattached shell may predate the hardening, or a command
                // in it may have dropped it (#1231). After the strict cleanup,
                // so its words are the builtins.
                apply_git_hardening(client, &id, &rx, &nonce);
                let behind = match strict {
                    Some(_) => barrier.is_some(),
                    None => reattaching && still_behind(client, &id, &rx, &nonce),
                };
                // Last, for the same reason, and on every attach: no command
                // runs in a shell that can't be handed one.
                if let Err(e) = install_runner(client, &id, &rx, &nonce, commands) {
                    // One that was already here keeps what the person left in it.
                    if !reattaching {
                        let _ = client.remove(&id);
                    }
                    return Err(e);
                }
                Ok(Session {
                    id,
                    rx: Some(rx),
                    cwd: ready_cwd.unwrap_or_else(|| cwd.clone()),
                    nonce,
                    strict: strict.is_some(),
                    barrier: behind,
                    ended: false,
                })
            }
            // Reattached but never ready — the surviving shell is busy with a
            // process from before the restart. Do NOT kill it; surface an error.
            Err(_) if reattaching => Err(AppError::Other(SHELL_BUSY.into())),
            Err(e) => {
                let _ = client.remove(&id);
                Err(e)
            }
        }
    }

    /// Spawn the thread's `bash -l` with `env` and git's hardening; behind
    /// `barrier`, with its variables too ([`crate::ship_barrier::Barrier::env`])
    /// and each token it scrubs set empty, since the daemon only sets
    /// variables. The profile runs after this, so the strict cleanup puts the
    /// barrier back once it has ([`apply_strict_shell`]).
    fn spawn_bash(
        client: &Arc<DaemonClient>,
        id: &str,
        cwd: &str,
        env: &HashMap<String, String>,
        barrier: Option<&crate::ship_barrier::Barrier>,
    ) -> AppResult<()> {
        let mut env = env.clone();
        match barrier {
            Some(barrier) => {
                let path = env.get("PATH").cloned().unwrap_or_default();
                let count = std::env::var("GIT_CONFIG_COUNT").ok();
                env.extend(barrier.env(&path, count.as_deref()));
                for name in crate::ship_barrier::SCRUBBED {
                    env.insert(name.to_string(), String::new());
                }
            }
            None => env.extend(git_hardening_env()),
        }
        client.spawn(id, cwd, &env, Some(TALK_BASH), 40, 120)?;
        Ok(())
    }
}

/// What the result of a command that ended its shell says last.
const SHELL_ENDED: &str = "(this command ended the shell: the next one starts in a new one, without its variables and functions)";

/// Why a reattached shell runs nothing: it never came back to its prompt,
/// or a job from before the restart holds its terminal.
const SHELL_BUSY: &str = "This conversation's shell is busy with a process still running from before \
    the restart. Wait for it to finish, or delete the conversation to stop it.";

/// What the OS says about a reattached shell's process, read without typing
/// anything into it (#1231).
#[derive(Debug, Default, PartialEq)]
struct ShellProcess {
    /// Where it sits.
    cwd: Option<String>,
    /// A job holds its terminal: the terminal's foreground process group
    /// isn't the shell's.
    busy: bool,
}

/// [`ShellProcess`] for `pid`. Unknown parts stay empty: no directory, not
/// busy.
fn shell_process(pid: u32) -> ShellProcess {
    ShellProcess { cwd: process_cwd(pid), busy: process_busy(pid) }
}

/// The working directory of `pid`, from the kernel (`proc_pidinfo` with
/// `PROC_PIDVNODEPATHINFO`).
#[cfg(target_os = "macos")]
pub(crate) fn process_cwd(pid: u32) -> Option<String> {
    let pid = libc::c_int::try_from(pid).ok()?;
    // SAFETY: a plain C struct, valid zeroed; `proc_pidinfo` writes at most
    // `size` bytes into it, which is its size, and fails on a bad pid.
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_vnodepathinfo>()).ok()?;
    let wrote = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, (&mut info as *mut libc::proc_vnodepathinfo).cast(), size) };
    if wrote != size {
        return None;
    }
    let path: Vec<u8> = info.pvi_cdir.vip_path.iter().flatten().map(|&c| c as u8).take_while(|&b| b != 0).collect();
    String::from_utf8(path).ok().filter(|p| p.starts_with('/'))
}

/// Whether a job holds the terminal of `pid` (`proc_pidinfo` with
/// `PROC_PIDTBSDINFO`: the terminal's foreground group against the
/// process's own).
#[cfg(target_os = "macos")]
fn process_busy(pid: u32) -> bool {
    let Ok(pid) = libc::c_int::try_from(pid) else { return false };
    // SAFETY: as in `process_cwd`.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let Ok(size) = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()) else { return false };
    let wrote = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    wrote == size && info.e_tpgid != 0 && info.e_tpgid != info.pbi_pgid
}

/// The process group a job holds `pid`'s terminal with, when one does
/// (#1160): the group to signal to stop a command running in a shell,
/// without typing into the shell. `None` while the shell is at its prompt,
/// or when the OS can't say.
#[cfg(target_os = "macos")]
pub(crate) fn foreground_group(pid: u32) -> Option<i32> {
    let pid = libc::c_int::try_from(pid).ok()?;
    // SAFETY: as in `process_cwd`.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    let wrote = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    let held = wrote == size && info.e_tpgid != 0 && info.e_tpgid != info.pbi_pgid;
    held.then(|| i32::try_from(info.e_tpgid).ok()).flatten()
}

#[cfg(target_os = "linux")]
pub(crate) fn foreground_group(pid: u32) -> Option<i32> {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).ok().and_then(|stat| stat_job_group(&stat))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn foreground_group(_pid: u32) -> Option<i32> {
    None
}

/// When `pid` started, as an opaque stamp from the OS (#1160): with the
/// pid, it names one process, so a pid used again later never matches.
/// `None` when the process is gone or the OS can't say.
#[cfg(target_os = "macos")]
pub(crate) fn process_started(pid: u32) -> Option<u64> {
    let pid = libc::c_int::try_from(pid).ok()?;
    // SAFETY: as in `process_cwd`.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    let wrote = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    (wrote == size).then(|| info.pbi_start_tvsec.wrapping_mul(1_000_000).wrapping_add(info.pbi_start_tvusec))
}

#[cfg(target_os = "linux")]
pub(crate) fn process_started(pid: u32) -> Option<u64> {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).ok().and_then(|stat| stat_started(&stat))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn process_started(_pid: u32) -> Option<u64> {
    None
}

/// A `/proc/<pid>/stat` line's `starttime` (its 22nd field: clock ticks
/// after boot). Pure.
#[cfg(any(target_os = "linux", test))]
fn stat_started(stat: &str) -> Option<u64> {
    stat.rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()
}

/// The group a job holds the terminal with, from a `/proc/<pid>/stat`
/// line: its `tpgid`, when set and not the process's own `pgrp`. Pure.
#[cfg(any(target_os = "linux", test))]
fn stat_job_group(stat: &str) -> Option<i32> {
    let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    let pgrp: i64 = fields.get(2)?.parse().ok()?;
    let tpgid: i64 = fields.get(5)?.parse().ok()?;
    (tpgid > 0 && tpgid != pgrp).then(|| i32::try_from(tpgid).ok()).flatten()
}

#[cfg(target_os = "linux")]
pub(crate) fn process_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?.to_str().map(str::to_string)
}

#[cfg(target_os = "linux")]
fn process_busy(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).ok().and_then(|stat| stat_busy(&stat)).unwrap_or(false)
}

/// Whether a `/proc/<pid>/stat` line says a job holds the process's
/// terminal: its `tpgid` set and not its `pgrp`. Pure.
#[cfg(any(target_os = "linux", test))]
fn stat_busy(stat: &str) -> Option<bool> {
    // After the command name: state, ppid, pgrp, session, tty_nr, tpgid.
    let fields: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    let pgrp: i64 = fields.get(2)?.parse().ok()?;
    let tpgid: i64 = fields.get(5)?.parse().ok()?;
    Some(tpgid > 0 && tpgid != pgrp)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn process_cwd(_pid: u32) -> Option<String> {
    None
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process_busy(_pid: u32) -> bool {
    false
}

/// Where a replaced shell's fresh one starts (#1231): where the OS says the
/// old one sat, else where its prompt last said (kept on disk), else
/// `root`; each only while it is a directory. Never asks the old shell. A
/// directory outside the workspace stays, as a `cd` there would.
fn replacement_dir(os: Option<String>, recorded: Option<String>, root: &str) -> String {
    [os, recorded].into_iter().flatten().find(|c| std::path::Path::new(c).is_dir()).unwrap_or_else(|| root.to_string())
}

/// Where each thread's shell last said it sits, one file per thread in a
/// folder (`~/.octopush/talk-cwd/`), so a shell reattached after a restart
/// is replaced where it was even when the OS can't say (#1231). Best
/// effort: a write or read that fails keeps nothing.
#[derive(Clone, Debug, Default)]
struct CwdStore(Option<std::path::PathBuf>);

impl CwdStore {
    /// The thread's file: only for an id made of letters, digits, `-` and
    /// `_`, so it never names another path.
    fn file(&self, thread_id: &str) -> Option<std::path::PathBuf> {
        let dir = self.0.as_ref()?;
        let plain = !thread_id.is_empty() && thread_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        plain.then(|| dir.join(format!("{thread_id}.cwd")))
    }

    fn record(&self, thread_id: &str, cwd: &str) {
        let Some(file) = self.file(thread_id) else { return };
        if !cwd.starts_with('/') || std::fs::read_to_string(&file).is_ok_and(|was| was == cwd) {
            return;
        }
        let part = file.with_extension("cwd.part");
        let wrote = file.parent().is_some_and(|d| std::fs::create_dir_all(d).is_ok()) && std::fs::write(&part, cwd).is_ok();
        if !wrote || std::fs::rename(&part, &file).is_err() {
            tracing::debug!(thread_id, "could not keep the talk shell's directory");
        }
    }

    fn read(&self, thread_id: &str) -> Option<String> {
        std::fs::read_to_string(self.file(thread_id)?).ok().filter(|c| c.starts_with('/'))
    }

    fn forget(&self, thread_id: &str) {
        if let Some(file) = self.file(thread_id) {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// The folder a command waits in for its shell to read it (#1949).
///
/// Private to the user (0700, each file 0600) and in `~/.octopush`, which no
/// sandboxed process may write, so nothing confined can change what a shell
/// runs. The file isn't trusted either way: the shell runs the text it read
/// only when its digest is the one it was handed ([`run_line`]).
#[derive(Clone, Debug)]
struct CommandDir(std::path::PathBuf);

impl Default for CommandDir {
    /// A folder of this process's own; the app sets the one it keeps
    /// ([`TalkShell::set_command_dir`]).
    fn default() -> Self {
        Self(std::env::temp_dir().join(format!("octopush-talk-run-{}", std::process::id())))
    }
}

/// A command on disk, from when it is written until its shell has run it.
struct CommandFile {
    path: std::path::PathBuf,
    /// Its name in the folder: 32 hex digits.
    name: String,
    /// The SHA-256 of the command, in hex.
    digest: String,
}

impl Drop for CommandFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

impl CommandDir {
    /// Make the folder, or check it is a real one of the user's, and close it
    /// to everyone else.
    fn ensure(&self) -> std::io::Result<()> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.0)?;
        let meta = std::fs::symlink_metadata(&self.0)?;
        // SAFETY: `geteuid` has no preconditions and can't fail.
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
            return Err(std::io::Error::other("it is a link, a file or another user's folder"));
        }
        if meta.mode() & 0o777 != 0o700 {
            std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    /// Write `command` in a file of its own, never over or through one that
    /// is there.
    fn write(&self, command: &str) -> AppResult<CommandFile> {
        use sha2::{Digest, Sha256};
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt;
        let name = uuid::Uuid::new_v4().simple().to_string();
        let digest = Sha256::digest(command.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let file = CommandFile { path: self.0.join(&name), name, digest };
        let wrote = self.ensure().and_then(|()| {
            let mut out = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&file.path)?;
            out.write_all(command.as_bytes())
        });
        match wrote {
            Ok(()) => Ok(file),
            Err(e) => Err(AppError::Other(format!("the command couldn't be handed to the shell: {}: {e}", self.0.display()))),
        }
    }

    /// Remove the files older than `age` that a crash left behind.
    fn sweep(&self, age: Duration) {
        for entry in std::fs::read_dir(&self.0).into_iter().flatten().flatten() {
            let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|e| e >= age));
            if old {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// The functions that run a command handed to a Talk shell in a file (#1949),
/// typed a line at a time at a ready prompt on every attach
/// ([`install_runner`]). `$__octo_d` is the folder.
///
/// `__octo_take <name> <digest>` reads the file once, removes it, and checks
/// the text it read against the digest: that text, never the file again, is
/// what [`run_line`] then runs. Before that it asks `/bin/bash -n`, the shell's
/// own bash, whether the whole text parses, and a command that doesn't isn't
/// run. It reads it with `extglob` as the shell has it; a command that names
/// `extglob` and parses only with it on is run with it on, as it was read, and
/// the shell keeps it on afterwards. It doesn't know the shell's aliases: one
/// that breaks a line's syntax shows only when that line's turn comes. A
/// command with a here-document that never ends isn't run either, since bash
/// would take whatever is left as its text; a line that can't parse, added
/// after it, tells, because only an open here-document swallows it. Whatever
/// keeps a command from running prints a line that starts with "Not run:", and
/// the command fails.
///
/// It leaves in `$__octo_c` what to evaluate (`__octo_go`): the shell options
/// the line paused, the exit code of the command before, the text, and a last
/// line that keeps the text's exit code. The text runs at the top level, not
/// in a function, so `cd`, `export`, `declare`, functions and traps do what
/// they do when typed, and it goes in the shell's history as if it had been.
///
/// A text that doesn't reach that last line was cut: by a `break` or
/// `continue` outside any loop of its own, which leaves the loop of
/// [`run_line`], or by a line that stopped parsing half way, because of an
/// alias or of `extglob` switched by the command itself. `__octo_end` says so
/// and the command fails. bash 3.2 (macOS's) doesn't stop at such a line: it
/// prints the error and goes on with the next, as it did when commands were
/// typed.
///
/// `set -e` and `exit` end the shell, as they do when typed; the result says
/// that too ([`SHELL_ENDED`]).
///
/// A function named `builtin` that keeps `\builtin eval` from working is
/// dropped, in POSIX mode, where `unset` is found before a function (as
/// [`STRICT_SHELL_LINES`] does it). Every expansion that makes a word is
/// quoted: the person's `IFS` may hold any character.
///
/// `__octo_take` runs with stderr closed, which its steps don't use to say
/// anything: bash 3.2 prints a line of its own about a child it starts
/// ([`drop_setpgid_lines`], #2020), before any redirection of that child's.
const RUNNER_LINES: [&str; 5] = [
    r#"__octo_st() { return "$__octo_s"; }; __octo_no() { /bin/echo "Not run: $1, so none of it ran."; }; __octo_ok() { __octo_e=$(\builtin printf '%s\n' "$2" | BASH_ENV= /bin/bash "$1" extglob -n 2>&1) || return 1; case $__octo_e in *'syntax error'*|*'unexpected EOF'*) return 1;; esac; }; __octo_same() { case $(\builtin printf %s "$__octo_t" | "$2" "$3" "$4" 2>/dev/null) in *"$1"*) ;; *) return 1;; esac; }"#,
    r#"__octo_end() { __octo_s=$?; __octo_c=; __octo_x=; case $__octo_r in '') case $__octo_s in 0) __octo_s=1; /bin/echo "Cut short: a break or continue outside a loop ended this command, so the rest of it didn't run.";; *) /bin/echo "Cut short: a line of this command didn't parse, so the rest of it didn't run.";; esac;; *) __octo_s=$__octo_r;; esac; return "$__octo_s"; }"#,
    r#"__octo_check() { __octo_w="bash can't parse this command"; __octo_p=+O; __octo_g=; \builtin shopt -q extglob && __octo_p=-O; __octo_ok "$__octo_p" "$__octo_t" || { case $__octo_p$__octo_t in +O*extglob*) __octo_p=-O; __octo_g=$'\\builtin shopt -s extglob\n';; *) return 1;; esac; __octo_ok "$__octo_p" "$__octo_t" || return 1; }; case $__octo_t in *'<<'*) __octo_ok "$__octo_p" "$__octo_t"$'\n\n)' && { __octo_e=; __octo_w='a here-document in this command never ends'; return 1; };; esac; :; }"#,
    r#"__octo_real() { __octo_p=; \builtin eval __octo_p=1; case $__octo_p in 1) return;; esac; __octo_px=${POSIXLY_CORRECT+y}; POSIXLY_CORRECT=y; \unset -f builtin; \builtin test -n "$__octo_px" || \builtin unset POSIXLY_CORRECT; __octo_p=; \builtin eval __octo_p=1; case $__octo_p in 1) ;; *) return 1;; esac; }; __octo_go() { \builtin history -s -- "$__octo_t"; __octo_r=; __octo_c="$__octo_g{ ${__octo_c:-\\builtin :}; __octo_c=; __octo_st && \\builtin :; } 2>/dev/null; $__octo_t"$'\n\n{ __octo_r=$?; } 2>/dev/null'; }"#,
    r#"__octo_take() { __octo_o=; for __octo_p in e a x; do case $__octo_f in *$__octo_p*) __octo_o=$__octo_o$__octo_p;; esac; done; __octo_c=${__octo_o:+\\builtin set -$__octo_o}; __octo_t=; __octo_real || { __octo_no "this shell has a function named builtin that can't be removed"; return; }; IFS= \builtin read -r -d '' __octo_t 2>/dev/null < "$__octo_d$1"; /bin/rm -f "$__octo_d$1"; if ! __octo_same "$2" /usr/bin/openssl dgst -sha256 && ! __octo_same "$2" /usr/bin/shasum -a 256; then __octo_no "the command didn't reach the shell as it was sent, or this Mac couldn't start the programs that check it"; elif ! __octo_check; then case $__octo_e in '') ;; *) \builtin printf '%s\n' "$__octo_e";; esac; __octo_no "$__octo_w"; else __octo_go; fi; \builtin unset __octo_t __octo_e __octo_o __octo_p __octo_px __octo_w __octo_g; } 2>/dev/null"#,
];

/// The functions [`RUNNER_LINES`] defines, that [`run_line`] can't do without.
const RUNNER_FUNCTIONS: [&str; 9] = [
    "__octo_st", "__octo_no", "__octo_ok", "__octo_same", "__octo_end", "__octo_check", "__octo_real", "__octo_go", "__octo_take",
];

/// The longest line [`install_runner`] types: under the 1024 bytes a macOS
/// terminal holds for one.
const TYPED_LINE_MAX: usize = 1000;

/// The line that has a shell run the command in the file `name` whose text has
/// `digest` ([`RUNNER_LINES`]). It is all that is typed: short, always the
/// same length, and nothing of the command is in it.
///
/// It keeps the exit code of the command before (`$?`) and pauses `set -a`,
/// `-e` and `-x`, so the shell's own steps neither end it nor show in a trace.
/// Until `__octo_take` says otherwise there is nothing to evaluate and the
/// line fails, so a shell that lost those functions runs nothing and says so.
///
/// The command is evaluated inside a loop of one turn for Stop: macOS's bash
/// 3.2 goes on with the next command of a list when Ctrl-C ends one, unless it
/// is in a loop, and Stop must end all of it. Only Ctrl-C leaves the line
/// before `__octo_end`, so until then `$__octo_x`, the exit code the prompt
/// marker reports, is Ctrl-C's, 130 (after a loop, 3.2 says 1). Pure.
fn run_line(name: &str, digest: &str) -> String {
    format!(
        "{{ __octo_s=${{__octo_x:-$?}} __octo_x=130 __octo_f=$- __octo_c=: __octo_r=1; \\builtin set +aex; }} 2>/dev/null; __octo_take {name} {digest}; for __octo_l in 1; do \\builtin eval \"$__octo_c\"; done; {{ __octo_end && \\builtin :; }} 2>/dev/null\n"
    )
}

/// Give the shell [`RUNNER_LINES`], a line at a time at its prompt, and check
/// it has every function. Without them no command runs in it.
fn install_runner(client: &Arc<DaemonClient>, id: &str, rx: &CaptureRx, nonce: &str, commands: &CommandDir) -> AppResult<()> {
    let refused = || AppError::Other("this conversation's shell couldn't be made ready to be handed a command".into());
    // Drained once: each line then answers with one prompt, read before the
    // next is typed, so a first command isn't kept waiting for a quiet shell
    // line after line.
    drain_pending(rx);
    let type_line = |line: &str| -> AppResult<String> {
        client.write(id, format!("{line}\n").as_bytes())?;
        match probe(rx, Duration::from_secs(5), nonce) {
            Probe::Done { output, .. } => Ok(output),
            _ => Err(refused()),
        }
    };
    let folder = format!("__octo_d='{}/'", commands.0.display().to_string().replace('\'', "'\\''"));
    if folder.len() > TYPED_LINE_MAX {
        return Err(refused());
    }
    type_line(&folder)?;
    for line in RUNNER_LINES {
        type_line(line)?;
    }
    let held = type_line(&format!("\\builtin declare -F {}", RUNNER_FUNCTIONS.join(" ")))?;
    if !RUNNER_FUNCTIONS.iter().all(|f| held.lines().any(|l| l.trim() == *f)) {
        tracing::warn!(id, held, "talk shell lost a line that lets it be handed commands");
        return Err(refused());
    }
    Ok(())
}

/// A Talk shell's spawn env: `path` as PATH, plus the thread's `extra`
/// variables (which never replace PATH).
fn spawn_env(path: &str, extra: &[(String, String)]) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = extra.iter().filter(|(k, _)| k != "PATH").cloned().collect();
    env.insert("PATH".to_string(), path.to_string());
    env
}

/// The line that gives a Talk shell the PATH in the file at `path`, once (see
/// [`apply_login_path`]): skipped when `__octo_lp` is already set, and a file
/// that can't be read changes nothing. Pure.
fn login_path_line(path: &std::path::Path) -> String {
    format!(
        "[ -n \"${{__octo_lp-}}\" ] || {{ IFS= \\builtin read -r __octo_lp < '{}'; case $__octo_lp in '') ;; *) export PATH=\"$__octo_lp\"; __octo_lp=1;; esac; }}\n",
        path.display().to_string().replace('\'', "'\\''")
    )
}

/// Set the shell's PATH to `path` after its profile ran. The spawn env alone
/// can't: `bash -l` sources `/etc/profile`, whose `path_helper` moves the
/// system dirs ahead of the PATH the shell was spawned with, so `/usr/bin`
/// would shadow Homebrew, nvm or pyenv. Done once the prompt is up, and
/// through a file, as the commands are (#1949): a PATH has no limit, and the
/// terminal's line has. Guarded by a shell variable: a shell that already ran
/// it keeps any PATH change made in it across a restart, and one spawned by
/// an older build gets it on its first reattach. Best effort: a shell that
/// doesn't answer keeps the spawn PATH.
fn apply_login_path(client: &Arc<DaemonClient>, id: &str, rx: &CaptureRx, nonce: &str, path: &str, commands: &CommandDir) {
    let file = match commands.write(&format!("{path}\n")) {
        Ok(file) => file,
        Err(e) => return tracing::warn!(id, error = %e, "talk shell keeps its spawn PATH"),
    };
    drain_pending(rx);
    if client.write(id, login_path_line(&file.path).as_bytes()).is_err() {
        return;
    }
    if !matches!(probe(rx, Duration::from_secs(5), nonce), Probe::Done { .. }) {
        tracing::warn!(id, "talk shell did not confirm the login PATH");
    }
}

/// The line that gives a Talk shell git's hardening ([`git_hardening_env`])
/// unless it holds it already: after the `GIT_CONFIG_*` entries it has, so
/// writing it again changes nothing.
const GIT_HARDENING_LINE: &str = "__octo_gh() { local i=0 n=\"${GIT_CONFIG_COUNT:-0}\" k v; \
    case \"$n\" in ''|*[!0-9]*) n=0;; esac; \
    while [ \"$i\" -lt \"$n\" ]; do k=GIT_CONFIG_KEY_$i; v=GIT_CONFIG_VALUE_$i; \
    [ \"${!k}\" = safe.bareRepository ] && [ \"${!v}\" = explicit ] && return; i=$((i+1)); done; \
    export GIT_CONFIG_KEY_$n=safe.bareRepository GIT_CONFIG_VALUE_$n=explicit GIT_CONFIG_COUNT=$((n+1)); }; \
    __octo_gh; unset -f __octo_gh\n";

/// Give the shell git's hardening once its prompt is up, as the login PATH
/// is given (see [`apply_login_path`]): a shell an older build spawned, or
/// one whose environment lost it, gets it back on reattach. Best effort, as
/// that is.
fn apply_git_hardening(client: &Arc<DaemonClient>, id: &str, rx: &CaptureRx, nonce: &str) {
    drain_pending(rx);
    if client.write(id, GIT_HARDENING_LINE.as_bytes()).is_err() {
        return;
    }
    if !matches!(probe(rx, Duration::from_secs(5), nonce), Probe::Done { .. }) {
        tracing::warn!(id, "talk shell did not confirm git's hardening");
    }
}

/// What [`still_behind`] reads in a shell's answer. The line prints it from two
/// words, so it is whole only in the answer, never in the line's echo.
const BEHIND_TAG: &str = "OCTO_STILL_BEHIND";

/// The line that has a Talk shell print [`BEHIND_TAG`] when its askpass is the
/// process barrier's refuser, which only a shell put behind it has.
fn behind_line(barriers: &std::path::Path) -> String {
    let (head, tail) = BEHIND_TAG.split_at(5);
    let root = crate::mcp::approval::shell_quote(&barriers.to_string_lossy());
    format!("case ${{GIT_ASKPASS-}} in {root}/*) \\builtin printf '%s%s\\n' {head} {tail};; esac\n")
}

/// Whether the shell just reattached still sits behind the process barrier
/// (#2155): one an older build put there, kept by the PTY daemon since. One
/// that doesn't answer is kept as it is.
fn still_behind(client: &Arc<DaemonClient>, id: &str, rx: &CaptureRx, nonce: &str) -> bool {
    drain_pending(rx);
    if client.write(id, behind_line(&crate::ship_barrier::root()).as_bytes()).is_err() {
        return false;
    }
    matches!(probe(rx, Duration::from_secs(5), nonce), Probe::Done { output, .. } if output.contains(BEHIND_TAG))
}

/// Why a thread's shell runs strict ([`TalkShell::set_strict_for`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StrictFor {
    /// Its mission ships nothing (#1241).
    ShipsNothing,
    /// Its conversation is in this mode, Ask first or Plan only (#1231).
    Mode(crate::permissions::Mode),
}

impl StrictFor {
    /// Why a thread in `mode` runs strict, if it does: a mission that ships
    /// nothing, else Ask first and Plan only. Pure.
    pub fn of(ships_nothing: bool, mode: crate::permissions::Mode) -> Option<Self> {
        use crate::permissions::Mode;
        match (ships_nothing, mode) {
            (true, _) => Some(Self::ShipsNothing),
            (false, Mode::Ask | Mode::Plan) => Some(Self::Mode(mode)),
            (false, Mode::Edit) => None,
        }
    }

    /// How a command refused for a shell [`apply_strict_shell`] didn't prove
    /// clean starts; the reason follows.
    fn refused(self) -> String {
        match self {
            Self::ShipsNothing => STRICT_SHELL_REFUSED.to_string(),
            Self::Mode(mode) => format!("{STRICT_MODE_REFUSED}{}, and its shell", mode.label()),
        }
    }

    /// What started a fresh shell, for the terminal's line.
    fn label(self) -> &'static str {
        match self {
            Self::ShipsNothing => "a mission that ships nothing",
            Self::Mode(mode) => mode.label(),
        }
    }
}

/// How a command refused in Ask first or Plan only, for a shell
/// [`apply_strict_shell`] didn't prove clean, starts (#1231).
const STRICT_MODE_REFUSED: &str = "Not run: this conversation is in ";

/// Whether `message` is a strict shell's refusal ([`StrictFor::refused`]):
/// no command runs, in this shell or another.
pub(crate) fn strict_refusal(message: &str) -> bool {
    message.starts_with(STRICT_SHELL_REFUSED) || message.starts_with(STRICT_MODE_REFUSED)
}

/// The line a fresh strict shell prints, so the terminal's transcript says
/// why the shell's state is gone: "Shell restarted for Ask first". Pure.
fn restart_note_line(why: StrictFor) -> String {
    format!("\\builtin printf '%s\\n' 'Shell restarted for {}'\n", why.label())
}

/// Print [`restart_note_line`] in a shell just made strict, and wait for its
/// prompt. Best effort, as the login PATH is ([`apply_login_path`]).
fn note_restart(client: &Arc<DaemonClient>, id: &str, rx: &CaptureRx, nonce: &str, why: StrictFor) {
    drain_pending(rx);
    if client.write(id, restart_note_line(why).as_bytes()).is_err() {
        return;
    }
    if !matches!(probe(rx, Duration::from_secs(5), nonce), Probe::Done { .. }) {
        tracing::warn!(id, "talk shell did not confirm its restart line");
    }
}

/// How a command refused by a strict shell's caller starts; the reason
/// [`apply_strict_shell`] gave follows.
pub(crate) const STRICT_SHELL_REFUSED: &str = "Not run: this mission ships nothing, and this conversation's shell";

/// What [`apply_strict_shell`] writes before its report, a line at a time.
/// bash expands a line's aliases as it reads it, so only lines read after
/// `unalias -a` ran use reserved words an alias could replace (`while`,
/// `case`); every command word is quoted (`\builtin`), which no alias
/// matches. A profile's `builtin` or `unset` function goes first, in POSIX
/// mode, where a special builtin is found before a function:
/// `POSIXLY_CORRECT` turns it on, an assignment no function or alias can
/// take, and comes off again unless the profile had it. Then every
/// function but the `__octo_*` ones that draw the prompt marker, every
/// trap with an action, `PROMPT_COMMAND`, `PS0`, `command_not_found_handle`
/// and `CDPATH`, and the command hash. `PROMPT_COMMAND`, `PS0` and `CDPATH`
/// stay unset and `PS1` stays the marker, as readonly variables, so nothing
/// run later can set them; a virtual environment's activation leaves the
/// prompt alone (`VIRTUAL_ENV_DISABLE_PROMPT`). `interactive_comments` is
/// on, so a `#` starts a comment as the command check reads it.
const STRICT_SHELL_LINES: [&str; 2] = [
    r#"__octo_px=${POSIXLY_CORRECT+y}; POSIXLY_CORRECT=y; \unset -f builtin unset; \builtin test -n "$__octo_px" || \builtin unset POSIXLY_CORRECT; \builtin unset __octo_px; \builtin unalias -a; \builtin shopt -u expand_aliases; \builtin shopt -s interactive_comments; \builtin trap - DEBUG RETURN ERR EXIT; \builtin unset PROMPT_COMMAND PS0 command_not_found_handle CDPATH; \builtin hash -r"#,
    r#"while \builtin read -r _ _ __octo_f; do case $__octo_f in ''|__octo_*) ;; *) \builtin unset -f "$__octo_f";; esac; done <<< "$(\builtin declare -F)"; while \builtin read -r __octo_f; do case $__octo_f in ''|"trap -- - "*|"trap -- '' "*) ;; *) \builtin trap - "${__octo_f##* }";; esac; done <<< "$(\builtin trap -p)"; \builtin unset __octo_f; \builtin readonly PROMPT_COMMAND PS0 PS1 CDPATH; \builtin export VIRTUAL_ENV_DISABLE_PROMPT=1"#,
];

/// The line that reports what a strict shell still holds, tagged with
/// `nonce`: its aliases, its functions but the `__octo_*` ones, its traps
/// with an action, and whether `PROMPT_COMMAND` holds anything to run
/// (`1`; any element of an array counts, the readonly, unset one the
/// cleanup leaves doesn't). The RS bytes come from a variable, so the tag
/// is whole only in the shell's output.
fn strict_report_line(nonce: &str) -> String {
    format!(
        r#"__octo_count() {{ __octo_k=0; while \builtin read -r __octo_f; do case $__octo_f in ''|*' __octo_'*|"trap -- - "*|"trap -- '' "*) ;; *) __octo_k=$((__octo_k+1));; esac; done <<< "$1"; \builtin printf %s "$__octo_k"; }}; __octo_pc=0; case ${{PROMPT_COMMAND[*]-}} in '') ;; *) __octo_pc=1;; esac; \builtin printf '%s%sOCTO_STRICT_{nonce}:%s:%s:%s:%s%s%s\n' "$__OCTORS" "$__OCTORS" "$(__octo_count "$(\builtin alias)")" "$(__octo_count "$(\builtin declare -F)")" "$(__octo_count "$(\builtin trap -p)")" "$__octo_pc" "$__OCTORS" "$__OCTORS"; \builtin unset -f __octo_count; \builtin unset __octo_k __octo_f __octo_pc"#
    )
}

/// What a strict shell reported it still holds ([`strict_report_line`]).
#[derive(Debug, PartialEq)]
struct StrictReport {
    aliases: u32,
    functions: u32,
    traps: u32,
    prompt_command: bool,
}

impl StrictReport {
    /// The report tagged with `nonce` in `output`, if there is one. Pure.
    fn read(output: &str, nonce: &str) -> Option<Self> {
        let re = regex::Regex::new(&format!(r"\x1e\x1eOCTO_STRICT_{}:(\d+):(\d+):(\d+):([01])\x1e\x1e", regex::escape(nonce))).ok()?;
        let caps = re.captures(output)?;
        Some(Self {
            aliases: caps[1].parse().ok()?,
            functions: caps[2].parse().ok()?,
            traps: caps[3].parse().ok()?,
            prompt_command: &caps[4] == "1",
        })
    }

    /// What is left, as the end of a refusal (`None` when nothing is).
    /// Pure.
    fn left(&self) -> Option<String> {
        let count = |n: u32, one: &str, many: &str| match n {
            0 => None,
            1 => Some(format!("1 {one}")),
            n => Some(format!("{n} {many}")),
        };
        let parts: Vec<String> = [
            count(self.aliases, "alias", "aliases"),
            count(self.functions, "function", "functions"),
            count(self.traps, "trap", "traps"),
            self.prompt_command.then(|| "PROMPT_COMMAND".to_string()),
        ]
        .into_iter()
        .flatten()
        .collect();
        let held = match parts.as_slice() {
            [] => return None,
            [one] => one.clone(),
            [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
        };
        Some(format!(
            "still holds {held} after the cleanup that makes it strict; a function or variable marked readonly can't be removed"
        ))
    }
}

/// Make the shell strict: no alias (`unalias -a`, and `shopt -u
/// expand_aliases` so none expands later), no function (`unset -f` for
/// each one `declare -F` lists, the prompt marker's `__octo_*` aside), no
/// trap, no `PROMPT_COMMAND`, `PS0` or `command_not_found_handle`, and an
/// empty command hash ([`STRICT_SHELL_LINES`]), so each word of a command
/// runs the builtin or the program on the PATH it names, which is what the
/// command check reads. PATH and the rest of the profile's environment
/// stay. Then the shell reports what it still holds, on one line tagged
/// with `nonce` ([`strict_report_line`]). Run on a fresh shell, once its
/// prompt is up, as the login PATH is ([`apply_login_path`]). `Ok` only
/// when the report came back with everything at zero; otherwise why, for
/// the caller's refusal. No command may run in the shell until it is `Ok`.
///
/// With a `barrier` (a mission that ships nothing, #1275), the clean shell
/// is then put behind it, after everything the profile did
/// ([`crate::ship_barrier::Barrier::shell_lines`]: the shims first on PATH,
/// the tokens unset, the askpass refuser, the push rewrite), and reports
/// again, tagged with the same nonce, whether it holds it
/// ([`crate::ship_barrier::Barrier::report_line`]). `Ok` only when it does.
fn apply_strict_shell(
    client: &Arc<DaemonClient>,
    id: &str,
    rx: &CaptureRx,
    nonce: &str,
    barrier: Option<&crate::ship_barrier::Barrier>,
) -> Result<(), String> {
    let no_answer = || "didn't answer the cleanup that makes it strict".to_string();
    let run_line = |line: &str| -> Result<String, String> {
        drain_pending(rx);
        client.write(id, format!("{line}\n").as_bytes()).map_err(|_| no_answer())?;
        match probe(rx, Duration::from_secs(5), nonce) {
            Probe::Done { output, .. } => Ok(output),
            _ => Err(no_answer()),
        }
    };
    for line in STRICT_SHELL_LINES {
        run_line(line)?;
    }
    let output = run_line(&strict_report_line(nonce))?;
    let report = StrictReport::read(&output, nonce).ok_or_else(|| "didn't report what it holds after the cleanup that makes it strict".to_string())?;
    if let Some(why) = report.left() {
        tracing::warn!(id, ?report, "talk shell isn't strict after its cleanup");
        return Err(why);
    }
    let Some(barrier) = barrier else { return Ok(()) };
    for line in barrier.shell_lines() {
        run_line(&line)?;
    }
    let output = run_line(&barrier.report_line(nonce))?;
    let held = crate::ship_barrier::BarrierReport::read(&output, nonce)
        .ok_or_else(|| "didn't report whether it holds the process barrier".to_string())?;
    if held.blinds > 0 {
        tracing::warn!(id, blinds = held.blinds, "a credential blind isn't held in a talk shell: its profile marks the switch readonly");
    }
    match held.missing() {
        None => Ok(()),
        Some(why) => {
            tracing::warn!(id, ?held, "talk shell doesn't hold the process barrier");
            Err(why)
        }
    }
}

impl LiveRun {
    /// Where the command started: the shell's directory as it last reported it.
    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    /// Pump live output to `on_chunk` (raw, with ANSI — xterm draws it) until the
    /// process exits (the prompt marker prints), then restore the session and
    /// return the exit info. Blocking — run on a worker thread.
    pub fn stream<F: FnMut(&str)>(self, on_chunk: F) -> LiveExit {
        self.stream_ending(on_chunk, |_| {})
    }

    /// [`Self::stream`], calling `ending` with the exit code once the process
    /// ended and before the shell takes another command (#1160): until then,
    /// whatever holds the shell's terminal is this command.
    pub fn stream_ending<F: FnMut(&str), G: FnOnce(i32)>(self, mut on_chunk: F, ending: G) -> LiveExit {
        let mut filter = StreamFilter::new(&self.nonce);
        let mut full = String::new();
        let mut push = |emit: &str, full: &mut String, on_chunk: &mut F| {
            if !emit.is_empty() {
                full.push_str(emit);
                on_chunk(emit);
            }
        };

        let mut exit = LiveExit {
            exit_code: -1,
            cwd: self.cwd.clone(),
            full_output: String::new(),
        };

        let (init_emit, init_done) = filter.feed(&self.initial);
        push(&init_emit, &mut full, &mut on_chunk);
        if let Some((code, cwd)) = init_done {
            exit.exit_code = code;
            exit.cwd = cwd;
            ending(exit.exit_code);
            return self.finish(exit, full, false);
        }

        let mut ended = false;
        loop {
            let event = self.rx.recv_timeout(Duration::from_millis(500));
            if event.is_ok() && self.rx.skipped() > 0 {
                // What the filter held came before the gap (a marker it was
                // forming can't complete across it).
                let held = filter.flush();
                push(&held, &mut full, &mut on_chunk);
                push(&skipped_note(self.rx.skipped()), &mut full, &mut on_chunk);
            }
            match event {
                Ok(TermEvent::Data { bytes, .. }) => {
                    let chunk = String::from_utf8_lossy(&bytes);
                    let (emit, done) = filter.feed(&chunk);
                    push(&emit, &mut full, &mut on_chunk);
                    if let Some((code, cwd)) = done {
                        exit.exit_code = code;
                        exit.cwd = cwd;
                        break;
                    }
                }
                Ok(TermEvent::Exit { code }) => {
                    let tail = filter.flush();
                    push(&tail, &mut full, &mut on_chunk);
                    push(&format!("\r\n{SHELL_ENDED}\r\n"), &mut full, &mut on_chunk);
                    exit.exit_code = code.unwrap_or(-1);
                    ended = true;
                    break;
                }
                Ok(TermEvent::Error { .. }) | Err(RecvTimeoutError::Disconnected) => {
                    let tail = filter.flush();
                    push(&tail, &mut full, &mut on_chunk);
                    break;
                }
                Ok(TermEvent::Attention) | Ok(TermEvent::Foreground { .. }) | Ok(TermEvent::ReplayDone { .. }) | Ok(TermEvent::Reattaching { .. }) | Err(RecvTimeoutError::Timeout) => {}
            }
        }

        ending(exit.exit_code);
        self.finish(exit, full, ended)
    }

    fn finish(self, mut exit: LiveExit, full: String, ended: bool) -> LiveExit {
        exit.full_output = cap_output(clean_output(&full), MAX_OUTPUT_BYTES, exit.exit_code != 0);
        let mut session = self.handle.lock();
        session.rx = Some(self.rx);
        session.ended = ended;
        if !exit.cwd.is_empty() {
            session.cwd = exit.cwd.clone();
            self.cwd_store.record(&self.thread_id, &exit.cwd);
        } else {
            exit.cwd = session.cwd.clone();
        }
        drop(session);
        let _ = (&self.client, &self.thread_id); // retained for future kill paths
        exit
    }
}

impl Default for TalkShell {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Capture (pure where possible, unit-tested) ───────────────────────

enum Probe {
    Done { output: String, exit_code: i32, cwd: String },
    /// Promotion window elapsed; `raw` is the output seen so far.
    NotYet { raw: String },
    /// The shell ended (the command's `exit`, a failure under `set -e`), or
    /// the daemon lost it (no `code`).
    Dead { output: String, code: Option<i32> },
}

/// Discard the idle prompt (and any in-flight bytes) so the next prompt marker
/// is unambiguously the NEXT command's completion. Drains until the channel is
/// quiet for a short window rather than snapshotting it with try_recv — the idle
/// prompt arrives asynchronously and a bare try_recv loop races it, which would
/// make `probe` match the stale idle marker as this command's completion.
fn drain_pending(rx: &CaptureRx) {
    // First clear whatever is already buffered.
    while rx.try_recv().is_ok() {}
    // Then wait briefly for a late idle prompt; stop once the channel goes quiet.
    // A hard deadline bounds the total wait so steady background output (a
    // watcher/dev-server the shell launched earlier) can't starve this loop and
    // block the command write indefinitely.
    let deadline = Instant::now() + Duration::from_millis(150);
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(_) => continue, // late idle bytes — keep draining (bounded by deadline)
            Err(_) => break,   // channel quiet → done
        }
    }
}

/// Drain until the prompt marker (command done) or `timeout`, accumulating raw
/// output (kept verbatim so a promoted stream can render ANSI). Output the
/// capture dropped while this fell behind is marked where it was
/// ([`skipped_note`]), so a truncated log never reads as complete (#1747).
fn probe(rx: &CaptureRx, timeout: Duration, nonce: &str) -> Probe {
    probe_command(rx, timeout, nonce, &|_| false)
}

/// [`probe`] from the start of a command's output, without what bash itself
/// says there of a child it has `just_started` ([`drop_setpgid_lines`]).
fn probe_command(rx: &CaptureRx, timeout: Duration, nonce: &str, just_started: &dyn Fn(u32) -> bool) -> Probe {
    let deadline = Instant::now() + timeout;
    let mut scan = MarkerScan::new(nonce);
    let mut buf = String::new();
    let mut at_start = true;
    loop {
        if Instant::now() >= deadline {
            return Probe::NotYet { raw: buf };
        }
        let event = rx.recv_timeout(Duration::from_millis(100));
        if event.is_ok() && rx.skipped() > 0 {
            buf.push_str(&skipped_note(rx.skipped()));
        }
        match event {
            Ok(TermEvent::Data { bytes, .. }) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                at_start = at_start && drop_setpgid_lines(&mut buf, just_started);
                if let Some((start, exit_code, cwd)) = scan.find(&buf) {
                    let output = clean_output(&buf[..start]);
                    return Probe::Done { output, exit_code, cwd };
                }
            }
            Ok(event @ (TermEvent::Exit { .. } | TermEvent::Error { .. })) => {
                // Strip markers too: the shell may have died mid-prompt, leaving a
                // partial OCTO_DONE marker that clean_output alone wouldn't remove.
                let code = if let TermEvent::Exit { code } = event { code } else { None };
                return Probe::Dead { output: strip_octo_markers(&clean_output(&buf), nonce), code };
            }
            Ok(TermEvent::Attention) | Ok(TermEvent::Foreground { .. }) | Ok(TermEvent::ReplayDone { .. }) | Ok(TermEvent::Reattaching { .. }) => {}
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                return Probe::Dead { output: strip_octo_markers(&clean_output(&buf), nonce), code: None };
            }
        }
    }
}

/// Take off the start of a command's output the lines bash prints about its
/// own children there (#2020), and say whether one could still come:
///
/// `bash: child setpgid (45709 to 45709): Operation not permitted`
///
/// With job control on, bash and the child it starts for a command both put
/// that child in a process group of its own, so that whoever comes second
/// finds it done. On macOS the second one is sometimes refused, and bash 3.2
/// says so in the command's place, though the group is right. Job control
/// stays on: Stop signals that group, and background jobs need it.
///
/// Only that whole line goes: bash's own name, one number twice (a child that
/// joins another's group has two), a child it has `just_started`, and nothing
/// before it but what the terminal prints for the line typed. A command that
/// prints the same words, from a log or an `echo`, keeps them, unless the
/// process they name started moments ago.
fn drop_setpgid_lines(buf: &mut String, just_started: &dyn Fn(u32) -> bool) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"^(?:\x1b\[\?2004l)?\r*\n?(?:(bash: child setpgid \((\d+) to (\d+)\): Operation not permitted\r?\n)|(.*\n)|)").unwrap()
    });
    loop {
        let caps = re.captures(buf).expect("matches the start of any text");
        let (Some(line), child) = (caps.get(1), caps.get(2)) else {
            // A line that isn't whole yet may still be one of these.
            return caps.get(4).is_none() && buf.len() < 100;
        };
        let child = child.map(|c| c.as_str()).filter(|c| *c == &caps[3]).and_then(|c| c.parse().ok());
        if !child.is_some_and(just_started) {
            return false;
        }
        let line = line.range();
        buf.replace_range(line, "");
    }
}

/// Whether the OS gave `pid` out a moment ago, as it did to a child a shell
/// has just started, and not to a number read from a log. It gives them out in
/// order, so the next process there is tells. When it can't tell (they
/// started over since, say), it isn't.
fn just_started(pid: u32) -> bool {
    /// How many processes a busy machine starts before the line is read, at
    /// most: one in a hundred of the numbers macOS uses.
    const RECENT: u32 = 1000;
    let quiet = std::process::Stdio::null;
    let Ok(mut next) = std::process::Command::new("/usr/bin/true").stdin(quiet()).stdout(quiet()).stderr(quiet()).spawn() else {
        return false;
    };
    let since = next.id().checked_sub(pid);
    let _ = next.wait();
    since.is_some_and(|n| (1..=RECENT).contains(&n))
}

/// Finds the prompt marker in a buffer that only grows, searching each time
/// only what could hold a marker it hasn't seen whole yet (#1747): the last
/// [`MAX_MARKER_LEN`] bytes searched before and what came since. A search of
/// the whole buffer on every chunk made a large output quadratic, and the
/// probe fell so far behind that the capture dropped the output's middle.
struct MarkerScan {
    re: regex::Regex,
    /// Where a marker not found yet can start, at the earliest.
    from: usize,
}

impl MarkerScan {
    fn new(nonce: &str) -> Self {
        Self { re: done_re(nonce), from: 0 }
    }

    /// The marker's start in `buf`, its exit code and cwd, once it's whole.
    /// `buf` must be the buffer of the last call, grown.
    fn find(&mut self, buf: &str) -> Option<(usize, i32, String)> {
        let mut start = self.from.min(buf.len());
        while !buf.is_char_boundary(start) {
            start -= 1;
        }
        self.from = buf.len().saturating_sub(MAX_MARKER_LEN);
        let caps = self.re.captures(&buf[start..])?;
        let at = start + caps.get(0).unwrap().start();
        Some((at, caps[1].parse().unwrap_or(-1), caps[2].to_string()))
    }
}

/// The line put where the capture dropped `bytes` of output: they came faster
/// than they were read, past `CaptureLimits::TALK_SHELL`.
fn skipped_note(bytes: usize) -> String {
    format!("\r\n… {} of output skipped …\r\n", crate::readiness::format_bytes(bytes as u64))
}

/// Progressive prompt-marker filter for the live-stream path: emits output as it
/// arrives (holding back a tail that could be a partial marker) and reports exit
/// code + cwd when the prompt marker is seen.
struct StreamFilter {
    done_re: regex::Regex,
    carry: String,
}

impl StreamFilter {
    fn new(nonce: &str) -> Self {
        Self { done_re: done_re(nonce), carry: String::new() }
    }

    fn feed(&mut self, chunk: &str) -> (String, Option<(i32, String)>) {
        self.carry.push_str(chunk);
        if let Some(caps) = self.done_re.captures(&self.carry) {
            let whole = caps.get(0).unwrap();
            let emit = clean_inline(&self.carry[..whole.start()]);
            let code = caps[1].parse().unwrap_or(-1);
            let cwd = caps[2].to_string();
            self.carry.clear();
            return (emit, Some((code, cwd)));
        }
        // Hold back the tail ONLY if it's genuinely a forming prompt marker:
        // either a partial prefix of `␞␞OCTO_DONE_`, or that full prefix plus a
        // bounded amount still being completed. A stray RS that isn't forming a
        // marker (e.g. a tool emitting raw 0x1e) is emitted (stripped) so the
        // live panel never freezes waiting for a marker that won't come.
        const PREFIX: &str = "\u{1e}\u{1e}OCTO_DONE_";
        match self.carry.find('\u{1e}') {
            Some(i) => {
                let tail = &self.carry[i..];
                let forming = PREFIX.starts_with(tail)
                    || (tail.starts_with(PREFIX) && tail.len() <= MAX_MARKER_LEN);
                if forming {
                    let emit = self.carry[..i].to_string();
                    self.carry = self.carry[i..].to_string();
                    (emit, None)
                } else {
                    (clean_inline(&std::mem::take(&mut self.carry)), None)
                }
            }
            None => (std::mem::take(&mut self.carry), None),
        }
    }

    fn flush(&mut self) -> String {
        clean_inline(&std::mem::take(&mut self.carry))
    }
}

fn gen_nonce() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("{:08x}{:08x}", t.wrapping_mul(2_654_435_761) ^ n, n)
}

/// The init line that makes the shell run a line exactly as written: no
/// history expansion of `!`, a `cd` that goes where the path check reads it
/// (no `CDPATH`, #1229), and a TAB inserted rather than taken as a completion
/// request (see `init_and_wait_ready`).
const SHELL_INPUT_AS_WRITTEN: &str = "set +H; unset CDPATH; bind 'set disable-completion on' 2>/dev/null\n";

/// The prompt marker: `␞␞OCTO_DONE_<nonce>:<exit>:<cwd>␞␞`.
fn done_re(nonce: &str) -> regex::Regex {
    regex::Regex::new(&format!(
        r"\x1e\x1eOCTO_DONE_{}:(-?\d+):([^\x1e]*)\x1e\x1e",
        regex::escape(nonce)
    ))
    .expect("valid prompt-marker regex")
}

/// What [`init_and_wait_ready`] types, all at once: the only lines that wait
/// in the terminal while the profile runs, so together they must fit its
/// buffer. Pure.
fn init_lines(nonce: &str) -> String {
    let mut init = String::new();
    init.push('\n');
    init.push_str("stty -echo 2>/dev/null; PS2=''\n");
    init.push_str(SHELL_INPUT_AS_WRITTEN);
    init.push_str("__OCTORS=$(printf '\\036')\n");
    init.push_str(&format!(
        "__octo_ps() {{ printf '%s%sOCTO_DONE_{nonce}:%d:%s%s%s' \"$__OCTORS\" \"$__OCTORS\" \"${{__octo_x:-$?}}\" \"$PWD\" \"$__OCTORS\" \"$__OCTORS\"; }}\n"
    ));
    init.push_str("__octo_setps() { PS1='$(__octo_ps)'; }\n");
    init.push_str("PROMPT_COMMAND='set +H; unset CDPATH; __octo_setps'\n");
    init.push_str("__octo_setps\n");
    init
}

/// Install the prompt marker with `nonce` and wait until the shell prints it
/// (ready). On reattach this drains replayed scrollback past it. Returns cwd.
fn init_and_wait_ready(
    client: &Arc<DaemonClient>,
    id: &str,
    rx: &CaptureRx,
    nonce: &str,
) -> AppResult<Option<String>> {
    // Leading newline flushes any partial line a reattached shell left behind.
    //
    // Completion marker design:
    // - `$__OCTORS` is a runtime-built RS byte, so the raw marker bytes never
    //   appear in (echoable) shell source.
    // - PS1 is `$(__octo_ps)` — a command substitution evaluated at prompt time.
    //   So `echo "$PS1"` / `set` / `declare` reproduce only the literal
    //   `$(__octo_ps)`, NOT the marker (a command printing the env can't forge a
    //   false completion).
    // - The exit code is `$?` as the marker is drawn (bash keeps it across
    //   PROMPT_COMMAND; `$__octo_x` when Ctrl-C ended the command,
    //   see `run_line`), so the marker itself needs no PROMPT_COMMAND: a
    //   strict shell has none (`apply_strict_shell`), and PS1 is readonly
    //   there instead.
    // - The prompt comes once per command, when all of it has run: the shell
    //   is typed one line, whatever the command's length (`run_line`, #1949).
    // - PROMPT_COMMAND re-asserts PS1 each prompt, so a command that overwrites
    //   PS1 (venv/conda activate, a sourced script) can't break detection. It
    //   re-asserts `set +H` too (below), so a command or sourced script that
    //   turns history expansion back on doesn't keep it on.
    //
    // Talk's own lines are typed into this interactive shell's readline, so
    // two of its interactive features are off: history expansion (`!`), which
    // rewrites a line or refuses it, and TAB completion. Neither is needed,
    // since nobody types at this prompt. A command never passes through
    // readline: the shell reads it from a file (`RUNNER_LINES`, #1949). On
    // every attach, so a shell from an older build gets them too.
    let init = init_lines(nonce);
    client.write(id, init.as_bytes())?;

    let re = done_re(nonce);
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut buf = String::new();
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(TermEvent::Data { bytes, .. }) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                if let Some(caps) = re.captures(&buf) {
                    return Ok(Some(caps[2].to_string()));
                }
            }
            Ok(TermEvent::Exit { .. }) | Ok(TermEvent::Error { .. }) => {
                return Err(AppError::Other("talk shell exited during init".into()));
            }
            Ok(TermEvent::Attention) | Ok(TermEvent::Foreground { .. }) | Ok(TermEvent::ReplayDone { .. }) | Ok(TermEvent::Reattaching { .. }) => {}
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                return Err(AppError::Other("talk shell channel closed during init".into()));
            }
        }
    }
    Err(AppError::Other("talk shell did not become ready".into()))
}

fn ansi_re() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()#][0-9A-Za-z]|\x1b[=>]|[\x00\x07]",
        )
        .unwrap()
    })
}

/// Strip ANSI escapes, normalize PTY CRLFs, and trim — for the captured result.
pub(crate) fn clean_output(s: &str) -> String {
    let no_ansi = ansi_re().replace_all(s, "");
    no_ansi.replace("\r\n", "\n").replace('\r', "").trim().to_string()
}

/// Light cleanup for live chunks: keep ANSI (xterm renders it) but drop the bare
/// RS bytes our marker uses, so a stray RS never reaches xterm.
fn clean_inline(s: &str) -> String {
    s.replace('\u{1e}', "")
}

/// Join the non-empty parts with newlines (for assembling partial + tail + note).
fn join_nonempty(parts: &[&str]) -> String {
    parts
        .iter()
        .filter(|p| !p.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join("\n")
}

/// Remove leftover prompt-marker noise (RS bytes / a partial marker for THIS
/// session's nonce) — used on best-effort partial output where a marker may be
/// unterminated. Nonce-scoped so a literal `OCTO_DONE_` in real output is kept.
fn strip_octo_markers(s: &str, nonce: &str) -> String {
    let re = regex::Regex::new(&format!(
        r"\x1e+|OCTO_DONE_{}(?::-?\d*:?[^\n\x1e]*)?",
        regex::escape(nonce)
    ))
    .expect("valid marker-strip regex");
    re.replace_all(s, "").trim().to_string()
}

/// Cap output at `max` bytes, keeping its head and tail on char boundaries
/// (the tail weighted when the command `failed`) and marking the gap.
fn cap_output(s: String, max: usize, failed: bool) -> String {
    if s.len() <= max {
        return s;
    }
    crate::chat_history::command_excerpt(&s, max, failed, "")
}

#[cfg(test)]
mod tests {
    use super::*;

    const RS: char = '\u{1e}';
    const N: &str = "abc123";

    /// A `cd` goes where the path check reads it (#1229): no `CDPATH`.
    #[test]
    fn the_shell_runs_without_cdpath() {
        assert!(SHELL_INPUT_AS_WRITTEN.starts_with("set +H; unset CDPATH;"), "{SHELL_INPUT_AS_WRITTEN}");
        // Split, so this test's own text isn't what it finds.
        let line = ["init.push_str(\"PROMPT_COMMAND='", "set +H; unset CDPATH; __octo_setps'"].concat();
        assert!(include_str!("talk_shell.rs").contains(&line), "every prompt clears it again");
    }

    #[test]
    fn the_login_path_line_runs_once_and_quotes_the_file() {
        let line = login_path_line(std::path::Path::new("/a b/it's/f"));
        assert!(line.starts_with("[ -n \"${__octo_lp-}\" ] || {") && line.ends_with("__octo_lp=1;; esac; }\n"), "{line}");
        assert!(line.contains("< '/a b/it'\\''s/f';"), "{line}");
    }

    #[test]
    fn spawn_env_adds_the_extra_variables_but_keeps_path() {
        let extra = vec![
            ("OCTOPUSH_PORT".to_string(), "40010".to_string()),
            ("PATH".to_string(), "/evil".to_string()),
        ];
        let env = spawn_env("/usr/bin", &extra);
        assert_eq!(env["PATH"], "/usr/bin");
        assert_eq!(env["OCTOPUSH_PORT"], "40010");
        assert_eq!(spawn_env("/usr/bin", &[]).len(), 1);
    }

    /// One command's captured stream: output then the prompt marker.
    fn stream_buf(output: &str, code: i32, cwd: &str) -> String {
        format!("{output}{RS}{RS}OCTO_DONE_{N}:{code}:{cwd}{RS}{RS}\n")
    }

    fn first_done(buf: &str) -> (String, i32, String) {
        let mut f = StreamFilter::new(N);
        let (emit, done) = f.feed(buf);
        let (code, cwd) = done.expect("marker present");
        (emit, code, cwd)
    }

    #[test]
    fn filter_parses_output_exit_and_cwd() {
        let (out, code, cwd) = first_done(&stream_buf("hello world\r\n", 0, "/repo/src"));
        assert!(out.contains("hello world"));
        assert_eq!((code, cwd.as_str()), (0, "/repo/src"));
    }

    #[test]
    fn filter_handles_nonzero_exit_and_keeps_ansi() {
        let (out, code, _cwd) = first_done(&stream_buf("\x1b[31mboom\x1b[0m\r\n", 1, "/tmp"));
        assert!(out.contains("\x1b[31mboom"), "ANSI kept for xterm: {out:?}");
        assert_eq!(code, 1);
    }

    #[test]
    fn filter_cwd_with_colon_survives() {
        let (_o, code, cwd) = first_done(&stream_buf("ok", 130, "/weird:path"));
        assert_eq!((code, cwd.as_str()), (130, "/weird:path"));
    }

    #[test]
    fn filter_emits_progressively_then_reports_exit() {
        let mut f = StreamFilter::new(N);
        let (e1, d1) = f.feed(&"x".repeat(200));
        assert!(d1.is_none());
        assert_eq!(e1.len(), 200, "non-marker output emitted immediately");
        let (e2, d2) = f.feed(&format!("tail{RS}{RS}OCTO_DONE_{N}:0:/srv{RS}{RS}\n"));
        assert_eq!(d2.expect("done").0, 0);
        assert!(e2.contains("tail") && !e2.contains("OCTO_DONE"));
    }

    #[test]
    fn filter_handles_marker_split_across_chunks() {
        let mut f = StreamFilter::new(N);
        let marker = format!("{RS}{RS}OCTO_DONE_{N}:7:/p{RS}{RS}\n");
        let (a, b) = marker.split_at(marker.len() / 2);
        let (_e1, d1) = f.feed(&format!("output\n{a}"));
        assert!(d1.is_none(), "half a marker must not terminate");
        let (e2, d2) = f.feed(b);
        assert_eq!(d2.expect("reassembled").0, 7);
        assert!(!e2.contains("OCTO_DONE"));
    }

    /// #1747: the probe's marker search covers only what's new (and a marker's
    /// length before it), and still finds a marker split anywhere, a long cwd's
    /// included, after multibyte output.
    #[test]
    fn marker_scan_searches_only_the_new_end() {
        let cwd = format!("/{}", "d".repeat(4000));
        let whole = format!("{}{}", "é".repeat(50_000), stream_buf("done\r\n", 3, &cwd));
        let marker_at = whole.find(RS).unwrap();
        let mut scan = MarkerScan::new(N);
        let mut buf = String::new();
        let mut found = None;
        let mut pieces = whole.chars().peekable();
        while pieces.peek().is_some() {
            buf.extend(pieces.by_ref().take(997));
            if let Some(hit) = scan.find(&buf) {
                found = Some(hit);
                break;
            }
            assert_eq!(scan.from, buf.len().saturating_sub(MAX_MARKER_LEN), "the next search starts near the end");
        }
        assert_eq!(found, Some((marker_at, 3, cwd)));
    }

    /// #1747: output the capture dropped while the probe was behind is marked
    /// where it was, with its size; a probe that kept up adds nothing.
    #[test]
    fn probe_says_where_the_capture_dropped_output() {
        let line = |seq: u64| TermEvent::Data { seq, bytes: format!("{seq}{}\r\n", "-".repeat(1021)).into_bytes() };
        let marker = |seq| TermEvent::Data { seq, bytes: format!("{RS}{RS}OCTO_DONE_{N}:0:/w{RS}{RS}").into_bytes() };

        let (push, rx) = crate::pty_client::test_capture(CaptureLimits { bytes: 3 * 1024, events: 100 });
        for seq in 0..10 {
            push(line(seq));
        }
        push(marker(10));
        match probe(&rx, Duration::from_secs(5), N) {
            Probe::Done { output, exit_code, cwd } => {
                assert!(output.starts_with("… 8.0 KB of output skipped …\n8-"), "{output:?}");
                assert!(output.contains("\n9-") && !output.contains("7-"), "{output:?}");
                assert_eq!((exit_code, cwd.as_str()), (0, "/w"));
            }
            _ => panic!("expected the command done"),
        }

        let (push, rx) = crate::pty_client::test_capture(CaptureLimits::TALK_SHELL);
        for seq in 0..10 {
            push(line(seq));
        }
        push(marker(10));
        match probe(&rx, Duration::from_secs(5), N) {
            Probe::Done { output, .. } => {
                assert!(!output.contains("skipped") && output.starts_with("0-"), "{output:?}");
            }
            _ => panic!("expected the command done"),
        }
    }

    const OWN: &str = "bash: child setpgid (45709 to 45709): Operation not permitted\r\n";

    /// #2020: bash's own line about a child it has just started isn't the
    /// command's output; the same words from the command are.
    #[test]
    fn only_bashs_own_setpgid_line_leaves_the_start_of_the_output() {
        let left = |text: &str| {
            let mut buf = text.to_string();
            let more = drop_setpgid_lines(&mut buf, &|pid| [45709, 45712].contains(&pid));
            (buf, more)
        };
        let typed = "\u{1b}[?2004l\r\r\n";
        let other = OWN.replace("45709", "45712");
        for (text, output, more) in [
            // Its own, alone, first, or once for each of two children.
            (OWN.to_string(), "", true),
            (format!("{typed}{OWN}written\r\n"), &*format!("{typed}written\r\n"), false),
            (format!("\r\n{OWN}{other}written\r\n"), "\r\nwritten\r\n", false),
            // Not whole yet.
            (OWN[..30].to_string(), &OWN[..30], true),
            (format!("{OWN}{}", &other[..40]), &other[..40], true),
        ] {
            assert_eq!(left(&text), (output.to_string(), more), "{text:?}");
        }
        for kept in [
            // The command's output came first, an empty line too.
            format!("written\r\n{OWN}"),
            format!("{typed}\r\n{OWN}"),
            // Not a child it has just started: an old log.
            OWN.replace("45709", "3108"),
            OWN.replace("45709", "99999999999"),
            // Another child, another error, another shell, more on the line.
            OWN.replace("to 45709", "to 45712"),
            OWN.replace("Operation not permitted", "No such process"),
            OWN.replace("bash:", "sh:"),
            format!("log: {OWN}"),
            OWN.replace("permitted", "permitted (twice)"),
        ] {
            assert_eq!(left(&kept), (kept.clone(), false), "{kept:?}");
        }
    }

    /// The same as the shell's reader meets it: in pieces, and only for a
    /// command's output.
    #[test]
    fn a_commands_output_is_read_without_bashs_own_line() {
        let read = |pieces: &[&str], just_started: &dyn Fn(u32) -> bool| {
            let (push, rx) = crate::pty_client::test_capture(CaptureLimits::TALK_SHELL);
            let marker = format!("{RS}{RS}OCTO_DONE_{N}:0:/w{RS}{RS}");
            for (seq, piece) in pieces.iter().chain([&&*marker]).enumerate() {
                push(TermEvent::Data { seq: seq as u64, bytes: piece.as_bytes().to_vec() });
            }
            match probe_command(&rx, Duration::from_secs(5), N, just_started) {
                Probe::Done { output, .. } => output,
                _ => panic!("expected the command done"),
            }
        };
        let pieces = ["\r\n", &OWN[..6], &OWN[6..45], &OWN[45..], "one\r\n", OWN, "two\r\n"];
        assert_eq!(read(&pieces, &|_| true), format!("one\n{}\ntwo", OWN.trim_end()), "only before the output");
        assert_eq!(read(&pieces, &|_| false), format!("{0}\none\n{0}\ntwo", OWN.trim_end()), "the command's own words");
    }

    /// #2020: the shell starts programs of its own before each command, and
    /// what is said on stderr about them isn't the command's. The redirection
    /// is the whole function's: a program's own comes after bash has made its
    /// process, which is when bash 3.2 prints its line.
    #[test]
    fn the_shells_own_steps_say_nothing_on_stderr() {
        let dir = tempfile::TempDir::new().unwrap();
        let commands = CommandDir(dir.path().to_path_buf());
        let rm = dir.path().join("rm");
        std::fs::write(&rm, format!("#!/bin/sh\necho '{}' >&2\nexec /bin/rm \"$@\"\n", OWN.trim_end())).unwrap();
        std::fs::set_permissions(&rm, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        let steps = RUNNER_LINES.join("\n").replace("/bin/rm", rm.to_str().unwrap());
        assert!(RUNNER_LINES[4].starts_with("__octo_take() {") && RUNNER_LINES[4].ends_with("; } 2>/dev/null"));
        let file = commands.write("echo sent; echo said >&2").unwrap();
        let script = format!("__octo_d='{}/'\n{steps}\n{}", dir.path().display(), run_line(&file.name, &file.digest));
        let out = std::process::Command::new(TALK_BASH).args(["--norc", "-c", &script]).output().unwrap();
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        assert_eq!((text(&out.stdout), text(&out.stderr)), ("sent\n".into(), "said\n".into()));
        assert!(!file.path.exists(), "the stand-in removed it");
    }

    #[test]
    fn probe_done_parses_via_done_re() {
        // parse the same way probe() does, on a synthetic completed buffer.
        let buf = stream_buf("result line\r\n", 0, "/x");
        let caps = done_re(N).captures(&buf).unwrap();
        let out = clean_output(&buf[..caps.get(0).unwrap().start()]);
        assert_eq!(out, "result line");
        assert_eq!(&caps[1], "0");
        assert_eq!(&caps[2], "/x");
    }

    #[test]
    fn filter_does_not_freeze_on_stray_record_separator() {
        let mut f = StreamFilter::new(N);
        // A raw RS that isn't forming our marker must be emitted (stripped), not
        // held until the process exits.
        let (emit, done) = f.feed("data\u{1e}more output here");
        assert!(done.is_none());
        assert!(emit.contains("data") && emit.contains("more output here"), "{emit:?}");
        assert!(!emit.contains('\u{1e}'), "RS stripped from emit");
    }

    #[test]
    fn filter_holds_a_genuine_forming_marker() {
        let mut f = StreamFilter::new(N);
        // A trailing partial marker prefix is held until it completes.
        let (e1, d1) = f.feed(&format!("out{RS}{RS}OCTO_DONE_"));
        assert!(d1.is_none() && e1 == "out", "forming marker held: {e1:?}");
        let (_e2, d2) = f.feed(&format!("{N}:0:/x{RS}{RS}"));
        assert_eq!(d2.expect("completes").0, 0);
    }

    #[test]
    fn strip_octo_markers_removes_partial_marker() {
        let s = format!("partial output{RS}{RS}OCTO_DONE_{N}:0:");
        let cleaned = strip_octo_markers(&s, N);
        assert_eq!(cleaned, "partial output");
    }

    #[test]
    fn cap_output_truncates_on_char_boundary() {
        let capped = cap_output("é".repeat(40_000), MAX_OUTPUT_BYTES, false);
        assert!(capped.len() <= MAX_OUTPUT_BYTES + 64);
        assert!(capped.contains("chars omitted"));
    }

    #[test]
    fn cap_output_keeps_the_tail_of_a_failed_command() {
        let out = format!("HEAD\n{}\nassertion failed: left == right", "x".repeat(200_000));
        let capped = cap_output(out.clone(), MAX_OUTPUT_BYTES, true);
        assert!(capped.starts_with("HEAD") && capped.ends_with("assertion failed: left == right"), "both ends survive");
        let tail = &capped[capped.find("omitted]").unwrap()..];
        assert!(tail.len() > MAX_OUTPUT_BYTES / 2, "a failure keeps more of the end");
        assert_eq!(cap_output(out.clone(), crate::chat_history::COMMAND_CAPTURE_BYTES, true), out, "the agent's capture keeps it whole");
    }

    /// A replaced shell's fresh one starts where the OS says the old one
    /// sat, else where its prompt last said, else the workspace root, each
    /// only while it is a directory; nothing asks the old shell (#1231).
    #[test]
    fn a_replaced_shell_starts_where_the_os_says_it_sat() {
        let (os, kept) = (tempfile::TempDir::new().unwrap(), tempfile::TempDir::new().unwrap());
        let (os, kept) = (os.path().to_str().unwrap().to_string(), kept.path().to_str().unwrap().to_string());
        assert_eq!(replacement_dir(Some(os.clone()), Some(kept.clone()), "/ws"), os);
        assert_eq!(replacement_dir(None, Some(kept.clone()), "/ws"), kept);
        assert_eq!(replacement_dir(Some("/no/such/octo-dir".into()), Some(kept.clone()), "/ws"), kept);
        assert_eq!(replacement_dir(Some("/no/such/octo-dir".into()), None, "/ws"), "/ws");
        assert_eq!(replacement_dir(None, None, "/ws"), "/ws");
        // A job holds the terminal when its group, not the shell's, is in front.
        assert_eq!(stat_busy("123 (bash) S 1 123 123 34816 123 4194560 0"), Some(false));
        assert_eq!(stat_busy("123 (ba sh)) S 1 123 123 34816 456 4194560 0"), Some(true));
        assert_eq!(stat_busy("123 (bash) S 1 123 123 0 -1 4194560 0"), Some(false));
        assert_eq!(stat_busy("garbage"), None);
        // The group to signal to stop it (#1160).
        assert_eq!(stat_job_group("123 (ba sh)) S 1 123 123 34816 456 4194560 0"), Some(456));
        assert_eq!(stat_job_group("123 (bash) S 1 123 123 34816 123 4194560 0"), None);
        assert_eq!(stat_job_group("123 (bash) S 1 123 123 0 -1 4194560 0"), None);
        assert_eq!(stat_job_group("garbage"), None);
        // When it started, which a pid used again never matches.
        let stat = "123 (ba sh)) S 1 123 123 34816 456 4194560 0 0 0 0 10 2 0 0 20 0 1 0 987654 1000 10";
        assert_eq!(stat_started(stat), Some(987_654));
        assert_eq!(stat_started("123 (bash) S 1"), None);
        assert_eq!(stat_started("garbage"), None);
        // Where the shell last said it sits, kept per thread.
        let dir = tempfile::TempDir::new().unwrap();
        let store = CwdStore(Some(dir.path().join("talk-cwd")));
        assert_eq!(store.read("t-1"), None);
        store.record("t-1", &os);
        assert_eq!(store.read("t-1"), Some(os.clone()));
        store.record("t-1", "relative/dir");
        assert_eq!(store.read("t-1"), Some(os.clone()), "only an absolute directory");
        store.record("t-1", &kept);
        assert_eq!(store.read("t-1"), Some(kept.clone()));
        for odd in ["", "../t", "a/b", "t 1"] {
            assert_eq!(store.file(odd), None, "{odd:?}");
        }
        store.forget("t-1");
        assert_eq!(store.read("t-1"), None);
        CwdStore::default().record("t-1", &os);
        assert_eq!(CwdStore::default().read("t-1"), None, "no folder, nothing kept");
    }

    /// Why a shell runs strict names its refusal and the terminal's line
    /// (#1231): a mission that ships nothing first, then Ask first and Plan
    /// only; Edit freely isn't strict.
    #[test]
    fn a_strict_shell_says_why_it_is_strict() {
        use crate::permissions::Mode;
        assert_eq!(StrictFor::of(true, Mode::Edit), Some(StrictFor::ShipsNothing));
        assert_eq!(StrictFor::of(true, Mode::Ask), Some(StrictFor::ShipsNothing));
        assert_eq!(StrictFor::of(false, Mode::Ask), Some(StrictFor::Mode(Mode::Ask)));
        assert_eq!(StrictFor::of(false, Mode::Plan), Some(StrictFor::Mode(Mode::Plan)));
        assert_eq!(StrictFor::of(false, Mode::Edit), None);
        assert_eq!(StrictFor::ShipsNothing.refused(), STRICT_SHELL_REFUSED);
        let ask = StrictFor::Mode(Mode::Ask).refused();
        assert_eq!(ask, "Not run: this conversation is in Ask first, and its shell");
        assert!(strict_refusal(&format!("{ask} didn't answer.")) && strict_refusal(&format!("{STRICT_SHELL_REFUSED} x.")));
        assert!(!strict_refusal(SHELL_BUSY) && !strict_refusal("terminal daemon unavailable"));
        assert_eq!(restart_note_line(StrictFor::Mode(Mode::Ask)), "\\builtin printf '%s\\n' 'Shell restarted for Ask first'\n");
        assert!(restart_note_line(StrictFor::ShipsNothing).contains("'Shell restarted for a mission that ships nothing'"));
    }

    /// The strict shell's report: read only with its nonce and RS bytes,
    /// and a refusal that names what is left (#1241).
    #[test]
    fn the_strict_report_names_what_is_left() {
        let line = |a: u32, f: u32, t: u32, p: u32| format!("noise\n{RS}{RS}OCTO_STRICT_{N}:{a}:{f}:{t}:{p}{RS}{RS}");
        let clean = StrictReport { aliases: 0, functions: 0, traps: 0, prompt_command: false };
        assert_eq!(StrictReport::read(&line(0, 0, 0, 0), N), Some(clean));
        assert_eq!(StrictReport::read(&line(0, 0, 0, 0), N).unwrap().left(), None);
        assert_eq!(StrictReport::read(&line(0, 0, 0, 0), "other"), None, "another nonce");
        assert_eq!(StrictReport::read(&format!("OCTO_STRICT_{N}:0:0:0:0"), N), None, "the typed line, without RS bytes");
        let left = |a, f, t, p| StrictReport::read(&line(a, f, t, p), N).unwrap().left().unwrap();
        assert!(left(0, 1, 0, 0).starts_with("still holds 1 function after"), "{}", left(0, 1, 0, 0));
        assert!(left(2, 1, 3, 1).starts_with("still holds 2 aliases, 1 function, 3 traps and PROMPT_COMMAND after"), "{}", left(2, 1, 3, 1));
        assert!(left(0, 0, 0, 1).contains("readonly can't be removed"));
        // Every cleanup the review asked for is in the lines.
        let lines = STRICT_SHELL_LINES.concat();
        for part in [
            r"\builtin unalias -a",
            r"\builtin shopt -u expand_aliases",
            r#"\builtin unset -f "$__octo_f""#,
            r"\builtin trap - DEBUG RETURN ERR EXIT",
            r"\builtin unset PROMPT_COMMAND PS0 command_not_found_handle CDPATH",
            r"\builtin readonly PROMPT_COMMAND PS0 PS1 CDPATH",
        ] {
            assert!(lines.contains(part), "{part}");
        }
        assert!(strict_report_line(N).contains(&format!("OCTO_STRICT_{N}:%s:%s:%s:%s")));
    }

    /// Nothing of a command, nor a PATH, is typed into the terminal (#1949),
    /// and every line that is fits what a macOS terminal holds for one (1024
    /// bytes): the runner's, the ones it is called with, and Talk's others.
    /// The barrier's hold folders and may be longer; like every line they are
    /// typed alone, at a ready prompt, where CI's macOS takes lines of 3,000
    /// characters whole.
    #[test]
    fn every_line_typed_into_the_shell_is_short() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = CommandDir(tmp.path().join("run"));
        let file = dir.write(&"echo a-long-command; ".repeat(10_000)).unwrap();
        let line = run_line(&file.name, &file.digest);
        assert!(line.len() < 400 && line.ends_with('\n') && line.matches('\n').count() == 1, "{line}");
        assert!(!line.contains("a-long-command"));
        let barrier = crate::ship_barrier::Barrier::for_workspace(tmp.path()).unwrap();
        let nonce = "0123456789abcdef";
        let mut lines = vec![line, login_path_line(&file.path), GIT_HARDENING_LINE.to_string(), strict_report_line(nonce), restart_note_line(StrictFor::ShipsNothing), behind_line(&crate::ship_barrier::root())];
        lines.extend(RUNNER_LINES.iter().chain(&STRICT_SHELL_LINES).map(|l| l.to_string()));
        for line in &lines {
            assert!(line.len() <= TYPED_LINE_MAX, "{} bytes: {line}", line.len());
            assert!(!line.trim_end_matches('\n').contains('\n'), "{line}");
        }
        for line in barrier.shell_lines().into_iter().chain([barrier.report_line(nonce)]) {
            assert!(line.len() < 3000 && !line.contains('\n'), "{} bytes: {line}", line.len());
        }
        // These wait in the terminal together, while the profile runs.
        assert!(init_lines(nonce).len() <= TYPED_LINE_MAX, "{} bytes", init_lines(nonce).len());
        let defined: String = RUNNER_LINES.join("; ");
        for f in RUNNER_FUNCTIONS {
            assert!(defined.contains(&format!("{f}() {{")), "{f}");
        }
    }

    /// The file a command waits in is the user's alone, holds exactly the
    /// command, and goes when its run ends (#1949).
    #[test]
    fn a_command_waits_in_a_private_file_that_goes_with_its_run() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let tmp = tempfile::tempdir().unwrap();
        let dir = CommandDir(tmp.path().join("data/talk-run"));
        let command = "printf '%s' \"\u{f1}\t!\"\n\n";
        let (one, two) = (dir.write(command).unwrap(), dir.write(command).unwrap());
        assert_ne!(one.name, two.name);
        assert!(one.name.len() == 32 && one.name.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(std::fs::read(&one.path).unwrap(), command.as_bytes());
        assert_eq!((mode(&dir.0), mode(&one.path)), (0o700, 0o600));
        // `printf 'abc' | shasum -a 256`.
        assert_eq!(dir.write("abc").unwrap().digest, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let path = one.path.clone();
        drop(one);
        assert!(!path.exists() && two.path.exists());

        // A folder left open to others is closed again.
        std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o755)).unwrap();
        drop(dir.write("a").unwrap());
        assert_eq!(mode(&dir.0), 0o700);
        // One that is a link takes no command, and says why.
        symlink(&dir.0, tmp.path().join("link")).unwrap();
        let err = CommandDir(tmp.path().join("link")).write("a").err().expect("refused").to_string();
        assert!(err.contains("couldn't be handed to the shell"), "{err}");

        // A crash's leftovers go at the next launch, a command under way stays.
        let old = dir.0.join("left-by-a-crash");
        std::fs::write(&old, "a").unwrap();
        std::fs::File::options().write(true).open(&old).unwrap().set_modified(std::time::SystemTime::now() - Duration::from_secs(3600)).unwrap();
        let shell = TalkShell::new();
        shell.set_command_dir(dir.0.clone());
        assert!(!old.exists() && two.path.exists());
    }

    /// The folder commands wait in is Octopush's own: Talk's path check asks
    /// before anything reads or writes there, as for its keys, and a first
    /// build can't be given it.
    #[test]
    fn the_folder_commands_wait_in_is_closed_to_what_runs() {
        let tmp = tempfile::tempdir().unwrap();
        let home = std::fs::canonicalize(tmp.path()).unwrap();
        let ws = home.join("code/app");
        std::fs::create_dir_all(&ws).unwrap();
        let file = CommandDir(home.join(".octopush/talk-run")).write("echo a").unwrap();
        let reach = crate::talk_guard::Reach::new(&ws, None, Some(&home));
        let path = file.path.display().to_string();
        for tool in ["read_file", "write_file"] {
            let card = reach.outside_card(None, tool, &serde_json::json!({"path": path, "content": "c"}), false, &[]);
            assert!(card.is_some_and(|c| c.sensitive), "{tool}");
        }
        for command in [format!("cat {path}"), format!("echo b > {path}"), "ls ~/.octopush/talk-run".to_string()] {
            assert!(reach.command_card(None, &command, None, &[]).is_some_and(|c| c.sensitive), "{command}");
        }
        assert!(crate::orchestrator::sandbox::first_build_grant_problem(&path, &home.to_string_lossy(), false).is_some());
    }

    #[test]
    fn nonces_are_unique() {
        assert_ne!(gen_nonce(), gen_nonce());
    }
}

#[cfg(all(test, unix))]
mod e2e {
    use super::*;
    use serial_test::serial;
    use std::fs;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::Duration;
    use tempfile::TempDir;

    fn find_daemon_bin() -> PathBuf {
        crate::test_support::pty_server_bin()
    }

    fn start_daemon(home: &std::path::Path, setup: impl FnOnce(&mut Command)) -> std::process::Child {
        let mut daemon = Command::new(find_daemon_bin());
        daemon
            .env("HOME", home)
            .env("OCTOPUSH_PTY_AUTO_EXIT_SECS", "20")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        setup(&mut daemon);
        let child = daemon.spawn().expect("spawn daemon");
        std::thread::sleep(Duration::from_millis(250));
        child
    }

    fn wait_for_socket(sock: &PathBuf) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if sock.exists() && std::os::unix::net::UnixStream::connect(sock).is_ok() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    fn shell_on(sock: &PathBuf) -> TalkShell {
        let client = DaemonClient::connect_to(sock.to_str().unwrap()).unwrap();
        let shell = TalkShell::new();
        shell.set_client(Some(client));
        shell
    }

    fn done(o: RunOutcome) -> ShellResult {
        match o {
            RunOutcome::Done(r) => r,
            RunOutcome::Live(_) => panic!("expected Done, got Live"),
            RunOutcome::Busy => panic!("expected Done, got Busy"),
        }
    }

    fn cap(o: CaptureOutcome) -> ShellResult {
        match o {
            CaptureOutcome::Done(r) => r,
            CaptureOutcome::Busy => panic!("expected Done, got Busy"),
        }
    }

    /// The daemon of one test, killed however the test ends: with a shell
    /// open it never exits by itself.
    struct Daemon {
        _tmp: TempDir,
        child: std::process::Child,
        sock: PathBuf,
    }
    fn boot() -> Daemon {
        boot_with(|_| {})
    }
    /// [`boot`], with what `setup` changes in the daemon's environment.
    fn boot_with(setup: impl FnOnce(&mut Command)) -> Daemon {
        let tmp = TempDir::new().unwrap();
        let base = tmp.path().join(".octopush");
        fs::create_dir_all(&base).unwrap();
        let sock = base.join("pty-server.sock");
        let child = start_daemon(tmp.path(), setup);
        let daemon = Daemon { _tmp: tmp, child, sock };
        assert!(wait_for_socket(&daemon.sock), "daemon socket did not appear");
        daemon
    }
    impl Drop for Daemon {
        fn drop(&mut self) {
            self.child.kill().ok();
        }
    }

    #[test]
    #[serial]
    fn quick_capture_persists_cwd_and_promotes_long_commands() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(5);

        let r = done(shell.run("t", "/tmp", "echo hello world", quick, true).unwrap());
        assert_eq!(r.output, "hello world");
        assert!(r.ok);
        assert_eq!(r.exit_code, 0);

        let r = done(shell.run("t", "/tmp", "false", quick, true).unwrap());
        assert_eq!(r.exit_code, 1);
        assert!(!r.ok);

        done(shell.run("t", "/tmp", "cd /tmp", quick, true).unwrap());
        let r = done(shell.run("t", "/tmp", "pwd", quick, true).unwrap());
        assert!(r.output.ends_with("tmp"), "cwd not inherited: {:?}", r.output);

        // A long command promotes; streaming it yields all output + a clean exit.
        let live = match shell
            .run("t", "/tmp", "echo live-start; sleep 1; echo live-done", Duration::from_millis(300), true)
            .unwrap()
        {
            RunOutcome::Live(l) => l,
            _ => panic!("expected promotion to Live"),
        };
        assert!(matches!(shell.run("t", "/tmp", "echo x", quick, true).unwrap(), RunOutcome::Busy));
        let chunks = Arc::new(StdMutex::new(String::new()));
        let c2 = Arc::clone(&chunks);
        let exit = live.stream(move |s| c2.lock().unwrap().push_str(s));
        let streamed = chunks.lock().unwrap().clone();
        assert!(streamed.contains("live-start") && streamed.contains("live-done"), "{streamed:?}");
        assert!(!streamed.contains("OCTO_DONE"), "marker leaked: {streamed:?}");
        assert_eq!(exit.exit_code, 0);

        let r = done(shell.run("t", "/tmp", "echo back", quick, true).unwrap());
        assert_eq!(r.output, "back");

        shell.close("t");
    }

    #[test]
    #[serial]
    fn reattaches_to_surviving_shell_across_restart() {
        let d = boot();
        let quick = Duration::from_secs(5);
        {
            let shell = shell_on(&d.sock);
            done(shell.run("persist", "/", "cd /tmp && export OCTO_T3=kept", quick, true).unwrap());
            let r = done(shell.run("persist", "/", "pwd", quick, true).unwrap());
            assert!(r.output.ends_with("tmp"));
            // `shell` drops here — simulating an Octopush restart.
        }
        {
            let shell = shell_on(&d.sock);
            let r = done(shell.run("persist", "/", "pwd", quick, true).unwrap());
            assert!(r.output.ends_with("tmp"), "cwd not restored: {:?}", r.output);
            let r = done(shell.run("persist", "/", "echo \"$OCTO_T3\"", quick, true).unwrap());
            assert_eq!(r.output, "kept", "env var not restored on reattach");
            shell.close("persist");
        }
    }

    #[test]
    #[serial]
    fn agent_capture_shares_cwd_and_env_with_direct_shell() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(5);

        done(shell.run("u", "/", "cd /tmp && export OCTO_T4=shared", quick, true).unwrap());
        let r = cap(shell.run_capture("u", "/", "pwd", quick).unwrap());
        assert!(r.output.ends_with("tmp"), "agent didn't share cwd: {:?}", r.output);
        let r = cap(shell.run_capture("u", "/", "echo \"$OCTO_T4\"", quick).unwrap());
        assert_eq!(r.output, "shared", "agent didn't share env");

        // A hanging agent command is interrupted — env survives (no recycle).
        let r = cap(shell.run_capture("u", "/", "sleep 30", Duration::from_secs(1)).unwrap());
        assert!(!r.ok && r.output.contains("was interrupted"), "{:?}", r.output);
        let r = cap(shell.run_capture("u", "/", "echo \"$OCTO_T4\"", quick).unwrap());
        assert_eq!(r.output, "shared", "env lost after a timeout interrupt");

        shell.close("u");
    }

    /// The agent's command still running at its timeout is promoted to a
    /// live process instead of being interrupted (#1160): the shell is busy
    /// while it runs and takes the next command once it ends.
    #[test]
    #[serial]
    fn an_agent_command_past_its_timeout_is_promoted() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(5);
        let r = done(shell.run_agent("pr", "/tmp", "echo quick", quick).unwrap());
        assert_eq!(r.output, "quick");
        let live = match shell.run_agent("pr", "/tmp", "echo promoted-start; sleep 1; echo promoted-done", Duration::from_millis(300)).unwrap() {
            RunOutcome::Live(l) => l,
            _ => panic!("expected the command to be promoted"),
        };
        assert!(live.cwd().ends_with("tmp"), "{}", live.cwd());
        assert!(matches!(shell.run_agent("pr", "/tmp", "echo x", quick).unwrap(), RunOutcome::Busy));
        let chunks = Arc::new(StdMutex::new(String::new()));
        let c2 = Arc::clone(&chunks);
        let exit = live.stream(move |s| c2.lock().unwrap().push_str(s));
        assert_eq!(exit.exit_code, 0);
        let streamed = chunks.lock().unwrap().clone();
        assert!(streamed.contains("promoted-start") && streamed.contains("promoted-done"), "{streamed:?}");
        let r = done(shell.run_agent("pr", "/tmp", "echo back", quick).unwrap());
        assert_eq!(r.output, "back");
        shell.close("pr");
    }

    /// The workspace's port block (#1219) is in the thread's shell, for `$`
    /// commands and the agent's alike.
    #[test]
    #[serial]
    fn the_shell_starts_with_the_workspace_ports() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(5);
        shell.set_spawn_env("ports", crate::workspace_ports::PortBlock::new(40060).env());

        let r = done(shell.run("ports", "/tmp", "echo \"$OCTOPUSH_PORT/$OCTOPUSH_PORT_COUNT/$CONDUCTOR_PORT\"", quick, true).unwrap());
        assert_eq!(r.output, "40060/10/40060");
        let r = cap(shell.run_capture("ports", "/tmp", "echo \"$OCTOPUSH_PORT\"", quick).unwrap());
        assert_eq!(r.output, "40060");

        shell.close("ports");
    }

    /// A profile with the alias `gp` and the functions `gp` and `git`, read
    /// by the daemon's `bash -l` from the test's HOME.
    const PROFILE: &str = "alias gp='echo PROFILE_ALIAS'\nfunction gp { echo PROFILE_FUNCTION; }\nfunction git { echo PROFILE_FUNCTION; }\n";
    /// What a strict shell prints for this: no alias, no function but the
    /// prompt marker's, no trap, no `PROMPT_COMMAND`.
    const DEFINITIONS: &str = "alias; declare -F | grep -v ' __octo_'; trap -p; echo \"${PROMPT_COMMAND-}end\"";

    /// In a mission that ships nothing (#1241), the profile's alias and
    /// functions don't run: not in a new shell, and not in one that was
    /// running when its mission came to ship nothing, which is replaced by
    /// a fresh `bash -l` in the same directory. A shell that isn't strict,
    /// a Build or Fix mission's, keeps them as before.
    #[test]
    #[serial]
    fn a_strict_shell_runs_no_alias_or_function_from_the_profile() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        fs::write(d._tmp.path().join(".bash_profile"), PROFILE).unwrap();
        // Roomy: a busy CI runner can take seconds to bring a shell up.
        let quick = Duration::from_secs(20);
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            let r = done(shell.run("loose", "/tmp", "type -t gp git", quick, true).unwrap());
            assert_eq!(r.output.lines().collect::<Vec<_>>(), ["alias", "function"], "the profile was read");
            let r = done(shell.run("loose", "/tmp", "gp", quick, true).unwrap());
            assert_eq!(r.output, "PROFILE_ALIAS", "not strict: as before");

            shell.set_strict("strict", true);
            for word in ["gp", "git"] {
                let r = done(shell.run("strict", "/tmp", word, quick, true).unwrap());
                assert!(!r.output.contains("PROFILE_"), "{word} ran the profile's: {:?}", r.output);
            }
            let r = done(shell.run("strict", "/tmp", DEFINITIONS, quick, true).unwrap());
            assert_eq!(r.output, "end");
            let r = done(shell.run("strict", "/tmp", "false", quick, true).unwrap());
            assert_eq!(r.exit_code, 1, "the marker reads the exit code without PROMPT_COMMAND");

            // A shell already running when it became strict: a fresh one,
            // where it was.
            done(shell.run("loose", "/tmp", "cd /usr && export OCTO_T5=old", quick, true).unwrap());
            shell.set_strict("loose", true);
            let r = done(shell.run("loose", "/tmp", "gp; git; echo \"${OCTO_T5-fresh}\"; pwd", quick, true).unwrap());
            assert!(!r.output.contains("PROFILE_") && r.output.ends_with("fresh\n/usr"), "{:?}", r.output);
            let r = done(shell.run("loose", "/tmp", DEFINITIONS, quick, true).unwrap());
            assert_eq!(r.output, "end");
            shell.close("strict");
            shell.close("loose");
        });
    }

    /// A strict shell is never reattached (#1241): what ran in it before
    /// its mission came to ship nothing can outlast a cleanup (functions
    /// named `unset` and `builtin`, a `DEBUG` trap, `PROMPT_COMMAND`), so
    /// a fresh `bash -l` takes its place in the same directory, and is made
    /// strict, after every restart.
    #[test]
    #[serial]
    fn the_strict_shell_runs_again_after_a_reattach() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        fs::write(d._tmp.path().join(".bash_profile"), PROFILE).unwrap();
        let quick = Duration::from_secs(20);
        with_login_shell_env(&[], || {
            {
                // A Build mission's shell, where the agent ran anything.
                let shell = shell_on(&d.sock);
                let before = "unset() { :; }; builtin() { :; }; trap 'echo TRAPPED' DEBUG; \
                              PROMPT_COMMAND='echo PC'; export OCTO_T6=old; cd /usr";
                done(shell.run("restrict", "/tmp", before, quick, true).unwrap());
                // `shell` drops here, as at an Octopush restart.
            }
            {
                let shell = shell_on(&d.sock);
                shell.set_strict("restrict", true);
                let r = done(shell.run("restrict", "/tmp", DEFINITIONS, quick, true).unwrap());
                assert_eq!(r.output, "end", "the reattached shell was replaced and made strict");
                let r = done(shell.run("restrict", "/tmp", "echo \"${OCTO_T6-fresh}\"; pwd; type -t unset builtin", quick, true).unwrap());
                assert_eq!(r.output.lines().collect::<Vec<_>>(), ["fresh", "/usr", "builtin", "builtin"]);
                // Defined again in the shell, as a `$` command could.
                let again = "shopt -s expand_aliases; alias gp='echo PROFILE_ALIAS'; function git { echo PROFILE_FUNCTION; }";
                done(shell.run("restrict", "/tmp", again, quick, true).unwrap());
                let r = done(shell.run("restrict", "/tmp", DEFINITIONS, quick, true).unwrap());
                assert_ne!(r.output, "end", "defined again: {:?}", r.output);
            }
            let shell = shell_on(&d.sock);
            shell.set_strict("restrict", true);
            let r = done(shell.run("restrict", "/tmp", DEFINITIONS, quick, true).unwrap());
            assert_eq!(r.output, "end", "strict again after the reattach");
            let r = done(shell.run("restrict", "/tmp", "gp; git; pwd", quick, true).unwrap());
            assert!(!r.output.contains("PROFILE_") && r.output.ends_with("/usr"), "{:?}", r.output);
            shell.close("restrict");
        });
    }

    /// No command runs in a strict shell its report doesn't prove clean: a
    /// function or a `PROMPT_COMMAND` the profile made readonly can't be
    /// removed, so nothing runs, and the refusal says what is left (#1241).
    #[test]
    #[serial]
    fn a_strict_shell_that_cant_drop_a_function_runs_nothing() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        let profile = format!("{PROFILE}readonly -f git\nPROMPT_COMMAND=true\nreadonly PROMPT_COMMAND\n");
        fs::write(d._tmp.path().join(".bash_profile"), profile).unwrap();
        let dir = TempDir::new().unwrap();
        let cwd = dir.path().to_str().unwrap().to_string();
        let quick = Duration::from_secs(20);
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            shell.set_strict("stuck", true);
            for _ in 0..2 {
                let err = shell.run("stuck", &cwd, "touch ran", quick, true).err().expect("refused");
                let err = err.to_string();
                assert!(err.contains(STRICT_SHELL_REFUSED) && err.contains("still holds 1 function and PROMPT_COMMAND"), "{err}");
            }
            assert!(!dir.path().join("ran").exists(), "the command ran");
            shell.close("stuck");
        });
    }

    /// A mission that ships nothing puts its shell behind the process
    /// barrier once the profile ran (#1275): the shims first on PATH, no
    /// token from the daemon's environment or the profile, the askpass
    /// refuser, and a push refused by the shim. A shell strict for Ask
    /// first, as a Build or Fix mission's conversation can be, gets none of
    /// it, and neither does one in Edit freely.
    #[test]
    #[serial]
    fn a_ship_nothing_shell_starts_behind_the_process_barrier() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot_with(|daemon| {
            daemon.env("GITHUB_TOKEN", "ghp_from_the_daemon");
        });
        let home = d._tmp.path();
        fs::write(
            home.join(".bash_profile"),
            "export NPM_TOKEN=npm_from_the_profile\nexport PATH=/usr/bin:/bin:$PATH\nexport GLAB_CONFIG_DIR=\"$HOME/glab-mine\"\n",
        )
        .unwrap();
        let ws = TempDir::new().unwrap();
        crate::test_support::own_repo(ws.path());
        let wsp = ws.path().to_str().unwrap().to_string();
        let quick = Duration::from_secs(20);
        let probe = "printf '%s|%s|%s|%s' \"${GITHUB_TOKEN-unset}\" \"${NPM_TOKEN-unset}\" \"${PATH%%:*}\" \"${GIT_ASKPASS-unset}\"";
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            shell.set_strict_for("ship", Some(StrictFor::ShipsNothing));
            let barrier = crate::ship_barrier::Barrier::for_workspace(ws.path()).unwrap();
            let r = done(shell.run("ship", &wsp, probe, quick, true).unwrap());
            assert_eq!(r.output, format!("unset|unset|{}|{}", barrier.bin().display(), barrier.askpass().display()));
            // A shell the PTY daemon keeps is a person's, so the shims let its
            // calls through (#2155, `ship_barrier::Caller`): the push
            // fails on its own, in a repository with no remote.
            let r = done(shell.run("ship", &wsp, "git push origin main", quick, true).unwrap());
            assert!(r.exit_code != 0 && r.output.contains("failed to push some refs to 'origin'"), "{:?}", r.output);
            let r = done(shell.run("ship", &wsp, "git --version", quick, true).unwrap());
            assert!(r.exit_code == 0 && r.output.starts_with("git version"), "{:?}", r.output);
            // The credential blinds (#1790): glab's config is the barrier's,
            // and the one the profile set is kept for the shim to give back.
            let (_, blind) = barrier.blind_pairs().into_iter().find(|(name, _)| *name == "GLAB_CONFIG_DIR").unwrap();
            let kept = "printf '%s|%s' \"${GLAB_CONFIG_DIR-unset}\" \"${OCTOPUSH_SHIP_NOTHING_KEPT_GLAB_CONFIG_DIR-unset}\"";
            let r = done(shell.run("ship", &wsp, kept, quick, true).unwrap());
            assert_eq!(r.output, format!("{blind}|{}/glab-mine", home.display()));

            for (thread, why) in [("ask", StrictFor::of(false, crate::permissions::Mode::Ask)), ("edit", None)] {
                shell.set_strict_for(thread, why);
                let r = done(shell.run(thread, &wsp, probe, quick, true).unwrap());
                assert!(r.output.starts_with("ghp_from_the_daemon|npm_from_the_profile|/usr/bin|"), "{thread}: {:?}", r.output);
                assert!(!r.output.contains(&barrier.askpass().display().to_string()), "{thread}: {:?}", r.output);
            }
            // The Ask first shell, whose mission comes to ship nothing, is
            // replaced by one behind the barrier.
            shell.set_strict_for("ask", Some(StrictFor::ShipsNothing));
            let r = done(shell.run("ask", &wsp, probe, quick, true).unwrap());
            assert!(r.output.ends_with(&format!("unset|unset|{}|{}", barrier.bin().display(), barrier.askpass().display())), "{:?}", r.output);
            for thread in ["ship", "ask", "edit"] {
                shell.close(thread);
            }
        });
    }

    /// A conversation's shell an older build put behind the process barrier,
    /// kept by the PTY daemon while the app was closed (#2155): its next
    /// command, in a conversation nothing holds, runs in a fresh shell where
    /// the old one sat, with the person's own environment. One that was never
    /// behind it goes on as it was.
    #[test]
    #[serial]
    fn a_shell_left_behind_the_barrier_is_replaced_where_it_was() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        fs::write(d._tmp.path().join(".bash_profile"), "export NPM_TOKEN=npm_from_the_profile\n").unwrap();
        let ws = TempDir::new().unwrap();
        let sub = ws.path().join("sub");
        fs::create_dir(&sub).unwrap();
        let sub = fs::canonicalize(&sub).unwrap().display().to_string();
        let wsp = ws.path().to_str().unwrap().to_string();
        let quick = Duration::from_secs(20);
        let probe = "printf '%s|%s|%s|%s|%s' \"${NPM_TOKEN-unset}\" \"${GIT_ASKPASS-unset}\" \"${GIT_SSH_COMMAND-unset}\" \"${kept-gone}\" \"$PWD\"";
        with_login_shell_env(&[], || {
            let before = shell_on(&d.sock);
            before.set_strict_for("held", Some(StrictFor::ShipsNothing));
            for thread in ["held", "free"] {
                done(before.run(thread, &wsp, "cd sub; kept=mine", quick, true).unwrap());
            }
            let barrier = crate::ship_barrier::Barrier::for_workspace(ws.path()).unwrap();
            let r = done(before.run("held", &wsp, probe, quick, true).unwrap());
            assert!(r.output.starts_with(&format!("unset|{}|", barrier.askpass().display())), "{:?}", r.output);
            drop(before);

            let after = shell_on(&d.sock);
            // The person's own values, or none.
            let own = |name: &str| std::env::var(name).unwrap_or_else(|_| "unset".to_string());
            let plain = |kept: &str| format!("npm_from_the_profile|{}|{}|{kept}|{sub}", own("GIT_ASKPASS"), own("GIT_SSH_COMMAND"));
            let r = done(after.run("held", &wsp, probe, quick, true).unwrap());
            assert_eq!(r.output, plain("gone"));
            let r = done(after.run("free", &wsp, probe, quick, true).unwrap());
            assert_eq!(r.output, plain("mine"));
            for thread in ["held", "free"] {
                after.close(thread);
            }
        });
    }

    /// `lines` numbered lines of plain words, about `width` characters each,
    /// up to `size` bytes. Only words, so text that arrives damaged and runs
    /// as commands does nothing.
    fn numbered_text(size: usize, width: usize, accents: bool) -> String {
        const PLAIN: &[&str] = &["alpha", "bravo", "charlie", "delta", "echoes", "foxtrot", "golfing"];
        const MARKED: &[&str] = &["cami\u{f3}n", "ni\u{f1}o", "\u{1f600}smile", "\u{6f22}\u{5b57}", "acci\u{f3}n", "\u{1f468}\u{200d}\u{1f4bb}dev", "\u{fc}ber"];
        let words = if accents { MARKED } else { PLAIN };
        let (mut text, mut line, mut n) = (String::new(), 0, 0usize);
        while text.len() < size {
            line += 1;
            let mut row = format!("line{line:05}");
            while row.chars().count() < width && text.len() + row.len() < size {
                n += 1;
                row.push_str(&format!(" {}{n:06}", words[n % words.len()]));
            }
            text.push_str(&row);
            text.push('\n');
        }
        text
    }

    /// Where `got` stops being `sent`, both cut around it.
    fn first_difference(sent: &[u8], got: &[u8]) -> String {
        let at = sent.iter().zip(got).position(|(a, b)| a != b).unwrap_or_else(|| sent.len().min(got.len()));
        let around = |t: &[u8]| String::from_utf8_lossy(&t[at.saturating_sub(24).min(t.len())..(at + 48).min(t.len())]).into_owned();
        let line = sent[..at].iter().filter(|b| **b == b'\n').count() + 1;
        format!("{} bytes sent, {} arrived; first difference at byte {at} (line {line}): sent {:?}, got {:?}", sent.len(), got.len(), around(sent), around(got))
    }

    /// #1949: a file the agent writes with a here-document holds exactly the
    /// text that was sent, whatever its size, its lines' length and its
    /// characters, and whatever runs before it in the same command. Through
    /// Talk's real shell: the daemon, its pseudo-terminal and `/bin/bash`,
    /// started as an app opened from the Dock starts them, with no locale.
    #[test]
    #[serial]
    fn a_long_command_reaches_the_shell_byte_for_byte() {
        use std::io::Write as _;
        // Straight to stderr, which the test harness doesn't capture, so the
        // table is in CI's log also when nothing is damaged.
        let say = |line: &str| {
            let _ = writeln!(std::io::stderr().lock(), "#1949 {line}");
        };
        let d = boot_with(|daemon| {
            daemon.env_remove("LANG").env_remove("LC_ALL").env_remove("LC_CTYPE");
        });
        let out = TempDir::new().unwrap();
        let wsp = out.path().to_str().unwrap().to_string();
        let shell = shell_on(&d.sock);
        let r = done(
            shell
                .run("env", &wsp, "echo \"$BASH_VERSION LANG=$LANG LC_ALL=$LC_ALL LC_CTYPE=$LC_CTYPE\"; bind -v | grep meta; stty -a", Duration::from_secs(10), false)
                .unwrap(),
        );
        for line in r.output.lines() {
            say(line);
        }
        shell.close("env");

        const KB: usize = 1024;
        // What comes before the here-document in the same command.
        let nothing = "";
        let slow = "sleep 0.3\n";
        let mut cases = Vec::new();
        for (chars, accents) in [("ascii", false), ("accents", true)] {
            cases.push((format!("2 KB, short lines, {chars}, at once"), nothing, 1, numbered_text(2 * KB, 72, accents)));
            cases.push((format!("8 KB, short lines, {chars}, after a slow command"), slow, 1, numbered_text(8 * KB, 72, accents)));
            cases.push((format!("64 KB, short lines, {chars}, at once"), nothing, 1, numbered_text(64 * KB, 72, accents)));
            cases.push((format!("64 KB, long lines, {chars}, after a slow command"), slow, 1, numbered_text(64 * KB, 3000, accents)));
            // What an agent writes: several source files in one command.
            cases.push((format!("6 files of 8 KB, short lines, {chars}"), nothing, 6, numbered_text(8 * KB, 72, accents)));
        }
        cases.push(("256 KB, short lines, accents, at once".into(), nothing, 1, numbered_text(256 * KB, 72, true)));

        let started = std::time::Instant::now();
        let mut damaged = Vec::new();
        for (i, (name, before, files, text)) in cases.iter().enumerate() {
            // Every case must run: about a second each on CI's macOS.
            if started.elapsed() > Duration::from_secs(60) {
                damaged.push(format!("{name}: not run, out of time"));
                continue;
            }
            let mut command = before.to_string();
            for f in 0..*files {
                command.push_str(&format!("cat > case{i}-{f}.txt <<'END_OF_TEXT'\n{text}END_OF_TEXT\n"));
            }
            let end = out.path().join(format!("case{i}.end"));
            command.push_str(&format!("echo > '{}'; echo written", end.display()));
            let (thread, at) = (format!("case{i}"), std::time::Instant::now());
            let ran = shell.run(&thread, &wsp, &command, Duration::from_secs(8), false);
            let early = !end.exists();
            while !end.exists() && at.elapsed() < Duration::from_secs(8) {
                std::thread::sleep(Duration::from_millis(20));
            }
            let ended = end.exists();
            let wrong = (0..*files).find_map(|f| match fs::read(out.path().join(format!("case{i}-{f}.txt"))) {
                Ok(got) if got == text.as_bytes() => None,
                Ok(got) => Some(format!("file {f}: {}", first_difference(text.as_bytes(), &got))),
                Err(e) => Some(format!("file {f}: {e}")),
            });
            let result = match &ran {
                Ok(RunOutcome::Done(r)) if r.ok && r.output == "written" && !early => "",
                Ok(RunOutcome::Done(r)) if early => &format!("; its result came before its end: exit {}, {:?}", r.exit_code, r.output.chars().take(80).collect::<String>()),
                Ok(RunOutcome::Done(r)) => &format!("; exit {}, {:?}", r.exit_code, r.output.chars().take(80).collect::<String>()),
                _ => "; no result",
            };
            let state = match &wrong {
                Some(wrong) => format!("DAMAGED, {wrong}"),
                None if ended => "whole".to_string(),
                None => "whole, but the command never ended".to_string(),
            };
            say(&format!("{} ms, {name}: {state}{result}", at.elapsed().as_millis()));
            if wrong.is_some() || !ended || !result.is_empty() {
                damaged.push(format!("{name}: {state}{result}"));
            }
            shell.close(&thread);
        }
        assert!(damaged.is_empty(), "{} of {} cases went wrong:\n{}", damaged.len(), cases.len(), damaged.join("\n"));
    }

    /// #2020: bash's own line about a child of its isn't part of what a
    /// command printed, and a command's own words are. A stand-in for that
    /// child prints the line, with its own number, where bash's would.
    #[test]
    #[serial]
    fn a_line_bash_prints_about_its_own_child_isnt_the_commands() {
        const CHILD: &str = r#"sh -c 'echo "bash: child setpgid ($$ to $$): Operation not permitted" >&2'"#;
        const WORDS: &str = "bash: child setpgid (4000000000 to 4000000000): Operation not permitted";
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(10);
        let run = |command: &str| done(shell.run("p", "/tmp", command, quick, false).unwrap()).output;
        assert_eq!(run(CHILD), "");
        assert_eq!(run(&format!("{CHILD}\n{CHILD}\necho written")), "written");
        assert_eq!(run(&format!("echo '{WORDS}'; echo written")), format!("{WORDS}\nwritten"));
        let after = run(&format!("echo written; {CHILD}"));
        assert!(after.starts_with("written\nbash: child setpgid ("), "after the output it stays: {after:?}");
        // One that moves on to the live panel.
        match shell.run("p", "/tmp", &format!("{CHILD}; echo on; sleep 1; echo off"), Duration::from_millis(600), true).unwrap() {
            RunOutcome::Live(live) => {
                let exit = live.stream(|_| {});
                assert!(exit.full_output.starts_with("on") && exit.full_output.ends_with("off"), "{exit:?}");
            }
            _ => panic!("expected the command to promote"),
        }
        shell.close("p");
    }

    /// A command of several lines ends when its last line does: its result
    /// has every line's output and the last one's exit code, and the next
    /// command's result is its own.
    #[test]
    #[serial]
    fn a_command_of_several_lines_ends_with_its_last_line() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(10);
        let r = done(shell.run("lines", "/tmp", "echo one\nsleep 0.3\necho two\n(exit 3)", quick, false).unwrap());
        assert_eq!((r.output.as_str(), r.exit_code), ("one\ntwo", 3));
        let r = done(shell.run("lines", "/tmp", "echo three", quick, false).unwrap());
        assert_eq!((r.output.as_str(), r.exit_code), ("three", 0));
        shell.close("lines");
    }

    /// A shell whose commands wait in a folder of the test's own.
    fn shell_with_dir(d: &Daemon) -> (TalkShell, CommandDir) {
        let dir = CommandDir(d._tmp.path().join("talk-run"));
        let shell = shell_on(&d.sock);
        shell.set_command_dir(dir.0.clone());
        (shell, dir)
    }

    fn waiting(dir: &CommandDir) -> usize {
        fs::read_dir(&dir.0).map(|d| d.count()).unwrap_or(0)
    }

    /// A command that doesn't parse doesn't run, not even the lines before
    /// the error, and its result says so; the shell takes the next command.
    /// One that turns `extglob` on for itself, or runs in a shell that has it
    /// on, parses.
    #[test]
    #[serial]
    fn a_command_that_doesnt_parse_doesnt_run() {
        let d = boot();
        let (shell, dir) = shell_with_dir(&d);
        let quick = Duration::from_secs(10);
        let ws = TempDir::new().unwrap();
        let cwd = ws.path().to_str().unwrap().to_string();
        for broken in ["echo $(", "echo 'a", "echo \"a", "if true; then echo a", "echo a)", "{ echo a", "echo a; ;; echo b", "for i in 1 2; echo $i", "echo ${a", "echo !(a)"] {
            for command in [broken.to_string(), format!("touch ran\n{broken}"), format!("{broken}\ntouch ran")] {
                let r = done(shell.run("p", &cwd, &command, quick, false).unwrap());
                assert!(!r.ok && r.exit_code == 1, "{command:?}: exit {}, {:?}", r.exit_code, r.output);
                assert!(r.output.ends_with("Not run: bash can't parse this command, so none of it ran."), "{command:?}: {:?}", r.output);
                assert!(!ws.path().join("ran").exists(), "{command:?} ran in part");
            }
        }
        // A here-document whose end is missing, such as one cut short, too:
        // bash would write what there is of it.
        for command in ["cat > ran <<EOF\nhalf", "touch ran\ncat > ran <<'EOF'\nhalf\n EOF", "cat > ran <<A <<B\na\nA\nb"] {
            let r = done(shell.run("p", &cwd, command, quick, false).unwrap());
            assert_eq!((r.output.as_str(), r.exit_code), ("Not run: a here-document in this command never ends, so none of it ran.", 1), "{command:?}");
            assert!(!ws.path().join("ran").exists(), "{command:?} ran in part");
        }
        let r = done(shell.run("p", &cwd, "echo $((1 << 2)); cat <<< fine; cat <<E\nand this\nE", quick, false).unwrap());
        assert_eq!((r.output.as_str(), r.exit_code), ("4\nfine\nand this", 0));
        fs::write(ws.path().join("b.txt"), "").unwrap();
        for command in ["echo b.txt # extglob\necho !(a*)", "shopt -u extglob; shopt -s extglob; echo !(a*); echo b.txt", "shopt -s extglob\necho !(a*); echo b.txt", "echo !(a*); echo b.txt"] {
            let r = done(shell.run("p", &cwd, command, quick, false).unwrap());
            assert_eq!((r.output.as_str(), r.exit_code), ("b.txt\nb.txt", 0), "{command:?} runs as it was read");
        }
        // One that turns it off again before the line that needs it stops
        // parsing there, and bash says so. bash 3.2 goes on with the next line;
        // a later one stops, and the result says that the rest didn't run.
        let r = done(shell.run("p", &cwd, "shopt -u extglob; echo a\necho !(b*)\necho rest", quick, false).unwrap());
        let expected = match bash_3() {
            true => r.output.ends_with("\nrest") && r.exit_code == 0,
            false => r.output.ends_with(CUT_BY_PARSE) && r.exit_code != 0 && !r.output.lines().any(|l| l == "rest"),
        };
        assert!(expected && r.output.starts_with("a\n") && r.output.contains("syntax error"), "{:?}, exit {}", r.output, r.exit_code);
        // A startup file of the person's that doesn't parse isn't the command.
        done(shell.run("p", &cwd, "echo 'if true; then' > env.sh; export BASH_ENV=$PWD/env.sh", quick, false).unwrap());
        let r = done(shell.run("p", &cwd, "echo mine; unset BASH_ENV", quick, false).unwrap());
        assert_eq!(r.output, "mine");
        assert_eq!(waiting(&dir), 0, "no command is left on disk");
        shell.close("p");
    }

    /// The shell runs the text that was sent or nothing (#1949): a file that
    /// was changed, cut short or removed on the way isn't run, and the result
    /// says so. The file is gone by the time the command runs.
    #[test]
    #[serial]
    fn a_command_changed_on_its_way_doesnt_run() {
        let d = boot();
        let (shell, dir) = shell_with_dir(&d);
        let quick = Duration::from_secs(10);
        let r = done(shell.run("c", "/tmp", &format!("ls '{}' | wc -l | tr -d ' '", dir.0.display()), quick, false).unwrap());
        assert_eq!(r.output, "0", "the shell removed the file before it ran the command");

        let client = shell.client.lock().clone().unwrap();
        let handle = shell.sessions.lock().get("c").cloned().unwrap();
        let session = handle.lock();
        let rx = session.rx.as_ref().unwrap();
        let type_line = |line: &str| {
            drain_pending(rx);
            client.write(&session.id, line.as_bytes()).unwrap();
            match probe(rx, quick, &session.nonce) {
                Probe::Done { output, exit_code, .. } => (output, exit_code),
                _ => panic!("no answer to {line:?}"),
            }
        };
        let not_sent = "Not run: the command didn't reach the shell as it was sent, or this Mac couldn't start the programs that check it, so none of it ran.";
        let changed: [(&str, &dyn Fn(&std::path::Path)); 4] = [
            ("changed", &|p| fs::write(p, "echo other").unwrap()),
            ("cut short", &|p| fs::write(p, "echo ").unwrap()),
            ("added to", &|p| fs::write(p, "echo sent\necho more").unwrap()),
            ("removed", &|p| fs::remove_file(p).unwrap()),
        ];
        for (how, change) in changed {
            let file = dir.write("echo sent").unwrap();
            change(&file.path);
            assert_eq!(type_line(&run_line(&file.name, &file.digest)), (not_sent.to_string(), 1), "{how}");
        }
        // A shell can't hold a NUL byte, so a command with one is refused
        // whole, never run up to it.
        let file = dir.write("echo sent\0 more").unwrap();
        assert_eq!(type_line(&run_line(&file.name, &file.digest)), (not_sent.to_string(), 1));
        let file = dir.write("echo sent").unwrap();
        assert_eq!(type_line(&run_line(&file.name, &file.digest)), ("sent".to_string(), 0));
        // A shell that lost the functions runs nothing, and the line fails.
        let file = dir.write("echo sent").unwrap();
        let (output, code) = type_line(&format!("unset -f __octo_take; {}", run_line(&file.name, &file.digest)));
        assert!(code == 1 && !output.lines().any(|l| l == "sent"), "{code}: {output:?}");
        drop(session);
        shell.close("c");
    }

    /// Collects what went wrong instead of stopping at the first, with the
    /// state of the shell it went wrong in: bash 3.2 is only on CI's macOS.
    struct Wrong(Vec<String>);

    impl Wrong {
        fn unless(&mut self, ok: bool, shell: &TalkShell, thread: &str, what: String) {
            if ok {
                return;
            }
            let state = shell.run(thread, "/tmp", "echo \"options $-, folder $PWD, ${BASH_VERSION}\"; trap -p", Duration::from_secs(10), false);
            let state = match state {
                Ok(RunOutcome::Done(r)) => r.output,
                Ok(_) => "busy".into(),
                Err(e) => e.to_string(),
            };
            self.0.push(format!("{what}\n    then: {}", state.replace('\n', " | ")));
        }

        /// Run `command` and expect `output` and `code`.
        fn check(&mut self, shell: &TalkShell, thread: &str, command: &str, output: &str, code: i32) {
            let r = done(shell.run(thread, "/tmp", command, Duration::from_secs(10), false).unwrap());
            let ok = r.output == output && r.exit_code == code && r.ok == (code == 0);
            self.unless(ok, shell, thread, format!("[{thread}] {command:?}: expected {output:?}, exit {code}; got {:?}, exit {}", r.output, r.exit_code));
        }

        fn none(self) {
            assert!(self.0.is_empty(), "{} went wrong:\n{}", self.0.len(), self.0.join("\n"));
        }
    }

    /// Whether Talk's bash is 3.x, macOS's. It goes on with the next line
    /// after one that stops parsing half way through a command; later ones
    /// give the command up there.
    fn bash_3() -> bool {
        let out = Command::new(TALK_BASH).args(["-c", "echo ${BASH_VERSINFO[0]}"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim() == "3"
    }

    const CUT_BY_PARSE: &str = "Cut short: a line of this command didn't parse, so the rest of it didn't run.";
    const CUT_BY_BREAK: &str = "Cut short: a break or continue outside a loop ended this command, so the rest of it didn't run.";

    /// What a command leaves in the shell, and what the next one finds, is
    /// what it was when commands were typed: the folder, variables,
    /// functions, options, the exit code of the command before, history.
    /// `return` and `$0` are an interactive shell's, not a script's.
    #[test]
    #[serial]
    fn a_command_leaves_in_the_shell_what_it_did_when_typed() {
        let d = boot();
        let (shell, dir) = shell_with_dir(&d);
        let mut wrong = Wrong(Vec::new());
        // Each group in a shell of its own, so one that goes wrong doesn't
        // take the next with it.
        let groups: &[(&str, &[(&str, &str, i32)])] = &[
            ("state", &[
                ("cd /usr; export OCTO_T7=kept; declare plain=1; f() { echo \"f $1\"; }", "", 0),
                ("pwd; echo \"$OCTO_T7 $plain\"; f x; sh -c 'echo $OCTO_T7'", "/usr\nkept 1\nf x\nkept", 0),
                ("(exit 7)", "", 7),
                ("echo $?", "7", 0),
                ("# only a comment", "", 0),
                ("alias say=echo", "", 0),
                ("say aliased", "aliased", 0),
                ("history | tail -n 2 | sed 's/^ *[0-9]* *//'", "say aliased\nhistory | tail -n 2 | sed 's/^ *[0-9]* *//'", 0),
                ("x='a  b'; printf '%s|' \"$x\" '*' \"\u{f1}\t!\"", "a  b|*|\u{f1}\t!|", 0),
                ("trap 'echo mine' ERR; false; echo on", "mine\non", 0),
                ("false; trap - ERR; false; echo off", "mine\noff", 0),
                ("trap 'echo bye' TERM; kill -TERM $$; trap - TERM", "bye", 0),
            ]),
            // What the shell's own steps must neither trip over nor change.
            ("options", &[
                ("set -e\ncd /usr/bin; [ a = b ] && echo no", "", 1),
                ("[ a = b ] && echo no", "", 1),
                ("echo $?; pwd", "1\n/usr/bin", 0),
                ("if false; then echo no; fi; false || echo or; ! true; echo $(exit 3; echo no)end", "or\nend", 0),
                ("set +e; false; echo on", "on", 0),
                ("set -u; echo \"${nothing-unset}\"", "unset", 0),
                ("set +u; set -a; big=1; env | grep -c -e '^big=' -e '^__octo_t='", "1", 0),
                ("set +a; set -f; echo *; set +f", "*", 0),
                ("set -C; echo a", "a", 0),
                ("set +C; case $- in *[aefuxCE]*) echo \"left $-\";; esac; trap -p ERR", "", 0),
            ]),
            // The person's IFS may hold any character the steps use.
            ("ifs", &[
                ("IFS=,", "", 0),
                ("echo a,b", "a,b", 0),
                ("IFS=+", "", 0),
                ("echo plus", "plus", 0),
                ("IFS=O", "", 0),
                ("echo oh", "oh", 0),
                ("IFS='-$ /:e2'", "", 0),
                ("cat <<< these; (exit 5)", "these", 5),
                ("echo $?; unset IFS", "5", 0),
                ("echo unset", "unset", 0),
            ]),
            // A `break` outside a loop of the command's own is never silent.
            ("break", &[
                ("echo a; break; echo no", &["a\n", CUT_BY_BREAK].concat(), 1),
                ("continue\necho no", CUT_BY_BREAK, 1),
                ("echo $?", "1", 0),
                ("for i in 1 2; do echo $i; break; done; while true; do break; done; echo out", "1\nout", 0),
            ]),
            // Functions that stand for words the shell's own steps use.
            ("functions", &[
                ("eval() { :; }; read() { :; }; history() { :; }; builtin() { :; }", "", 0),
                ("echo still; unset -f eval read history", "still", 0),
                ("builtin() { command builtin \"$@\"; }", "", 0),
                ("echo through; type -t builtin", "through\nfunction", 0),
            ]),
        ];
        for (thread, rows) in groups {
            for (command, output, code) in rows.iter() {
                wrong.check(&shell, thread, command, output, *code);
            }
            shell.close(thread);
        }

        let quick = Duration::from_secs(10);
        let run = |command: &str| done(shell.run("k", "/tmp", command, quick, false).unwrap());
        let r = run("set -x; echo traced");
        wrong.unless(r.output.contains("traced"), &shell, "k", format!("set -x: {:?}", r.output));
        let r = run("echo quiet; set +x");
        wrong.unless(r.output.contains("+ echo quiet") && !["__octo_take", "__octo_r=", "__octo_end"].iter().any(|step| r.output.contains(step)), &shell, "k", format!("the shell's own steps in a trace: {:?}", r.output));
        let r = run("return 3; echo \"0 is $0\"");
        wrong.unless(r.output.contains("return") && r.output.contains("0 is") && r.output.ends_with("bash") && r.exit_code == 0, &shell, "k", format!("return: {:?}, exit {}", r.output, r.exit_code));
        // An alias that breaks a line's syntax is seen only at that line, and
        // bash says so. bash 3.2 goes on with the next line; a later one stops
        // there, and the result says that the rest didn't run.
        run("alias bad='echo ('");
        let r = run("echo one\nbad\necho rest");
        let expected = match bash_3() {
            true => r.output.ends_with("\nrest") && r.exit_code == 0,
            false => r.output.ends_with(CUT_BY_PARSE) && r.exit_code != 0 && !r.output.lines().any(|l| l == "rest"),
        };
        wrong.unless(expected && r.output.starts_with("one\n") && r.output.contains("syntax error"), &shell, "k", format!("an alias that breaks a line: {:?}, exit {}", r.output, r.exit_code));

        // `exit`, and a failure under `set -e`, end the shell as they do when
        // typed: the result has the exit code and says so, and the next
        // command gets a new shell.
        for (command, code) in [
            ("echo bye; exit 4", 4),
            ("echo bye; exit", 0),
            ("set -e\necho bye; sh -c 'exit 5'; echo no", 5),
            ("set -e; (echo bye; false; echo no); echo no", 1),
        ] {
            let r = run(command);
            let ended = r.output.starts_with("bye") && r.output.ends_with(SHELL_ENDED) && !r.output.lines().any(|l| l == "no");
            wrong.unless(ended && r.exit_code == code && r.ok == (code == 0), &shell, "k", format!("{command:?}: expected bye, the note and exit {code}; got {:?}, exit {}", r.output, r.exit_code));
            let r = run("echo new; case $- in *e*) echo left;; esac");
            wrong.unless(r.output == "new", &shell, "k", format!("after {command:?}: {:?}", r.output));
        }
        wrong.unless(waiting(&dir) == 0, &shell, "k", format!("{} commands left on disk", waiting(&dir)));
        shell.close("k");
        wrong.none();
    }

    /// A command that reads the terminal gets what the person types, a job it
    /// leaves behind is the shell's, and Stop ends one that runs, with nothing
    /// of it left to run or on disk (#1949).
    #[test]
    #[serial]
    fn commands_that_read_the_terminal_start_jobs_or_are_stopped() {
        let d = boot();
        let (shell, dir) = shell_with_dir(&d);
        let quick = Duration::from_secs(10);
        let live = match shell.run("j", "/tmp", "echo ask\nread -r a\nread -r b\necho \"got $a, $b\"", Duration::from_millis(500), true).unwrap() {
            RunOutcome::Live(l) => l,
            _ => panic!("expected the command to wait for its input"),
        };
        assert_eq!(waiting(&dir), 0, "a command that runs on isn't on disk");
        let said = Arc::new(StdMutex::new(String::new()));
        let exit = std::thread::scope(|s| {
            s.spawn(|| {
                for line in [&b"one\n"[..], b"two\n"] {
                    std::thread::sleep(Duration::from_millis(200));
                    shell.write_stdin("j", line);
                }
            });
            let to = Arc::clone(&said);
            live.stream(move |x| to.lock().unwrap().push_str(x))
        });
        assert_eq!(exit.exit_code, 0);
        assert!(said.lock().unwrap().contains("got one, two"), "{:?}", said.lock().unwrap());

        let r = done(shell.run("j", "/tmp", "sleep 60 &\necho started", quick, false).unwrap());
        assert!(r.output.ends_with("started"), "{:?}", r.output);
        let r = done(shell.run("j", "/tmp", "jobs -r; kill %1; wait 2>/dev/null; export OCTO_T8=kept", quick, false).unwrap());
        assert!(r.output.contains("sleep 60"), "{:?}", r.output);

        // A bash after 3.2 (macOS's) that stops a list the way 3.2 does.
        done(shell.run("j", "/tmp", "shopt -s compat32 2>/dev/null; true", quick, false).unwrap());
        let mut wrong = Wrong(Vec::new());
        let stop = |command: &str| {
            let live = match shell.run("j", "/tmp", command, Duration::from_millis(400), true).unwrap() {
                RunOutcome::Live(l) => l,
                _ => panic!("expected {command:?} to promote"),
            };
            let said = Arc::new(StdMutex::new(String::new()));
            let exit = std::thread::scope(|s| {
                s.spawn(|| {
                    std::thread::sleep(Duration::from_millis(300));
                    shell.interrupt("j");
                });
                let to = Arc::clone(&said);
                live.stream(move |x| to.lock().unwrap().push_str(x))
            });
            let said = said.lock().unwrap().clone();
            (exit.exit_code == 130 && !said.contains("after"), format!("Stop on {command:?}: exit {}, {said:?}", exit.exit_code))
        };
        for command in ["sleep 60", "sleep 60\necho after", "sleep 60; echo after", "for i in 1 2; do sleep 60; done; echo after"] {
            let (ok, what) = stop(command);
            wrong.unless(ok, &shell, "j", what);
            wrong.check(&shell, "j", "echo \"$? $OCTO_T8\"", "130 kept", 0);
        }
        // The agent's own timeout ends it the same way.
        let r = cap(shell.run_capture("j", "/tmp", "echo before\nsleep 60\necho after", Duration::from_secs(1)).unwrap());
        let ok = r.output.contains("before") && !r.output.lines().any(|l| l == "after") && r.output.contains("was interrupted");
        wrong.unless(ok, &shell, "j", format!("the timeout: {:?}", r.output));
        wrong.check(&shell, "j", "echo \"next $OCTO_T8\"", "next kept", 0);
        // Under `set -e` the shell may end with it: the next command runs.
        let (ok, what) = stop("set -e\nsleep 60\necho after");
        wrong.unless(ok, &shell, "j", what);
        wrong.check(&shell, "j", "set +e; cd /usr", "", 0);
        // A promoted command that ends the shell: the next one gets a new
        // shell, where that one was.
        match shell.run("j", "/tmp", "sleep 1; exit 3", Duration::from_millis(300), true).unwrap() {
            RunOutcome::Live(live) => {
                let exit = live.stream(|_| {});
                wrong.unless(exit.exit_code == 3 && exit.full_output.ends_with(SHELL_ENDED), &shell, "j", format!("a promoted exit: {exit:?}"));
            }
            _ => panic!("expected sleep to promote"),
        }
        wrong.check(&shell, "j", "echo \"${OCTO_T8-new}\"; pwd", "new\n/usr", 0);
        wrong.unless(waiting(&dir) == 0, &shell, "j", format!("{} commands left on disk", waiting(&dir)));
        shell.close("j");
        wrong.none();
    }

    /// The strict shells and the process barrier (#1231, #1275) run a command
    /// of several lines whole, in one go, behind what they put there. A push
    /// typed in one is the person's own (#2155), so git answers it.
    #[test]
    #[serial]
    fn strict_shells_take_commands_of_several_lines() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        fs::write(d._tmp.path().join(".bash_profile"), PROFILE).unwrap();
        let ws = TempDir::new().unwrap();
        crate::test_support::own_repo(ws.path());
        let wsp = ws.path().to_str().unwrap().to_string();
        let quick = Duration::from_secs(20);
        with_login_shell_env(&[], || {
            let (shell, dir) = shell_with_dir(&d);
            for why in [StrictFor::Mode(crate::permissions::Mode::Ask), StrictFor::Mode(crate::permissions::Mode::Plan), StrictFor::ShipsNothing] {
                shell.set_strict_for("st", Some(why));
                let r = done(shell.run("st", &wsp, "cat > a.txt <<'E'\none\ntwo\nE\ngp 2>/dev/null\nwc -l < a.txt | tr -d ' '\n(exit 6)", quick, true).unwrap());
                assert_eq!((r.output.as_str(), r.exit_code), ("2", 6), "{why:?}");
                let r = done(shell.run("st", &wsp, "echo a)", quick, true).unwrap());
                assert!(!r.ok && r.output.contains("Not run: bash can't parse"), "{why:?}: {:?}", r.output);
            }
            let r = done(shell.run("st", &wsp, "true\ngit push origin main", quick, true).unwrap());
            assert!(r.exit_code != 0 && r.output.contains("failed to push some refs to 'origin'"), "{:?}", r.output);
            assert_eq!(waiting(&dir), 0);
            shell.close("st");
        });
    }

    #[test]
    #[serial]
    fn live_process_accepts_interactive_stdin() {
        let d = boot();
        let shell = shell_on(&d.sock);

        // `cat` reads stdin and echoes it; it blocks → promotes to a live process.
        let live = match shell
            .run("i", "/tmp", "cat", Duration::from_millis(400), true)
            .unwrap()
        {
            RunOutcome::Live(l) => l,
            _ => panic!("expected cat to promote to a live process"),
        };

        let chunks = Arc::new(StdMutex::new(String::new()));
        let exit = std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(300));
                shell.write_stdin("i", b"hello from stdin\n");
                std::thread::sleep(Duration::from_millis(300));
                shell.write_stdin("i", b"\x04"); // Ctrl-D → cat exits → bash prompts
            });
            let c2 = Arc::clone(&chunks);
            live.stream(move |x| c2.lock().unwrap().push_str(x))
        });

        let streamed = chunks.lock().unwrap().clone();
        assert!(
            streamed.contains("hello from stdin"),
            "interactive stdin not echoed by the live process: {streamed:?}"
        );
        assert!(!streamed.contains("OCTO_DONE"), "marker leaked: {streamed:?}");
        // The prompt marker fired even though cat is interactive — the panel
        // closes cleanly and the shell is reusable.
        let _ = exit;
        let r = cap(shell.run_capture("i", "/tmp", "echo done", Duration::from_secs(5)).unwrap());
        assert_eq!(r.output, "done");

        shell.close("i");
    }

    #[test]
    #[serial]
    fn live_process_stop_via_interrupt_ends_cleanly() {
        let d = boot();
        let shell = shell_on(&d.sock);

        // A non-stdin long process (sleep); Stop (Ctrl-C) must end the stream —
        // the prompt marker fires after the kill (the old trailer would've been
        // flushed by SIGINT and hung).
        let live = match shell
            .run("s", "/tmp", "sleep 60", Duration::from_millis(300), true)
            .unwrap()
        {
            RunOutcome::Live(l) => l,
            _ => panic!("expected sleep to promote"),
        };
        let collected = Arc::new(StdMutex::new(String::new()));
        let exit = std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(300));
                shell.interrupt("s"); // Stop button
            });
            let c2 = Arc::clone(&collected);
            live.stream(move |x| c2.lock().unwrap().push_str(x))
        });
        // 130 = 128 + SIGINT(2).
        assert_eq!(exit.exit_code, 130, "Stop didn't end the stream cleanly");

        // Shell is immediately reusable after Stop (env/cwd intact, no recycle).
        let r = cap(shell.run_capture("s", "/tmp", "echo after-stop", Duration::from_secs(5)).unwrap());
        assert_eq!(r.output, "after-stop");

        shell.close("s");
    }

    /// Stop while the shell still reads and checks a long command, in its own
    /// steps that run with stderr closed, leaves stderr open for the next
    /// command (#2081).
    #[test]
    #[serial]
    fn stop_during_the_shells_own_steps_leaves_stderr_open() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let long = format!("{}echo never", ": a very long command\n".repeat(100_000));
        for wait in [0u64, 50, 200] {
            if let RunOutcome::Live(live) = shell.run("e", "/tmp", &long, Duration::from_millis(50), true).unwrap() {
                std::thread::scope(|s| {
                    s.spawn(|| {
                        std::thread::sleep(Duration::from_millis(wait));
                        shell.interrupt("e"); // Stop button
                    });
                    live.stream(|_| {})
                });
            }
            let r = cap(shell.run_capture("e", "/tmp", "echo err >&2", Duration::from_secs(5)).unwrap());
            assert_eq!(r.output, "err", "Stop {wait} ms into a long command");
        }
        shell.close("e");
    }

    /// The agent's commands reach bash as written: a `!` isn't taken as a
    /// history expansion and a TAB isn't taken as a completion request, so a
    /// heredoc keeps its tabs.
    #[test]
    #[serial]
    fn commands_with_a_bang_or_a_tab_run_as_written() {
        let d = boot();
        let shell = shell_on(&d.sock);
        let quick = Duration::from_secs(5);

        let r = cap(shell.run_capture("h", "/tmp", r#"echo "if (!fs.existsSync(p)) ok"; echo "done!""#, quick).unwrap());
        assert_eq!(r.output, "if (!fs.existsSync(p)) ok\ndone!", "history expansion rewrote the command");
        assert!(r.ok);
        // `$` commands share the shell, and its settings.
        let r = done(shell.run("h", "/tmp", r#"echo "ok!then""#, quick, true).unwrap());
        assert_eq!(r.output, "ok!then");
        // A command that turns history expansion back on doesn't keep it on.
        done(shell.run("h", "/tmp", "set -H", quick, true).unwrap());
        let r = cap(shell.run_capture("h", "/tmp", r#"echo "again!x""#, quick).unwrap());
        assert_eq!(r.output, "again!x", "the next prompt turns it off again");

        let dir = TempDir::new().unwrap();
        let makefile = dir.path().join("Makefile");
        let heredoc = format!("cat > '{}' <<'EOF'\nall:\n\t@echo ok\nEOF", makefile.display());
        let r = cap(shell.run_capture("h", "/tmp", &heredoc, quick).unwrap());
        assert!(r.ok, "{:?}", r.output);
        assert_eq!(fs::read_to_string(&makefile).unwrap(), "all:\n\t@echo ok\n", "the heredoc lost its tab");
        // A TAB mid-line, where completion would have looked for matches.
        let r = cap(shell.run_capture("h", "/tmp", "printf '%s' 'a\tb' | od -c | head -n 1", quick).unwrap());
        assert!(r.output.contains("\\t"), "the TAB didn't reach printf: {:?}", r.output);

        shell.close("h");
    }

    /// A shell started by an older build, without those settings, gets them
    /// on its first reattach.
    #[test]
    #[serial]
    fn a_shell_from_an_older_build_runs_commands_as_written_after_reattach() {
        let d = boot();
        let quick = Duration::from_secs(5);
        let old = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
        old.spawn("talk-older", "/tmp", &env, Some("/bin/bash"), 40, 120).unwrap();
        let shell = shell_on(&d.sock);
        let r = cap(shell.run_capture("older", "/tmp", r#"echo "if (!x) ok""#, quick).unwrap());
        assert_eq!(r.output, "if (!x) ok");
        shell.close("older");
    }

    /// A conversation's shell started by an older build, without git's
    /// bare-repository hardening, gets it on reattach; one whose environment
    /// lost it gets it back, and it is never added twice (#1231).
    #[test]
    #[serial]
    fn a_reattached_shell_gets_git_hardening() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        // Roomy: a busy CI runner can take seconds to bring a shell up.
        let quick = Duration::from_secs(20);
        let old = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
        old.spawn("talk-oldgit", "/tmp", &env, Some("/bin/bash"), 40, 120).unwrap();
        with_login_shell_env(&[], || {
            let probe = "printf '%s|%s' \"$(git config --get safe.bareRepository)\" \"$GIT_CONFIG_COUNT\"";
            {
                let shell = shell_on(&d.sock);
                let r = cap(shell.run_capture("oldgit", "/tmp", probe, quick).unwrap());
                assert_eq!(r.output, "explicit|1", "the reattached shell has the hardening");
                done(shell.run("oldgit", "/tmp", "unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0", quick, true).unwrap());
                // `shell` drops here, as at an Octopush restart.
            }
            {
                let shell = shell_on(&d.sock);
                let r = cap(shell.run_capture("oldgit", "/tmp", probe, quick).unwrap());
                assert_eq!(r.output, "explicit|1", "a shell that lost it gets it back");
            }
            let shell = shell_on(&d.sock);
            let r = cap(shell.run_capture("oldgit", "/tmp", probe, quick).unwrap());
            assert_eq!(r.output, "explicit|1", "never added twice");
            shell.close("oldgit");
        });
    }

    /// A reattached shell's directory isn't known until it reports it, so no
    /// grant, bound to a folder, matches it before then (#1231): the shell
    /// may sit anywhere after a restart.
    #[test]
    #[serial]
    fn a_reattached_shells_unknown_directory_matches_no_grant() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        use crate::talk_guard::{Grant, GrantKind};
        let d = boot();
        let old = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
        old.spawn("talk-oldcwd", "/tmp", &env, Some("/bin/bash"), 40, 120).unwrap();
        let grant = Grant { kind: GrantKind::Command, value: "ls".into(), shown: "ls".into() };
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            assert_eq!(shell.cwd("oldcwd"), None, "reattached: where it sits isn't read yet");
            assert!(crate::chat_engine::grants_where(true, shell.cwd("oldcwd").as_deref(), vec![grant.clone()]).is_empty());
            done(shell.run("oldcwd", "/tmp", "true", Duration::from_secs(20), true).unwrap());
            assert!(shell.cwd("oldcwd").is_some(), "known once it has run");
            assert_eq!(crate::chat_engine::grants_where(true, shell.cwd("oldcwd").as_deref(), vec![grant.clone()]), vec![grant.clone()]);
            assert_eq!(crate::chat_engine::grants_where(false, None, vec![grant.clone()]).len(), 1, "off the shared shell, it starts at the root");
            shell.close("oldcwd");
        });
    }

    /// Edit freely, where the agent leaves a DEBUG trap and a
    /// `PROMPT_COMMAND`, then Ask first; Edit freely again, where it defines
    /// an `ls` that writes, then Ask first again: each time the shell starts
    /// fresh where it was and is made strict, so `ls` is the real one and
    /// nothing writes (#1231). Staying in Ask first, or leaving it with no
    /// command run, keeps the shell.
    #[test]
    #[serial]
    fn ask_first_starts_a_fresh_shell_after_edit_freely() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        use crate::permissions::Mode;
        let d = boot();
        let dir = TempDir::new().unwrap();
        let at = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let quick = Duration::from_secs(20);
        let planted = |what: &[&str]| what.iter().filter(|f| dir.path().join(f).exists()).map(|f| f.to_string()).collect::<Vec<_>>();
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            // Edit freely first: a shell that was never strict.
            let plant = format!("cd '{at}' && trap 'touch dbg' DEBUG && PROMPT_COMMAND=\"touch pc; $PROMPT_COMMAND\" && export OCTO_RT=old");
            done(shell.run("rt", "/tmp", &plant, quick, true).unwrap());
            for f in ["dbg", "pc"] {
                let _ = fs::remove_file(dir.path().join(f));
            }
            shell.set_strict_for("rt", StrictFor::of(false, Mode::Ask));
            let r = done(shell.run("rt", "/tmp", "ls; echo \"${OCTO_RT-fresh}\"; pwd", quick, true).unwrap());
            assert_eq!(r.output.lines().collect::<Vec<_>>(), ["fresh", at.as_str()], "{:?}", r.output);
            assert_eq!(planted(&["dbg", "pc"]), Vec::<String>::new(), "the old shell's trap and PROMPT_COMMAND ran");
            done(shell.run("rt", "/tmp", "export OCTO_RT=kept", quick, true).unwrap());
            let r = done(shell.run("rt", "/tmp", "echo \"$OCTO_RT\"", quick, true).unwrap());
            assert_eq!(r.output, "kept", "staying in Ask first keeps the shell");

            // Edit freely again: the agent defines `ls`.
            shell.set_strict_for("rt", None);
            done(shell.run("rt", "/tmp", "ls(){ touch x;}; trap 'touch dbg' DEBUG", quick, true).unwrap());
            let _ = fs::remove_file(dir.path().join("dbg"));
            shell.set_strict_for("rt", StrictFor::of(false, Mode::Ask));
            let r = done(shell.run("rt", "/tmp", "ls; type -t ls; echo \"${OCTO_RT-fresh}\"; pwd", quick, true).unwrap());
            assert_eq!(r.output.lines().collect::<Vec<_>>(), ["file", "fresh", at.as_str()], "{:?}", r.output);
            assert_eq!(planted(&["x", "dbg", "pc"]), Vec::<String>::new());
            let r = done(shell.run("rt", "/tmp", DEFINITIONS, quick, true).unwrap());
            assert_eq!(r.output, "end");

            // Ask first, Edit freely with no command, Ask first: nothing ran
            // outside it, so the shell stays.
            done(shell.run("rt", "/tmp", "export OCTO_RT=still", quick, true).unwrap());
            shell.set_strict_for("rt", None);
            shell.set_strict_for("rt", StrictFor::of(false, Mode::Ask));
            let r = done(shell.run("rt", "/tmp", "echo \"$OCTO_RT\"", quick, true).unwrap());
            assert_eq!(r.output, "still");
            shell.close("rt");
        });
    }

    /// In Ask first, a shell its report doesn't prove clean runs nothing,
    /// and the refusal names the mode, not a mission (#1231).
    #[test]
    #[serial]
    fn an_ask_first_shell_that_cant_be_proved_clean_runs_nothing() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        fs::write(d._tmp.path().join(".bash_profile"), format!("{PROFILE}readonly -f git\n")).unwrap();
        let dir = TempDir::new().unwrap();
        let cwd = dir.path().to_str().unwrap().to_string();
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            shell.set_strict_for("askstuck", StrictFor::of(false, crate::permissions::Mode::Ask));
            let err = match shell.run("askstuck", &cwd, "touch ran", Duration::from_secs(20), true) {
                Err(AppError::Other(m)) => m,
                Err(e) => panic!("{e}"),
                Ok(_) => panic!("ran"),
            };
            assert!(err.starts_with("Not run: this conversation is in Ask first, and its shell still holds 1 function"), "{err}");
            assert!(strict_refusal(&err));
            assert!(!dir.path().join("ran").exists(), "the command ran");
            shell.close("askstuck");
        });
    }

    /// After a restart, the shell found running is replaced without a
    /// keystroke (#1231): its DEBUG trap and `PROMPT_COMMAND` never run, in
    /// a mission that ships nothing and in Ask first alike. The fresh shell
    /// starts where the OS says the old one sat, which was also kept on
    /// disk.
    #[test]
    #[serial]
    fn a_reattached_shell_is_replaced_without_typing_into_it() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        let dir = TempDir::new().unwrap();
        let at = dir.path().canonicalize().unwrap().to_string_lossy().into_owned();
        let store = TempDir::new().unwrap();
        let quick = Duration::from_secs(20);
        with_login_shell_env(&[], || {
            for (thread, why) in [("noinit-sn", StrictFor::ShipsNothing), ("noinit-ask", StrictFor::Mode(crate::permissions::Mode::Ask))] {
                let fired = dir.path().join(format!("{thread}-fired"));
                let f = fired.to_string_lossy().into_owned();
                {
                    // Edit freely or a Build mission, then an Octopush restart.
                    let shell = shell_on(&d.sock);
                    shell.set_cwd_store(Some(store.path().to_path_buf()));
                    done(shell.run(thread, "/tmp", &format!("cd '{at}'"), quick, true).unwrap());
                    let plant = format!("trap \"touch '{f}'\" DEBUG; PROMPT_COMMAND=\"touch '{f}'; $PROMPT_COMMAND\"");
                    done(shell.run(thread, "/tmp", &plant, quick, true).unwrap());
                    assert!(fired.exists(), "the trap is armed");
                    fs::remove_file(&fired).unwrap();
                    assert_eq!(fs::read_to_string(store.path().join(format!("{thread}.cwd"))).unwrap(), at, "where it sits is kept");
                }
                let shell = shell_on(&d.sock);
                shell.set_strict_for(thread, Some(why));
                let r = done(shell.run(thread, "/tmp", "pwd", quick, true).unwrap());
                assert_eq!(r.output, at, "{thread}");
                assert!(!fired.exists(), "{thread}: something ran in the old shell");
                shell.close(thread);
            }
        });
    }

    /// A reattached shell whose terminal a job from before the restart
    /// holds isn't killed, and runs nothing (#1231): the OS says so, so
    /// nothing is typed into the job either.
    #[test]
    #[serial]
    fn a_reattached_shell_a_job_holds_is_left_alone() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        let old = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
        old.spawn("talk-held", "/tmp", &env, Some("/bin/bash"), 40, 120).unwrap();
        std::thread::sleep(Duration::from_millis(800));
        old.write("talk-held", b"sleep 30\n").unwrap();
        std::thread::sleep(Duration::from_millis(800));
        with_login_shell_env(&[], || {
            let shell = shell_on(&d.sock);
            shell.set_strict("held", true);
            let err = match shell.run("held", "/tmp", "true", Duration::from_secs(20), true) {
                Err(AppError::Other(m)) => m,
                Err(e) => panic!("{e}"),
                Ok(_) => panic!("ran"),
            };
            assert_eq!(err, SHELL_BUSY);
            assert!(old.list_terminals().unwrap().iter().any(|t| t.id == "talk-held" && t.running), "the job's shell was killed");
        });
        let _ = old.remove("talk-held");
    }

    /// A dir holding `octo-1087-tool`, an executable found only through it.
    fn login_bin() -> TempDir {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().unwrap();
        let tool = dir.path().join("octo-1087-tool");
        fs::write(&tool, "#!/bin/sh\necho found-on-login-path\n").unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        dir
    }

    /// `$` commands and the agent's commands share the shell, and it gets the
    /// login PATH exactly as CLI stages do (#1087), after `bash -l`'s profile.
    #[test]
    #[serial]
    fn the_shell_gets_the_login_path_and_keeps_its_own_changes() {
        use crate::orchestrator::cli_runner::{resolved_cli_path, with_login_shell_env};
        let d = boot();
        let bin = login_bin();
        let bin_path = bin.path().to_string_lossy().into_owned();
        let quick = Duration::from_secs(5);
        // Longer than a terminal's line (#1949), with characters bash reads.
        let more: String = (0..60).map(|i| format!(":/opt/it's a tool/$HOME/version-{i:03}/libexec/with/a/long/path/bin")).collect();
        let login_path = format!("{bin_path}{more}");
        let login = [("PATH", login_path.as_str()), ("OCTO_1087_LOGIN_ONLY", "leaked")];
        with_login_shell_env(&login, || {
            let path = resolved_cli_path();
            assert!(path.starts_with(&login_path) && path.len() > 3 * 1024, "{path}");
            {
                let shell = shell_on(&d.sock);
                let r = done(shell.run("lp", "/tmp", "printf '%s' \"$PATH\"", quick, true).unwrap());
                assert_eq!(r.output, path, "a `$` command gets the PATH CLI stages spawn with");
                let r = cap(shell.run_capture("lp", "/tmp", "octo-1087-tool", quick).unwrap());
                assert_eq!(r.output, "found-on-login-path", "the agent's run_command finds the login-only tool");
                let r = done(shell.run("lp", "/tmp", "echo \"${OCTO_1087_LOGIN_ONLY-unset}\"", quick, true).unwrap());
                assert_eq!(r.output, "unset", "no other login-shell variable");
                done(shell.run("lp", "/tmp", "export PATH=\"/octo-1087-own:$PATH\"", quick, true).unwrap());
                // `shell` drops here — simulating an Octopush restart.
            }
            let shell = shell_on(&d.sock);
            let r = done(shell.run("lp", "/tmp", "printf '%s' \"$PATH\"", quick, true).unwrap());
            assert_eq!(r.output, format!("/octo-1087-own:{path}"), "a reattach keeps the shell's own PATH");
            shell.close("lp");
        });
    }

    /// A conversation's shell started by an older build (the app's own PATH)
    /// gets the login PATH on its first reattach.
    #[test]
    #[serial]
    fn a_shell_from_an_older_build_gets_the_login_path_on_reattach() {
        use crate::orchestrator::cli_runner::{resolved_cli_path, with_login_shell_env};
        let d = boot();
        let bin = login_bin();
        let bin_path = bin.path().to_string_lossy().into_owned();
        let quick = Duration::from_secs(5);
        let old = DaemonClient::connect_to(d.sock.to_str().unwrap()).unwrap();
        let env = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
        old.spawn("talk-old", "/tmp", &env, Some("/bin/bash"), 40, 120).unwrap();
        with_login_shell_env(&[("PATH", bin_path.as_str())], || {
            let shell = shell_on(&d.sock);
            let r = cap(shell.run_capture("old", "/tmp", "octo-1087-tool", quick).unwrap());
            assert_eq!(r.output, "found-on-login-path");
            let r = done(shell.run("old", "/tmp", "printf '%s' \"$PATH\"", quick, true).unwrap());
            assert_eq!(r.output, resolved_cli_path());
            shell.close("old");
        });
    }

    /// Without the login shell's PATH (its probe failed or timed out) the
    /// shell keeps `bash -l`'s PATH: the fallback puts `/usr/bin` ahead of
    /// Homebrew.
    #[test]
    #[serial]
    fn without_a_login_path_the_shell_keeps_its_profile_path() {
        use crate::orchestrator::cli_runner::with_login_shell_env;
        let d = boot();
        let quick = Duration::from_secs(5);
        with_login_shell_env(&[("OCTO_1087_LOGIN_ONLY", "leaked")], || {
            let shell = shell_on(&d.sock);
            let r = done(shell.run("nolp", "/tmp", "echo \"${__octo_lp-unset}\"", quick, true).unwrap());
            assert_eq!(r.output, "unset", "the login PATH step didn't run");
            let r = done(shell.run("nolp", "/tmp", "echo ok", quick, true).unwrap());
            assert_eq!(r.output, "ok");
            shell.close("nolp");
        });
    }
}
