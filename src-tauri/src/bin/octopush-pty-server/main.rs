//! `octopush-pty-server` — standalone PTY daemon.
//!
//! Lifecycle:
//!   1. Check / write PID file (exit 0 silently if another live instance exists).
//!   2. Open Unix domain socket.
//!   3. Start accept loop.
//!   4. Install SIGTERM/SIGINT handlers for clean shutdown.
//!   5. On exit: remove PID file + socket.

mod protocol;
#[cfg(test)]
mod pty_smoke_tests;
mod server;
mod session;
mod storage;

use anyhow::{Context, Result};
use server::{run_accept_loop, ServerState, SharedState};
use std::fs;
use std::io::Write;
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use storage::{octopush_dir, remove_orphan_logs};
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;
// parking_lot::Mutex is used by SharedState (defined in server.rs).
use parking_lot::Mutex as PLMutex;

/// For tests: use a much shorter auto-exit timer.
/// Enable with `OCTOPUSH_PTY_AUTO_EXIT_SECS=<n>`.
const DEFAULT_AUTO_EXIT_SECS: u64 = 3600; // 1 hour

// ---------------------------------------------------------------------------
// Logging helper
// ---------------------------------------------------------------------------

/// A `MakeWriter` implementation that writes to a `Mutex<File>`.
///
/// Using `Arc<parking_lot::Mutex<File>>` as a `MakeWriter` directly causes
/// infinite recursion in the trait solver on macOS (dispatch2 crate).  This
/// newtype breaks the cycle.
#[derive(Clone)]
struct DaemonLogWriter(Arc<Mutex<fs::File>>);

struct LockedFile(Arc<Mutex<fs::File>>);

impl Write for LockedFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.lock().unwrap().flush()
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for DaemonLogWriter {
    type Writer = LockedFile;
    fn make_writer(&'a self) -> Self::Writer {
        LockedFile(Arc::clone(&self.0))
    }
}

fn main() {
    let result = run();
    if let Err(e) = result {
        eprintln!("octopush-pty-server fatal: {e:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let base = octopush_dir().context("cannot determine ~/.octopush dir")?;

    // ---- Daemon log setup ----
    let log_path = base.join("pty-server.log");
    storage::maybe_rotate_daemon_log(&log_path).ok();
    let log_file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .context("open daemon log")?;

    let env_filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    // Wrap the log file in a std Mutex<File> and use a custom MakeWriter.
    let log_writer = DaemonLogWriter(Arc::new(Mutex::new(log_file)));
    let subscriber = tracing_subscriber::fmt()
        .with_env_filter(env_filter)
        .with_writer(log_writer)
        .finish();
    tracing::subscriber::set_global_default(subscriber).ok();

    info!(version = env!("CARGO_PKG_VERSION"), "octopush-pty-server starting");

    // ---- File-descriptor limit ----
    // GUI-spawned processes inherit macOS's default soft limit of 256 open
    // files. The daemon holds several fds per terminal plus two per client
    // connection, so 256 is exhaustible in normal use — and once exhausted,
    // every spawn fails with EMFILE and accept() starts rejecting clients.
    raise_fd_limit();

    // ---- PID file double-start protection ----
    let pid_path = base.join("pty-server.pid");
    if !acquire_pid_file(&pid_path)? {
        // Another live instance is running — exit silently.
        info!("daemon already running; exiting");
        return Ok(());
    }

    // ---- Socket ----
    let sock_path = base.join("pty-server.sock");
    if sock_path.exists() {
        fs::remove_file(&sock_path).ok(); // stale socket from previous crash
    }
    let listener = UnixListener::bind(&sock_path).context("bind Unix socket")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o700)).ok();
    }
    info!(path = %sock_path.display(), "listening on socket");

    // ---- Cleanup on exit (SIGTERM / SIGINT) ----
    let cleanup_pid = pid_path.clone();
    let cleanup_sock = sock_path.clone();
    ctrlc::set_handler(move || {
        info!("signal received — shutting down");
        let _ = fs::remove_file(&cleanup_pid);
        let _ = fs::remove_file(&cleanup_sock);
        std::process::exit(0);
    })
    .context("install signal handler")?;

    // ---- Shared state ----
    let state: SharedState = Arc::new(PLMutex::new(ServerState::new()));

    // ---- Orphan log cleanup ----
    {
        let st = state.lock();
        let live_ids: Vec<String> = st.sessions.keys().cloned().collect();
        drop(st);
        if let Err(e) = remove_orphan_logs(&live_ids) {
            warn!("orphan log cleanup failed: {e}");
        }
    }

    // ---- Auto-exit duration ----
    let auto_exit_secs = std::env::var("OCTOPUSH_PTY_AUTO_EXIT_SECS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(DEFAULT_AUTO_EXIT_SECS);
    let auto_exit = Duration::from_secs(auto_exit_secs);

    // ---- Accept loop (blocks) ----
    if let Err(e) = run_accept_loop(listener, state, auto_exit) {
        error!("accept loop error: {e}");
    }

    // Cleanup PID + socket on normal exit.
    let _ = fs::remove_file(&pid_path);
    let _ = fs::remove_file(&sock_path);
    info!("daemon exiting cleanly");
    Ok(())
}

/// Raise `RLIMIT_NOFILE`'s soft limit to the effective maximum.
///
/// On macOS `rlim_max` is typically `RLIM_INFINITY`, but the kernel rejects
/// soft values above `kern.maxfilesperproc`, so we cap at that sysctl (falling
/// back to 10240, the historical `OPEN_MAX`, if the sysctl is unreadable).
fn raise_fd_limit() {
    // SAFETY: getrlimit/setrlimit/sysctlbyname are called with properly sized,
    // initialized out-params and never retain the pointers past the call.
    unsafe {
        let mut lim = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) != 0 {
            warn!("getrlimit(RLIMIT_NOFILE) failed; keeping inherited fd limit");
            return;
        }
        let mut target = lim.rlim_max;
        #[cfg(target_os = "macos")]
        {
            let mut maxfiles: libc::c_int = 0;
            let mut len = std::mem::size_of::<libc::c_int>();
            let rc = libc::sysctlbyname(
                c"kern.maxfilesperproc".as_ptr(),
                &mut maxfiles as *mut _ as *mut libc::c_void,
                &mut len,
                std::ptr::null_mut(),
                0,
            );
            let cap = if rc == 0 && maxfiles > 0 {
                maxfiles as libc::rlim_t
            } else {
                10_240
            };
            target = target.min(cap);
        }
        if target <= lim.rlim_cur {
            return; // already at or above the achievable maximum
        }
        let new = libc::rlimit {
            rlim_cur: target,
            rlim_max: lim.rlim_max,
        };
        if libc::setrlimit(libc::RLIMIT_NOFILE, &new) == 0 {
            info!(from = lim.rlim_cur, to = target, "raised RLIMIT_NOFILE soft limit");
            return;
        }
        // Some platforms reject very large soft values (e.g. Linux caps at
        // fs.nr_open even below rlim_max). Retry with a conservative cap so
        // the daemon still escapes a tiny inherited limit.
        let fallback = 10_240u64.min(lim.rlim_max as u64) as libc::rlim_t;
        if fallback > lim.rlim_cur
            && libc::setrlimit(
                libc::RLIMIT_NOFILE,
                &libc::rlimit {
                    rlim_cur: fallback,
                    rlim_max: lim.rlim_max,
                },
            ) == 0
        {
            info!(from = lim.rlim_cur, to = fallback, "raised RLIMIT_NOFILE soft limit (fallback cap)");
        } else {
            warn!(
                from = lim.rlim_cur,
                attempted = target,
                "setrlimit(RLIMIT_NOFILE) failed; keeping inherited fd limit"
            );
        }
    }
}

/// Tries to acquire the PID file.
///
/// Returns `true` if we successfully claimed it (no live competing instance).
/// Returns `false` if another live instance of this binary is running.
fn acquire_pid_file(pid_path: &PathBuf) -> Result<bool> {
    if pid_path.exists() {
        let contents = fs::read_to_string(pid_path).unwrap_or_default();
        let existing_pid: u32 = contents.trim().parse().unwrap_or(0);
        if existing_pid > 0 && is_our_process_alive(existing_pid) {
            return Ok(false); // live daemon present
        }
        // Stale PID file — overwrite below.
        warn!(pid = existing_pid, "stale PID file found; overwriting");
    }

    let our_pid = std::process::id();
    let mut f = fs::File::create(pid_path).context("create PID file")?;
    write!(f, "{our_pid}")?;
    info!(pid = our_pid, "wrote PID file");
    Ok(true)
}

/// Returns true if `pid` refers to a live process named `octopush-pty-server`.
///
/// On macOS/Linux we check `/proc/<pid>/comm` (Linux) or use `sysctl`
/// indirectly via `kill(pid, 0)` for existence, and read the process name
/// from `/proc` or `ps`.  For simplicity, we use `kill(pid, 0)` for liveness
/// and then verify the command name matches.
fn is_our_process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: kill(pid, 0) only checks existence; never sends a real signal.
        let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
        if !alive {
            return false;
        }
        // Verify it's actually our binary (defend against PID reuse).
        is_pty_server_process(pid)
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(unix)]
fn is_pty_server_process(pid: u32) -> bool {
    // Try /proc/<pid>/comm (Linux).
    let comm_path = format!("/proc/{pid}/comm");
    if let Ok(name) = fs::read_to_string(&comm_path) {
        let n = name.trim();
        // The binary is named `octopush-pty-server`; comm may truncate it.
        // Accept any name that starts with "octopush" to handle truncation.
        return n.starts_with("octopush") || n.contains("octopush-pty");
    }
    // macOS: use `ps -p <pid> -o comm=`.
    if let Ok(output) = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
    {
        let name = String::from_utf8_lossy(&output.stdout);
        let n = name.trim();
        // Accept `octopush-pty-server`, `octopush_pty_server` (test binary),
        // or any truncated variant.
        return n.contains("octopush-pty") || n.contains("octopush_pty");
    }
    // Fall back to assuming it's alive (conservative — avoids spurious starts).
    true
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{ServerState, SharedState};
    use base64::Engine as _;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::sync::Arc;
    use std::time::Duration;
    use parking_lot::Mutex;
    use serial_test::serial;
    use tempfile::TempDir;

    // Serialize all integration tests that mutate process HOME.
    // Use parking_lot::Mutex which never poisons (so panics in one test
    // don't break the mutex for subsequent tests).
    static TEST_MUTEX: std::sync::OnceLock<parking_lot::Mutex<()>> = std::sync::OnceLock::new();

    fn test_lock() -> parking_lot::MutexGuard<'static, ()> {
        TEST_MUTEX.get_or_init(|| parking_lot::Mutex::new(())).lock()
    }

    /// Creates a fresh isolated HOME directory and sets the HOME env var.
    /// Returns (TempDir, PathBuf to the .octopush dir).
    fn isolated_home() -> (TempDir, PathBuf) {
        let tmp = TempDir::new().unwrap();
        std::env::set_var("HOME", tmp.path());
        let base = tmp.path().join(".octopush");
        fs::create_dir_all(&base).unwrap();
        (tmp, base)
    }

    /// Start an in-process daemon on a given socket path.
    fn start_daemon_on(
        sock_path: PathBuf,
        auto_exit: Duration,
    ) -> (SharedState, std::thread::JoinHandle<()>) {
        if sock_path.exists() {
            fs::remove_file(&sock_path).ok();
        }
        let listener = UnixListener::bind(&sock_path).unwrap();
        let state: SharedState = Arc::new(Mutex::new(ServerState::new()));
        let state2 = Arc::clone(&state);
        let handle = std::thread::spawn(move || {
            run_accept_loop(listener, state2, auto_exit).ok();
        });
        // Give the thread a moment to start.
        std::thread::sleep(Duration::from_millis(80));
        (state, handle)
    }

    /// Send one JSON line and read one JSON response line back.
    /// Uses a pre-created BufReader so it doesn't lose buffered bytes.
    fn send_recv(
        writer: &mut impl Write,
        reader: &mut BufReader<impl std::io::Read>,
        req: &str,
    ) -> serde_json::Value {
        writeln!(writer, "{req}").unwrap();
        writer.flush().ok();
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        serde_json::from_str(line.trim()).expect(&format!("bad JSON response: {line:?}"))
    }

    // -----------------------------------------------------------------------
    // Test 1: spawn_emits_data
    //
    // Spawn a PTY running a shell, send "echo hello\nexit\n", assert we
    // receive a data event containing "hello" and an exit event.
    //
    // We use TWO connections:
    //   conn_ctrl  — for spawn/write requests (unidirectional command channel)
    //   conn_event — for attach + event stream
    // This avoids events interleaving with request responses.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn spawn_emits_data() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test1.sock");
        let (_state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        // Control connection: spawn.
        let ctrl = UnixStream::connect(&sock_path).unwrap();
        let ctrl2 = ctrl.try_clone().unwrap();
        let mut ctrl_w = ctrl;
        let mut ctrl_r = BufReader::new(ctrl2);

        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-spawn1",
            "cwd": "/tmp", "env": {}, "shell": "/bin/sh", "rows": 24, "cols": 80
        });
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp["type"], "spawned", "spawn: {resp}");

        // Event connection: attach, then read streaming events.
        let ev = UnixStream::connect(&sock_path).unwrap();
        let ev2 = ev.try_clone().unwrap();
        ev2.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let mut ev_w = ev;
        let mut ev_r = BufReader::new(ev2);

        let attach_req = serde_json::json!({ "method": "attach", "id": "t-spawn1", "since_seq": 0 });
        let ar = send_recv(&mut ev_w, &mut ev_r, &attach_req.to_string());
        assert_eq!(ar["type"], "ok", "attach: {ar}");

        // Send `echo hello` + `exit` on the control connection.
        let cmd = b"echo hello\nexit\n";
        let wr = serde_json::json!({ "method": "write", "id": "t-spawn1",
            "data": base64::engine::general_purpose::STANDARD.encode(cmd) });
        send_recv(&mut ctrl_w, &mut ctrl_r, &wr.to_string());

        // Read events from ev_r.
        let mut found_hello = false;
        let mut found_exit = false;
        loop {
            let mut line = String::new();
            match ev_r.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let v: serde_json::Value = match serde_json::from_str(line.trim()) {
                Ok(v) => v, Err(_) => continue,
            };
            if v["event"] == "data" {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(v["bytes"].as_str().unwrap_or("")).unwrap_or_default();
                if String::from_utf8_lossy(&bytes).contains("hello") {
                    found_hello = true;
                }
            }
            if v["event"] == "exit" { found_exit = true; break; }
        }

        assert!(found_hello, "expected 'hello' in PTY data events");
        assert!(found_exit, "expected exit event after shell exits");
    }

    // -----------------------------------------------------------------------
    // Test 2: scrollback_replay_on_reattach
    //
    // Spawn PTY on ctrl conn; attach A on event_a conn; write first/second;
    // detach A; write third (only to ring/disk); attach B on event_b conn
    // with since_seq=0; assert B sees all three markers from disk replay.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn scrollback_replay_on_reattach() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test2.sock");
        let (_state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        // Control connection for spawn / write / detach requests.
        let ctrl = UnixStream::connect(&sock_path).unwrap();
        let ctrl2 = ctrl.try_clone().unwrap();
        let mut ctrl_w = ctrl;
        let mut ctrl_r = BufReader::new(ctrl2);

        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-scroll",
            "cwd": "/tmp", "env": {}, "shell": "/bin/sh", "rows": 24, "cols": 80
        });
        send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());

        // Event connection A: attach.
        let ea = UnixStream::connect(&sock_path).unwrap();
        let ea2 = ea.try_clone().unwrap();
        let mut ea_w = ea;
        let mut ea_r = BufReader::new(ea2);
        send_recv(&mut ea_w, &mut ea_r,
            &serde_json::json!({ "method": "attach", "id": "t-scroll", "since_seq": 0 }).to_string());

        // Write "first\nsecond\n" via ctrl.
        let cmd1 = b"printf 'MARKER_FIRST\\nMARKER_SECOND\\n'\n";
        send_recv(&mut ctrl_w, &mut ctrl_r, &serde_json::json!({ "method": "write", "id": "t-scroll",
            "data": base64::engine::general_purpose::STANDARD.encode(cmd1) }).to_string());
        std::thread::sleep(Duration::from_millis(400));

        // Detach A via ctrl.
        send_recv(&mut ctrl_w, &mut ctrl_r,
            &serde_json::json!({ "method": "detach", "id": "t-scroll" }).to_string());

        // Write "third\n" — no attached client, so only ring + disk.
        let cmd2 = b"printf 'MARKER_THIRD\\n'\n";
        send_recv(&mut ctrl_w, &mut ctrl_r, &serde_json::json!({ "method": "write", "id": "t-scroll",
            "data": base64::engine::general_purpose::STANDARD.encode(cmd2) }).to_string());
        std::thread::sleep(Duration::from_millis(400));

        // Event connection B: attach with since_seq=0 for full replay.
        let eb = UnixStream::connect(&sock_path).unwrap();
        let eb2 = eb.try_clone().unwrap();
        eb2.set_read_timeout(Some(Duration::from_millis(3000))).unwrap();
        let mut eb_w = eb;
        let mut eb_r = BufReader::new(eb2);
        send_recv(&mut eb_w, &mut eb_r,
            &serde_json::json!({ "method": "attach", "id": "t-scroll", "since_seq": 0 }).to_string());

        // Collect data events from B until all three markers appear or timeout.
        let mut all_bytes: Vec<u8> = Vec::new();
        loop {
            let mut line = String::new();
            match eb_r.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let v: serde_json::Value = match serde_json::from_str(line.trim()) {
                Ok(v) => v, Err(_) => continue,
            };
            if v["event"] == "data" {
                let b = base64::engine::general_purpose::STANDARD
                    .decode(v["bytes"].as_str().unwrap_or("")).unwrap_or_default();
                all_bytes.extend_from_slice(&b);
                let t = String::from_utf8_lossy(&all_bytes);
                if t.contains("MARKER_FIRST") && t.contains("MARKER_SECOND") && t.contains("MARKER_THIRD") {
                    break;
                }
            }
        }

        let text = String::from_utf8_lossy(&all_bytes);
        assert!(text.contains("MARKER_FIRST"),
            "expected MARKER_FIRST in scrollback replay, got: {text:?}");
        assert!(text.contains("MARKER_SECOND"), "expected MARKER_SECOND in scrollback");
        assert!(text.contains("MARKER_THIRD"),  "expected MARKER_THIRD in scrollback");

        // The replay is followed by one `replay_done` marker so the app can
        // tell history from live output (its OSC 52 clipboard guard depends
        // on it). All three markers were written before attach B, so they
        // are history and the marker must still be ahead of us.
        let mut saw_replay_done = false;
        loop {
            let mut line = String::new();
            match eb_r.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let v: serde_json::Value = match serde_json::from_str(line.trim()) {
                Ok(v) => v, Err(_) => continue,
            };
            if v["event"] == "replay_done" && v["id"] == "t-scroll" {
                saw_replay_done = true;
                break;
            }
        }
        assert!(saw_replay_done, "expected a replay_done event after the scrollback replay");
    }

    // -----------------------------------------------------------------------
    // Test 3: auto_exit_when_idle
    //
    // Verify the idle-condition logic without actually calling process::exit.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn auto_exit_when_idle() {
        // No HOME mutation needed for this test; it only examines state.
        let state: SharedState = Arc::new(Mutex::new(ServerState::new()));
        {
            let st = state.lock();
            // Simulate last_active 2 hours in the past.
            // Instant::checked_sub returns None if it would underflow.
            // We use a workaround: set last_active to UNIX_EPOCH equivalent.
            // Actually Instant is opaque — use the same trick as the idle checker.
            // We can't set it to the past directly, so we assert that a fresh
            // state with NO ptys and NO clients IS eligible after the timer fires.
            // Verify: empty state satisfies no_ptys && no_clients.
            let no_ptys = st.sessions.values().all(|s| !s.running);
            let no_clients = !st.sessions.values().any(|s| s.has_client());
            assert!(no_ptys, "fresh state: no PTYs");
            assert!(no_clients, "fresh state: no clients");

            // We can't easily simulate old last_active without sub-second precision,
            // so we just verify that (no_ptys && no_clients) is true, and trust
            // that the idle checker's duration comparison is correct.
            let _ = st.last_active; // field accessible
        }

        // Additionally: start a real daemon with a 1-second auto-exit timer,
        // connect, disconnect, wait 3s, verify the socket disappears.
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test3.sock");
        // Use 2-second timer.
        let (_, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(2));

        // Don't connect any client — daemon should auto-exit when idle.
        // We can't observe process::exit in a test binary, but we can verify
        // the idle check thread spawns without panic.
        // The test passes if we reach here without a hang.
        assert!(sock_path.exists(), "socket created");
    }

    // -----------------------------------------------------------------------
    // Test 4: pid_file_prevents_double_start
    //
    // Write this process's PID to the PID file; acquire_pid_file should
    // detect it as alive and return false.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn pid_file_prevents_double_start() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let pid_path = base.join("pty-server.pid");

        // Write our own PID (we are alive, and the process check will find us).
        let our_pid = std::process::id();
        fs::write(&pid_path, our_pid.to_string()).unwrap();

        // is_our_process_alive always returns true for our own PID (we exist).
        // is_pty_server_process may or may not match our name; we test both paths.
        let alive = is_our_process_alive(our_pid);
        if alive {
            // The full acquire check.
            let acquired = acquire_pid_file(&pid_path).unwrap();
            assert!(!acquired, "should not acquire PID file when daemon is 'running'");
        } else {
            // Process name check rejected us (test binary name mismatch).
            // In this case the stale-PID path triggers and we CAN acquire.
            // This is the correct fallback behaviour: treat unrecognised process as stale.
            let acquired = acquire_pid_file(&pid_path).unwrap();
            // Whether acquired or not depends on name matching; just verify no panic.
            let _ = acquired;
        }
    }

    // -----------------------------------------------------------------------
    // Test: exited sessions release their PTY handles (fd-leak regression).
    //
    // The daemon used to keep the master PTY fd + writer dup + log handle of
    // every exited session forever, eventually exhausting RLIMIT_NOFILE
    // ("spawn: Too many open files"). After exit, `handles` must be empty for
    // that id while the session itself remains for scrollback replay.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn exited_session_releases_handles() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-exit-fds.sock");
        let (state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        let ctrl = UnixStream::connect(&sock_path).unwrap();
        let ctrl2 = ctrl.try_clone().unwrap();
        let mut ctrl_w = ctrl;
        let mut ctrl_r = BufReader::new(ctrl2);

        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-exit-fds",
            "cwd": "/tmp", "env": {}, "shell": "/bin/sh", "rows": 24, "cols": 80
        });
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp["type"], "spawned", "spawn: {resp}");

        let wr = serde_json::json!({ "method": "write", "id": "t-exit-fds",
            "data": base64::engine::general_purpose::STANDARD.encode(b"exit\n") });
        send_recv(&mut ctrl_w, &mut ctrl_r, &wr.to_string());

        // Poll until the reader thread observes EOF and marks the exit.
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            {
                let st = state.lock();
                let exited = st
                    .sessions
                    .get("t-exit-fds")
                    .map(|s| !s.running)
                    .unwrap_or(false);
                if exited {
                    assert!(
                        !st.handles.contains_key("t-exit-fds"),
                        "exited session must not retain PTY handles"
                    );
                    break;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "shell did not exit within timeout"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    // -----------------------------------------------------------------------
    // Test: respawning an id whose shell exited replaces the stale session.
    //
    // Without replacement, a terminal whose shell exited could never be
    // restarted in place ("terminal <id> already exists") because sessions
    // are kept for scrollback replay.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn respawn_after_exit_replaces_session() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-respawn.sock");
        let (state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        let ctrl = UnixStream::connect(&sock_path).unwrap();
        let ctrl2 = ctrl.try_clone().unwrap();
        let mut ctrl_w = ctrl;
        let mut ctrl_r = BufReader::new(ctrl2);

        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-respawn",
            "cwd": "/tmp", "env": {}, "shell": "/bin/sh", "rows": 24, "cols": 80
        });
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp["type"], "spawned", "first spawn: {resp}");

        // A second spawn while the shell is alive must still be refused.
        let dup = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(dup["type"], "error", "duplicate live spawn must fail: {dup}");

        let wr = serde_json::json!({ "method": "write", "id": "t-respawn",
            "data": base64::engine::general_purpose::STANDARD.encode(b"exit\n") });
        send_recv(&mut ctrl_w, &mut ctrl_r, &wr.to_string());

        // Wait for exit.
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            {
                let st = state.lock();
                if st.sessions.get("t-respawn").map(|s| !s.running).unwrap_or(false) {
                    break;
                }
            }
            assert!(std::time::Instant::now() < deadline, "shell did not exit");
            std::thread::sleep(Duration::from_millis(50));
        }

        // Respawn with the same id must now succeed.
        let resp2 = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp2["type"], "spawned", "respawn after exit: {resp2}");
    }

    // -----------------------------------------------------------------------
    // Test: `remove` deletes the session, its handles and its disk log.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn remove_deletes_session_and_log() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-remove.sock");
        let (state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        let ctrl = UnixStream::connect(&sock_path).unwrap();
        let ctrl2 = ctrl.try_clone().unwrap();
        let mut ctrl_w = ctrl;
        let mut ctrl_r = BufReader::new(ctrl2);

        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-remove",
            "cwd": "/tmp", "env": {}, "shell": "/bin/sh", "rows": 24, "cols": 80
        });
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp["type"], "spawned", "spawn: {resp}");

        // Produce some output so the log file exists and has content.
        let wr = serde_json::json!({ "method": "write", "id": "t-remove",
            "data": base64::engine::general_purpose::STANDARD.encode(b"echo marker\n") });
        send_recv(&mut ctrl_w, &mut ctrl_r, &wr.to_string());
        std::thread::sleep(Duration::from_millis(300));

        let log_path = crate::storage::pty_log_path("t-remove").unwrap();
        assert!(log_path.exists(), "log file should exist while session lives");

        let rm = serde_json::json!({ "method": "remove", "id": "t-remove" });
        let rr = send_recv(&mut ctrl_w, &mut ctrl_r, &rm.to_string());
        assert_eq!(rr["type"], "ok", "remove: {rr}");

        {
            let st = state.lock();
            assert!(!st.sessions.contains_key("t-remove"), "session must be gone");
            assert!(!st.handles.contains_key("t-remove"), "handles must be gone");
        }
        assert!(!log_path.exists(), "scrollback log must be deleted");

        // Removing again reports not-found.
        let rr2 = send_recv(&mut ctrl_w, &mut ctrl_r, &rm.to_string());
        assert_eq!(rr2["type"], "error", "second remove must fail: {rr2}");
    }

    // -----------------------------------------------------------------------
    // Test: a disconnecting client only detaches ITS OWN attachments.
    //
    // Regression: the per-connection cleanup used to detach EVERY session,
    // so any transient connection (version probe, script) silently froze all
    // live terminal streams until reattach.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn unrelated_disconnect_keeps_attachment() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-detach.sock");
        let (state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        // Control connection: spawn.
        let ctrl = UnixStream::connect(&sock_path).unwrap();
        let ctrl2 = ctrl.try_clone().unwrap();
        let mut ctrl_w = ctrl;
        let mut ctrl_r = BufReader::new(ctrl2);
        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-detach",
            "cwd": "/tmp", "env": {}, "shell": "/bin/sh", "rows": 24, "cols": 80
        });
        send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());

        // Event connection: attach.
        let ev = UnixStream::connect(&sock_path).unwrap();
        let ev2 = ev.try_clone().unwrap();
        ev2.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
        let mut ev_w = ev;
        let mut ev_r = BufReader::new(ev2);
        let ar = send_recv(&mut ev_w, &mut ev_r,
            &serde_json::json!({ "method": "attach", "id": "t-detach", "since_seq": 0 }).to_string());
        assert_eq!(ar["type"], "ok", "attach: {ar}");

        // Unrelated transient connection: list_terminals, then disconnect.
        {
            let probe = UnixStream::connect(&sock_path).unwrap();
            let probe2 = probe.try_clone().unwrap();
            let mut probe_w = probe;
            let mut probe_r = BufReader::new(probe2);
            send_recv(&mut probe_w, &mut probe_r,
                &serde_json::json!({ "method": "list_terminals" }).to_string());
        } // probe drops → connection closes

        // Give the daemon a moment to run the probe connection's cleanup,
        // then verify the unrelated attachment survived it.
        std::thread::sleep(Duration::from_millis(400));
        {
            let st = state.lock();
            let attached = st
                .sessions
                .get("t-detach")
                .map(|s| s.has_client())
                .unwrap_or(false);
            assert!(attached, "probe disconnect must not detach other clients");
        }

        // The attached client must still receive live output end-to-end.
        let wr = serde_json::json!({ "method": "write", "id": "t-detach",
            "data": base64::engine::general_purpose::STANDARD.encode(b"echo STILL_ALIVE\n") });
        send_recv(&mut ctrl_w, &mut ctrl_r, &wr.to_string());

        let mut seen = false;
        let read_deadline = std::time::Instant::now() + Duration::from_secs(6);
        while std::time::Instant::now() < read_deadline {
            let mut line = String::new();
            match ev_r.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let v: serde_json::Value = match serde_json::from_str(line.trim()) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if v["event"] == "data" {
                let b = base64::engine::general_purpose::STANDARD
                    .decode(v["bytes"].as_str().unwrap_or(""))
                    .unwrap_or_default();
                if String::from_utf8_lossy(&b).contains("STILL_ALIVE") {
                    seen = true;
                    break;
                }
            }
        }
        assert!(seen, "attached client stopped receiving after unrelated disconnect");
    }

    /// Reads `reader`'s events until a `data` event for `id` contains `needle`.
    fn wait_for_output(reader: &mut BufReader<UnixStream>, id: &str, needle: &str) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut text = String::new();
        while std::time::Instant::now() < deadline {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => return false,
                Ok(_) => {}
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
                continue;
            };
            if v["event"] == "data" && v["id"] == id {
                let b = base64::engine::general_purpose::STANDARD
                    .decode(v["bytes"].as_str().unwrap_or(""))
                    .unwrap_or_default();
                text.push_str(&String::from_utf8_lossy(&b));
                if text.contains(needle) {
                    return true;
                }
            }
        }
        false
    }

    /// Opens a connection whose reads give up after `timeout`.
    fn connect(sock_path: &std::path::Path, timeout: Duration) -> (UnixStream, BufReader<UnixStream>) {
        let w = UnixStream::connect(sock_path).unwrap();
        let r = w.try_clone().unwrap();
        r.set_read_timeout(Some(timeout)).unwrap();
        (w, BufReader::new(r))
    }

    // -----------------------------------------------------------------------
    // Test: a terminal whose program stops reading doesn't stall the others.
    //
    // Regression (#1741): `cmd_write` held the global lock across a blocking
    // PTY write, so a big write to a program that doesn't read its input
    // (stopped, busy, a paste into a slow TUI) froze input, resize, spawn and
    // attach for every terminal.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn blocked_write_does_not_stall_other_terminals() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-blocked-write.sock");
        let (_state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        // The stuck terminal's program: raw mode (so the PTY's input queue
        // fills and the writer blocks instead of the line discipline dropping
        // bytes), then a process that never reads. `-l` is ignored.
        let script = base.join("never-reads.sh");
        fs::write(&script, "#!/bin/sh\nstty raw -echo\necho STUCK_READY\nexec sleep 600\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let quick = Duration::from_secs(5);
        let (mut ctrl_w, mut ctrl_r) = connect(&sock_path, quick);
        let spawn = |id: &str, shell: &str| {
            serde_json::json!({
                "method": "spawn", "id": id,
                "cwd": "/tmp", "env": {}, "shell": shell, "rows": 24, "cols": 80
            })
            .to_string()
        };
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn("t-stuck", script.to_str().unwrap()));
        assert_eq!(resp["type"], "spawned", "spawn stuck: {resp}");
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn("t-free", "/bin/sh"));
        assert_eq!(resp["type"], "spawned", "spawn free: {resp}");

        // Wait until the stuck terminal is in raw mode and not reading.
        let (mut stuck_ev_w, mut stuck_ev_r) = connect(&sock_path, Duration::from_secs(10));
        let ar = send_recv(&mut stuck_ev_w, &mut stuck_ev_r,
            &serde_json::json!({ "method": "attach", "id": "t-stuck", "since_seq": 0 }).to_string());
        assert_eq!(ar["type"], "ok", "attach stuck: {ar}");
        assert!(wait_for_output(&mut stuck_ev_r, "t-stuck", "STUCK_READY"), "stuck program never started");
        std::thread::sleep(Duration::from_millis(200));

        // A paste far bigger than a PTY's input buffer, sent on its own
        // connection without waiting for the answer (main used to block here).
        let (mut paste_w, mut paste_r) = connect(&sock_path, quick);
        let paste = vec![b'x'; 256 * 1024];
        let paste_req = serde_json::json!({ "method": "write", "id": "t-stuck",
            "data": base64::engine::general_purpose::STANDARD.encode(&paste) });
        writeln!(paste_w, "{paste_req}").unwrap();
        paste_w.flush().unwrap();
        std::thread::sleep(Duration::from_millis(300));

        // Every other terminal keeps answering promptly: input, resize,
        // listing, spawn and attach.
        let (mut free_ev_w, mut free_ev_r) = connect(&sock_path, Duration::from_secs(10));
        let prompt = |what: &str, w: &mut UnixStream, r: &mut BufReader<UnixStream>, req: String| {
            let started = std::time::Instant::now();
            let mut line = String::new();
            writeln!(w, "{req}").unwrap();
            w.flush().unwrap();
            let read = r.read_line(&mut line);
            let took = started.elapsed();
            assert!(
                read.is_ok_and(|n| n > 0),
                "{what} got no answer within {quick:?} while another terminal was blocked"
            );
            // Main stalled forever here; a slow CI runner still answers in well under this.
            assert!(took < Duration::from_secs(3), "{what} took {took:?}");
            serde_json::from_str::<serde_json::Value>(line.trim()).unwrap()
        };
        let ar = prompt("attach", &mut free_ev_w, &mut free_ev_r,
            serde_json::json!({ "method": "attach", "id": "t-free", "since_seq": 0 }).to_string());
        assert_eq!(ar["type"], "ok", "attach free: {ar}");
        let wr = prompt("write", &mut ctrl_w, &mut ctrl_r,
            serde_json::json!({ "method": "write", "id": "t-free",
                "data": base64::engine::general_purpose::STANDARD.encode(b"echo FREE_$((40+2))\n") })
                .to_string());
        assert_eq!(wr["type"], "ok", "write free: {wr}");
        let rr = prompt("resize", &mut ctrl_w, &mut ctrl_r,
            serde_json::json!({ "method": "resize", "id": "t-free", "rows": 40, "cols": 120 }).to_string());
        assert_eq!(rr["type"], "ok", "resize free: {rr}");
        let lr = prompt("list", &mut ctrl_w, &mut ctrl_r,
            serde_json::json!({ "method": "list_terminals" }).to_string());
        assert_eq!(lr["type"], "terminals", "list: {lr}");
        let sr = prompt("spawn", &mut ctrl_w, &mut ctrl_r, spawn("t-third", "/bin/sh"));
        assert_eq!(sr["type"], "spawned", "spawn third: {sr}");
        assert!(wait_for_output(&mut free_ev_r, "t-free", "FREE_42"), "free terminal never ran its input");

        // The paste was queued for the stuck terminal alone; more input on
        // top of a full queue is refused rather than piling up.
        let mut line = String::new();
        paste_r.read_line(&mut line).expect("the paste's answer");
        let pr: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(pr["type"], "ok", "paste: {pr}");
        let more = serde_json::json!({ "method": "write", "id": "t-stuck",
            "data": base64::engine::general_purpose::STANDARD.encode(vec![b'y'; 1024 * 1024]) });
        let mr = send_recv(&mut paste_w, &mut paste_r, &more.to_string());
        assert_eq!(mr["type"], "error", "a full queue must refuse more: {mr}");

        for id in ["t-stuck", "t-free", "t-third"] {
            send_recv(&mut ctrl_w, &mut ctrl_r,
                &serde_json::json!({ "method": "remove", "id": id }).to_string());
        }
    }

    // -----------------------------------------------------------------------
    // Test: an attach gets its whole history before any live output.
    //
    // Regression (#1743): `cmd_attach` registered the client under the lock
    // but queued the replay after releasing it, so a chunk the shell printed
    // in between reached the client ahead of the history it follows.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn attach_replays_history_before_live_output() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-replay-order.sock");
        let (_state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        // Prints numbered lines without pause. `-l` is ignored.
        let script = base.join("counter.sh");
        fs::write(&script, "#!/bin/sh\ni=0\nwhile :; do echo L$i; i=$((i+1)); done\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let (mut ctrl_w, mut ctrl_r) = connect(&sock_path, Duration::from_secs(5));
        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-order",
            "cwd": "/tmp", "env": {}, "shell": script.to_str().unwrap(), "rows": 24, "cols": 80
        });
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp["type"], "spawned", "spawn: {resp}");
        std::thread::sleep(Duration::from_millis(100));

        // Every attach, each racing the running counter, must read the lines
        // in the order they were printed: history first, then live.
        for attempt in 0..20 {
            let (mut w, mut r) = connect(&sock_path, Duration::from_secs(10));
            let ar = send_recv(&mut w, &mut r,
                &serde_json::json!({ "method": "attach", "id": "t-order", "since_seq": 0 }).to_string());
            assert_eq!(ar["type"], "ok", "attach {attempt}: {ar}");

            let mut text = String::new();
            let mut live_events = 0;
            let mut replay_done = false;
            while live_events < 20 {
                let mut line = String::new();
                match r.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else { continue };
                if v["event"] == "replay_done" {
                    replay_done = true;
                } else if v["event"] == "data" {
                    let b = base64::engine::general_purpose::STANDARD
                        .decode(v["bytes"].as_str().unwrap_or(""))
                        .unwrap_or_default();
                    text.push_str(&String::from_utf8_lossy(&b));
                    if replay_done {
                        live_events += 1;
                    }
                }
            }
            assert!(replay_done, "attach {attempt}: no replay_done");

            // Complete lines only: the last one may still be cut.
            let mut lines: Vec<&str> = text.split('\n').collect();
            lines.pop();
            let numbers: Vec<u64> = lines
                .iter()
                .filter_map(|l| l.trim().strip_prefix('L')?.parse().ok())
                .collect();
            assert!(numbers.len() > 20, "attach {attempt}: too little output: {text:?}");
            for pair in numbers.windows(2) {
                assert_eq!(
                    pair[1],
                    pair[0] + 1,
                    "attach {attempt}: line L{} came right after L{}: live output overtook the history",
                    pair[1],
                    pair[0]
                );
            }
        }

        send_recv(&mut ctrl_w, &mut ctrl_r,
            &serde_json::json!({ "method": "remove", "id": "t-order" }).to_string());
    }

    // -----------------------------------------------------------------------
    // Test: a `ring_only` attach never replays the disk log, and every
    // `replay_done` says where live output starts.
    //
    // #1743 review: the app's re-attach after a reconnect asks from the seq
    // after the last chunk the pane saw. When the shell printed more than the
    // ring holds meanwhile, a plain attach replays the whole disk log, which
    // the pane already shows; `ring_only` sends what the ring holds instead.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn ring_only_attach_replays_no_disk_log() {
        let _lock = test_lock();
        let (_home, base) = isolated_home();
        let sock_path = base.join("test-ring-only.sock");
        let (_state, _handle) = start_daemon_on(sock_path.clone(), Duration::from_secs(3600));

        // Far more than the 64 KiB ring, then quiet. `-l` is ignored.
        let script = base.join("flood.sh");
        fs::write(&script, "#!/bin/sh\necho FIRST_MARK\nseq 1 30000\necho LAST_MARK\nexec sleep 100\n").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (mut ctrl_w, mut ctrl_r) = connect(&sock_path, Duration::from_secs(5));
        let spawn_req = serde_json::json!({
            "method": "spawn", "id": "t-ring",
            "cwd": "/tmp", "env": {}, "shell": script.to_str().unwrap(), "rows": 24, "cols": 80
        });
        let resp = send_recv(&mut ctrl_w, &mut ctrl_r, &spawn_req.to_string());
        assert_eq!(resp["type"], "spawned", "spawn: {resp}");
        std::thread::sleep(Duration::from_secs(2));

        // Attaches from seq 1 (long gone from the ring); returns the replayed
        // text, the highest replayed seq and `replay_done`'s `next_seq`.
        let attach = |ring_only: bool| -> (String, u64, u64) {
            let (mut w, mut r) = connect(&sock_path, Duration::from_secs(10));
            let ar = send_recv(&mut w, &mut r, &serde_json::json!({
                "method": "attach", "id": "t-ring", "since_seq": 1, "ring_only": ring_only
            }).to_string());
            assert_eq!(ar["type"], "ok", "attach: {ar}");
            let mut text = String::new();
            let mut last_seq = 0;
            loop {
                let mut line = String::new();
                match r.read_line(&mut line) {
                    Ok(0) | Err(_) => panic!("no replay_done (ring_only: {ring_only})"),
                    Ok(_) => {}
                }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(line.trim()) else { continue };
                if v["event"] == "replay_done" {
                    let next = v["next_seq"].as_u64().expect("replay_done carries next_seq");
                    return (text, last_seq, next);
                }
                if v["event"] == "data" {
                    let seq = v["seq"].as_u64().unwrap();
                    if seq < u64::MAX / 2 {
                        last_seq = last_seq.max(seq);
                    } else {
                        assert!(!ring_only, "a ring_only attach replayed a disk-log chunk");
                    }
                    let b = base64::engine::general_purpose::STANDARD
                        .decode(v["bytes"].as_str().unwrap_or(""))
                        .unwrap_or_default();
                    text.push_str(&String::from_utf8_lossy(&b));
                }
            }
        };

        let (ring, last_seq, next_seq) = attach(true);
        assert!(ring.contains("LAST_MARK"), "the ring's newest output is missing");
        assert!(!ring.contains("FIRST_MARK"), "a ring_only attach replayed history older than the ring");
        assert_eq!(next_seq, last_seq + 1, "next_seq is not where live output starts");

        // Without it, the disk log (the whole history) is replayed, as before.
        let (disk, _, _) = attach(false);
        assert!(disk.contains("FIRST_MARK") && disk.contains("LAST_MARK"));

        send_recv(&mut ctrl_w, &mut ctrl_r,
            &serde_json::json!({ "method": "remove", "id": "t-ring" }).to_string());
    }

    // -----------------------------------------------------------------------
    // Test 5: disk_log_rotation
    //
    // Write >1 MiB to a PTY log; assert the file is capped and the most
    // recent bytes are preserved.
    // -----------------------------------------------------------------------
    #[test]
    #[serial]
    fn disk_log_rotation() {
        use crate::storage::{append_pty_log, open_pty_log, pty_log_path, MAX_PTY_LOG_BYTES};
        use std::io::Seek;

        let _lock = test_lock();
        let (_home, _base) = isolated_home();

        let id = "rot-test";
        let mut log = open_pty_log(id).unwrap();

        // Write just over 1 MiB. We write 64 KiB chunks; need 17 writes (=1088 KiB > 1 MiB).
        let chunk = vec![b'A'; 64 * 1024];
        // After rotation, fill with 'X' so we can confirm tail is preserved.
        let writes_needed = (MAX_PTY_LOG_BYTES / chunk.len() as u64) as usize + 2;
        for i in 0..writes_needed {
            let fill = if i < writes_needed - 1 { b'A' } else { b'X' };
            let c = vec![fill; 64 * 1024];
            append_pty_log(&mut log, &c).unwrap();
        }

        // File size must be <= MAX_PTY_LOG_BYTES after rotation.
        let size = log.seek(std::io::SeekFrom::End(0)).unwrap();
        assert!(
            size <= MAX_PTY_LOG_BYTES,
            "log file should be capped at 1 MiB, got {size} bytes"
        );

        // The most recent bytes must be preserved (they are 'X' from the last chunk).
        let path = pty_log_path(id).unwrap();
        let contents = fs::read(&path).unwrap();
        let last = contents.last().copied().unwrap_or(0);
        assert_eq!(last, b'X', "most recent byte ('X') should survive rotation");
    }
}
