//! Workspace ports (#1219) — each workspace owns a block of local ports, so
//! a dev server that reads `OCTOPUSH_PORT` doesn't fight another workspace's.
//!
//! A block is [`BLOCK_SIZE`] ports from a fixed range ([`RANGE_START`] up to
//! [`RANGE_END`], below macOS's ephemeral ports). It is allocated the first
//! time a workspace needs one (a Run terminal, the Talk shell, the header
//! showing it) and stored in `workspaces.port_base`. A block with a port
//! in use right now ([`port_is_free`]) is skipped. Allocations are unique
//! across every workspace row: archiving keeps the block, deleting the row
//! frees it for the next workspace.
//!
//! Processes started in the workspace read their block from [`PORT_ENV`] (the
//! base) and [`PORT_COUNT_ENV`]. [`CONDUCTOR_PORT`] carries the same base, for
//! setup scripts imported from a Conductor repo (`workspace_setup`), which
//! read that name.
//!
//! [`listeners`] says what a workspace serves (#1594): the TCP ports its own
//! processes listen on — its terminals in the PTY daemon (Run sessions, Talk's
//! shell and background processes), its runs' CLI stages ([`track_stage`] for
//! runs driven in this process, the run worker's pid for detached runs), and
//! every descendant of those — read with one bounded `lsof` call.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::db::Db;
use crate::error::AppResult;
use crate::perf::{children_map, collect_descendants, ProcSample};
use crate::pty_client::TerminalInfo;

/// Ports per workspace.
pub const BLOCK_SIZE: u16 = 10;
/// The first base handed out.
pub const RANGE_START: u16 = 40000;
/// One past the last port of the range (macOS's ephemeral ports start at 49152).
pub const RANGE_END: u16 = 49000;

/// The block's first port.
pub const PORT_ENV: &str = "OCTOPUSH_PORT";
/// How many ports the block holds.
pub const PORT_COUNT_ENV: &str = "OCTOPUSH_PORT_COUNT";
/// The base again, under the name Conductor's setup scripts read.
pub const CONDUCTOR_PORT: &str = "CONDUCTOR_PORT";

/// A workspace's block of ports, as the frontend reads it.
#[derive(serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortBlock {
    pub base: u16,
    pub count: u16,
}

impl PortBlock {
    pub fn new(base: u16) -> Self {
        Self { base, count: BLOCK_SIZE }
    }

    /// The part of the block that is the `at`th of `of` stages at work side by
    /// side (#1944); the whole block when it is the only one. With more stages
    /// than ports, a port is shared.
    pub fn share(self, at: usize, of: usize) -> Self {
        let total = usize::from(self.count).max(1);
        let each = (total / of.max(1)).max(1);
        Self { base: self.base + ((at * each) % total) as u16, count: each as u16 }
    }

    /// The variables a process started in the workspace gets.
    pub fn env(&self) -> Vec<(String, String)> {
        vec![
            (PORT_ENV.to_string(), self.base.to_string()),
            (PORT_COUNT_ENV.to_string(), self.count.to_string()),
            (CONDUCTOR_PORT.to_string(), self.base.to_string()),
        ]
    }

    /// Add [`Self::env`] to a spawn env, keeping any value already there.
    pub fn apply_env(&self, env: &mut HashMap<String, String>) {
        for (k, v) in self.env() {
            env.entry(k).or_insert(v);
        }
    }

    /// [`Self::env`] as a process gets it when `already` holds the env it
    /// would start with: a variable `already` sets keeps that value
    /// ([`Self::apply_env`]). A crew stage's spawn (#1303).
    pub fn env_over(&self, already: &[(String, String)]) -> Vec<(String, String)> {
        let names: HashSet<String> = self.env().into_iter().map(|(k, _)| k).collect();
        let mut env: HashMap<String, String> = already.iter().filter(|(k, _)| names.contains(k)).cloned().collect();
        self.apply_env(&mut env);
        let mut out: Vec<_> = env.into_iter().collect();
        out.sort();
        out
    }
}

/// The line a crew stage's system prompt gets about its workspace's ports
/// (#1303), empty when the workspace has none. `ports` are the stage's own,
/// which its variables name, and `block` the workspace's: for a stage at work
/// beside others on part of it (#1944) the line names both, and the Run
/// terminal's `$OCTOPUSH_PORT`, which isn't always the stage's (#1989).
pub fn prompt_section(ports: Option<PortBlock>, block: Option<PortBlock>) -> String {
    let Some(own) = ports else { return String::new() };
    let range = |b: PortBlock| format!("{} to {}", b.base, b.base + b.count - 1);
    let vars = format!("${PORT_ENV} to ${PORT_ENV}+${PORT_COUNT_ENV}-1");
    match block.filter(|block| *block != own) {
        None => format!(
            "\n\nThis workspace's ports are {} ({vars}); \
             start servers there, not on a default port another workspace may be using.",
            range(own),
        ),
        Some(block) => format!(
            "\n\nThis workspace's ports are {}, shared with the stages at work beside you. Yours are {} ({vars}); \
             start servers there, not on the others' ports or on a default port another workspace may be using. \
             A server the user started in the Run terminal is usually on the Run terminal's ${PORT_ENV}, which is {}.",
            range(block),
            range(own),
            block.base,
        ),
    }
}

/// A stage's ports (#1989): its own part of the workspace's block, as the
/// `at`th of `of` stages at work side by side ([`PortBlock::share`]; its
/// variables and prompt), and the whole block, which Claude Code's own
/// sandbox may reach so it can still reach a server another stage or a Run
/// terminal serves there. Pure.
pub fn stage_ports(block: Option<PortBlock>, at: usize, of: usize) -> (Option<PortBlock>, Option<PortBlock>) {
    (block.map(|b| b.share(at, of)), block)
}

/// Whether `port` is free right now: it can be bound on `127.0.0.1` and
/// nothing answers on it, IPv4 or IPv6 (a server on every address, such as
/// a container's published port, may not stop the bind).
pub fn port_is_free(port: u16) -> bool {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok() && !crate::run_recipe::preview::answers(port)
}

/// The lowest base in the range that no workspace holds and whose every port
/// `is_free` accepts (#1989): a deleted workspace's server still listening
/// on one of them keeps its block from being handed out. `None` when the
/// range is used up.
pub fn pick_base(taken: &HashSet<u16>, is_free: impl Fn(u16) -> bool) -> Option<u16> {
    (RANGE_START..RANGE_END)
        .step_by(BLOCK_SIZE as usize)
        .find(|b| !taken.contains(b) && (*b..*b + BLOCK_SIZE).all(&is_free))
}

/// The block of workspace `workspace_id`, allocated now if it has none. `None`
/// when the workspace doesn't exist, the range is used up or the database
/// can't be read; spawning goes on without the variables then.
pub fn ensure(db: &Db, workspace_id: &str) -> Option<PortBlock> {
    match db.ensure_workspace_port_base(workspace_id, port_is_free) {
        Ok(base) => base.map(PortBlock::new),
        Err(e) => {
            tracing::warn!(workspace = %workspace_id, error = %e, "workspace ports unavailable");
            None
        }
    }
}

/// The block of the live workspace whose worktree is the folder `root` (a Run
/// session's project root), allocated now if it has none. Of two live ones,
/// the one made first, each time; `None` with archived ones alone.
pub fn ensure_for_root(db: &Mutex<Db>, root: &str) -> Option<PortBlock> {
    let here = crate::workspace::workspaces_at(db, root).ok()?.into_iter().find(|row| !row.archived)?;
    ensure(&db.lock(), &here.id)
}

/// A port a workspace's process listens on, as the frontend reads it.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Listener {
    pub port: u16,
    pub pid: u32,
    /// The command name `lsof` gives the process.
    pub process: String,
    /// Whether the port is in the workspace's block.
    pub in_block: bool,
    /// The daemon terminal it runs under (a Run session, a Talk shell or
    /// background process), so a Run session can name its port (#1599).
    /// `None` for a stage's or a run worker's.
    pub terminal: Option<String>,
}

/// The CLI stages running now: pid → the workspace path they run in.
static STAGES: LazyLock<Mutex<HashMap<u32, PathBuf>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Keeps a stage's process in [`stage_pids`] until dropped.
pub struct StageGuard(u32);

impl Drop for StageGuard {
    fn drop(&mut self) {
        STAGES.lock().remove(&self.0);
    }
}

/// Count the CLI stage process `pid`, running in `workspace`, as the
/// workspace's until the guard drops. `None` without a pid.
pub fn track_stage(pid: Option<u32>, workspace: &Path) -> Option<StageGuard> {
    let pid = pid?;
    STAGES.lock().insert(pid, workspace.to_path_buf());
    Some(StageGuard(pid))
}

/// The pids of the CLI stages running in `workspace`.
pub fn stage_pids(workspace: &Path) -> Vec<u32> {
    STAGES.lock().iter().filter(|(_, w)| w.as_path() == workspace).map(|(pid, _)| *pid).collect()
}

/// Whether daemon terminal `id` is one of the workspace's: listed in
/// `terminals` (its terminal rows and Run sessions), or a Talk shell
/// (`talk-<thread>`) or background process (`talkproc-<thread>-<n>`) of one
/// of its `threads`.
pub fn owns_terminal(id: &str, terminals: &HashSet<String>, threads: &[String]) -> bool {
    terminals.contains(id)
        || threads.iter().any(|t| {
            id.strip_prefix("talk-") == Some(t.as_str())
                || id
                    .strip_prefix("talkproc-")
                    .and_then(|rest| rest.strip_prefix(t.as_str()))
                    .and_then(|rest| rest.strip_prefix('-'))
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        })
}

/// Where a workspace's listeners are looked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    pub block: Option<PortBlock>,
    /// Its running terminals' shells, its CLI stages and its detached runs'
    /// live workers; their descendants are added by [`pid_set`].
    pub roots: Vec<u32>,
    /// Each running terminal's shell pid and its id, for [`attribute`].
    pub terminals: Vec<(u32, String)>,
}

/// The [`Scope`] of workspace `workspace_id`, `live` being the daemon's
/// terminals. `None` when the workspace doesn't exist.
pub fn scope(db: &Db, workspace_id: &str, live: &[TerminalInfo]) -> AppResult<Option<Scope>> {
    let Some(ws) = db.get_workspace(workspace_id)? else { return Ok(None) };
    let root = ws.worktree_path.unwrap_or_default();
    let mut terminals: HashSet<String> = db.list_terminals(workspace_id)?.into_iter().map(|t| t.id).collect();
    if !root.is_empty() {
        terminals.extend(db.list_sessions()?.into_iter().filter(|s| s.project_root == root).map(|s| s.id));
    }
    let threads = db.chat_thread_ids(workspace_id)?;
    let owned: Vec<(u32, String)> = live
        .iter()
        .filter(|t| t.running && owns_terminal(&t.id, &terminals, &threads))
        .filter_map(|t| Some((t.pid?, t.id.clone())))
        .collect();
    let mut roots: Vec<u32> = owned.iter().map(|(pid, _)| *pid).collect();
    if !root.is_empty() {
        roots.extend(stage_pids(Path::new(&root)));
    }
    // A detached run's stages run under its worker, not in this process.
    roots.extend(db.live_worker_pids(workspace_id)?);
    Ok(Some(Scope { block: ensure(db, workspace_id), roots, terminals: owned }))
}

/// Set each listener's `terminal`: the one of `terminals` (shell pid, id)
/// whose shell it is, or descends from, in `samples`.
pub fn attribute(listeners: &mut [Listener], terminals: &[(u32, String)], samples: &[ProcSample]) {
    if listeners.is_empty() || terminals.is_empty() {
        return;
    }
    let children = children_map(samples);
    for (shell, id) in terminals {
        let tree = collect_descendants(*shell, &children);
        for l in listeners.iter_mut().filter(|l| l.terminal.is_none() && tree.contains(&l.pid)) {
            l.terminal = Some(id.clone());
        }
    }
}

/// `roots` and every descendant of them in `samples`, sorted.
pub fn pid_set(roots: &[u32], samples: &[ProcSample]) -> Vec<u32> {
    let children = children_map(samples);
    let mut set = BTreeSet::new();
    for root in roots {
        set.extend(collect_descendants(*root, &children));
    }
    set.into_iter().collect()
}

/// One sample of the process table, parents only.
fn process_table() -> Vec<ProcSample> {
    let mut sys = match sysinfo::System::new() {
        Ok(sys) => sys,
        Err(e) => {
            tracing::warn!(error = %e, "workspace listeners: sysinfo unavailable");
            return Vec::new();
        }
    };
    sys.refresh_processes_specifics(sysinfo::ProcessesToUpdate::All, true, sysinfo::ProcessRefreshKind::nothing());
    sys.processes()
        .iter()
        .map(|(pid, p)| ProcSample { pid: pid.as_u32(), ppid: p.parent().map(|pp| pp.as_u32()), rss_bytes: 0, cpu_pct: 0.0 })
        .collect()
}

/// `lsof`, where macOS keeps it.
const LSOF: &str = if cfg!(target_os = "macos") { "/usr/sbin/lsof" } else { "lsof" };
/// How long `lsof` may take before it is killed.
pub const LSOF_TIMEOUT: Duration = Duration::from_secs(2);

/// The arguments asking `lsof` for the TCP listeners of `pids`.
pub fn lsof_args(pids: &[u32]) -> Vec<String> {
    let pids = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.as_str(), "-F", "pcn"].iter().map(|s| s.to_string()).collect()
}

/// Why a bounded run gave no output.
#[derive(Debug, PartialEq, Eq)]
pub enum RunFailure {
    TimedOut,
    Failed(String),
}

/// Run `program` with `args` and return what it printed, whatever its exit
/// status; killed after `limit`.
pub fn run_bounded(program: &str, args: &[String], limit: Duration) -> Result<String, RunFailure> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| RunFailure::Failed(e.to_string()))?;
    let mut stdout = child.stdout.take().expect("stdout was piped");
    // Read while it runs, so a full pipe can't stall it.
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        String::from_utf8_lossy(&out).into_owned()
    });
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(RunFailure::TimedOut);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(RunFailure::Failed(e.to_string()));
            }
        }
    }
    reader.join().map_err(|_| RunFailure::Failed("reading its output failed".into()))
}

/// The port of a listening socket's `lsof` name (`*:3000`, `127.0.0.1:5173`,
/// `[::1]:8080`); `None` for a connection (`a->b`) or anything else.
fn listen_port(name: &str) -> Option<u16> {
    if name.contains("->") {
        return None;
    }
    name.rsplit_once(':')?.1.parse::<u16>().ok().filter(|p| *p > 0)
}

/// Parse `lsof -F pcn` output into `(port, pid, process)`, sorted by port. A
/// port listened on twice (IPv4 and IPv6) counts once, under its lowest pid.
/// Lines it doesn't understand are skipped.
pub fn parse_lsof(out: &str) -> Vec<(u16, u32, String)> {
    let mut by_port: BTreeMap<u16, (u32, String)> = BTreeMap::new();
    let mut pid: Option<u32> = None;
    let mut process = String::new();
    for line in out.lines() {
        let Some(tag) = line.chars().next() else { continue };
        let value = &line[tag.len_utf8()..];
        match tag {
            'p' => {
                pid = value.parse().ok();
                process.clear();
            }
            'c' => process = value.to_string(),
            'n' => {
                let (Some(pid), Some(port)) = (pid, listen_port(value)) else { continue };
                let seen = by_port.entry(port).or_insert_with(|| (pid, process.clone()));
                if pid < seen.0 {
                    *seen = (pid, process.clone());
                }
            }
            _ => {}
        }
    }
    by_port.into_iter().map(|(port, (pid, process))| (port, pid, process)).collect()
}

/// [`Listener`]s from parsed rows, `inBlock` set from `block`.
pub fn classify(found: Vec<(u16, u32, String)>, block: Option<PortBlock>) -> Vec<Listener> {
    let in_block = |port: u16| block.is_some_and(|b| port >= b.base && u32::from(port) < u32::from(b.base) + u32::from(b.count));
    found.into_iter().map(|(port, pid, process)| Listener { port, pid, process, in_block: in_block(port), terminal: None }).collect()
}

/// The listeners of `pids`, read through `run` (given `lsof`'s arguments). No
/// pids, no call. A failed or timed-out call gives none, and is logged.
pub fn read_listeners(
    pids: &[u32],
    block: Option<PortBlock>,
    run: impl FnOnce(&[String]) -> Result<String, RunFailure>,
) -> Vec<Listener> {
    if pids.is_empty() {
        return Vec::new();
    }
    match run(&lsof_args(pids)) {
        Ok(out) => classify(parse_lsof(&out), block),
        Err(RunFailure::TimedOut) => {
            tracing::warn!(pids = pids.len(), "workspace listeners: lsof timed out");
            Vec::new()
        }
        Err(RunFailure::Failed(e)) => {
            tracing::warn!(pids = pids.len(), error = %e, "workspace listeners: lsof failed");
            Vec::new()
        }
    }
}

/// What workspace `workspace_id` is serving: the ports its processes listen
/// on, sorted. `live` is the daemon's terminal list. Empty when the workspace
/// doesn't exist or can't be read. Blocks for up to [`LSOF_TIMEOUT`]; the
/// database is not held meanwhile.
pub fn listeners(db: &Mutex<Db>, workspace_id: &str, live: &[TerminalInfo]) -> Vec<Listener> {
    let scope = match scope(&db.lock(), workspace_id, live) {
        Ok(Some(scope)) => scope,
        Ok(None) => return Vec::new(),
        Err(e) => {
            tracing::warn!(workspace = %workspace_id, error = %e, "workspace listeners: workspace unreadable");
            return Vec::new();
        }
    };
    if scope.roots.is_empty() {
        return Vec::new();
    }
    let table = process_table();
    let pids = pid_set(&scope.roots, &table);
    let mut found = read_listeners(&pids, scope.block, |args| run_bounded(LSOF, args, LSOF_TIMEOUT));
    attribute(&mut found, &scope.terminals, &table);
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_lowest_free_block() {
        assert_eq!(pick_base(&HashSet::new(), |_| true), Some(RANGE_START));
        let taken = HashSet::from([RANGE_START, RANGE_START + BLOCK_SIZE]);
        assert_eq!(pick_base(&taken, |_| true), Some(RANGE_START + 2 * BLOCK_SIZE));
    }

    #[test]
    fn skips_a_base_that_fails_the_bind_test() {
        let busy = RANGE_START + BLOCK_SIZE;
        let got = pick_base(&HashSet::from([RANGE_START]), |b| b != busy);
        assert_eq!(got, Some(RANGE_START + 2 * BLOCK_SIZE));
    }

    #[test]
    fn a_block_with_any_port_in_use_is_skipped() {
        // A deleted workspace's server still on its block's last port (#1989).
        let busy = RANGE_START + BLOCK_SIZE - 1;
        assert_eq!(pick_base(&HashSet::new(), |p| p != busy), Some(RANGE_START + BLOCK_SIZE));
        let middle = RANGE_START + BLOCK_SIZE + 4;
        assert_eq!(pick_base(&HashSet::new(), |p| p != busy && p != middle), Some(RANGE_START + 2 * BLOCK_SIZE));
        // Every port of the block is asked about, and none past it.
        let asked = Mutex::new(Vec::new());
        pick_base(&HashSet::new(), |p| {
            asked.lock().push(p);
            true
        });
        assert_eq!(*asked.lock(), (RANGE_START..RANGE_START + BLOCK_SIZE).collect::<Vec<_>>());
    }

    #[test]
    fn a_stage_beside_others_keeps_the_whole_block_for_the_sandbox() {
        let block = PortBlock::new(40020);
        assert_eq!(stage_ports(Some(block), 1, 2), (Some(PortBlock { base: 40025, count: 5 }), Some(block)));
        assert_eq!(stage_ports(Some(block), 0, 1), (Some(block), Some(block)));
        assert_eq!(stage_ports(None, 1, 2), (None, None));
    }

    #[test]
    fn a_used_up_range_gives_none() {
        assert_eq!(pick_base(&HashSet::new(), |_| false), None);
        let all: HashSet<u16> = (RANGE_START..RANGE_END).step_by(BLOCK_SIZE as usize).collect();
        assert_eq!(pick_base(&all, |_| true), None);
    }

    #[test]
    fn every_block_fits_in_the_range() {
        let last = (RANGE_START..RANGE_END).step_by(BLOCK_SIZE as usize).last().unwrap();
        assert!(last + BLOCK_SIZE <= RANGE_END);
    }

    #[test]
    fn a_listening_port_is_not_free() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(!port_is_free(port));
        drop(listener);
    }

    #[test]
    fn a_port_served_on_every_address_is_not_free() {
        // A container's published port listens on all addresses, not 127.0.0.1 alone.
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(!port_is_free(port));
        drop(listener);
        // One on IPv6 alone leaves `127.0.0.1` free to bind.
        if let Ok(listener) = TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, 0)) {
            let port = listener.local_addr().unwrap().port();
            assert!(!port_is_free(port), "it answers on [::1]");
        }
    }

    #[test]
    fn env_carries_the_base_the_count_and_conductor_port() {
        let env: HashMap<_, _> = PortBlock::new(40020).env().into_iter().collect();
        assert_eq!(env[PORT_ENV], "40020");
        assert_eq!(env[PORT_COUNT_ENV], "10");
        assert_eq!(env[CONDUCTOR_PORT], "40020");
    }

    #[test]
    fn apply_env_keeps_a_value_already_set() {
        let mut env = HashMap::from([(CONDUCTOR_PORT.to_string(), "3000".to_string())]);
        PortBlock::new(40020).apply_env(&mut env);
        assert_eq!(env[CONDUCTOR_PORT], "3000");
        assert_eq!(env[PORT_ENV], "40020");
    }

    #[test]
    fn env_over_keeps_what_the_spawn_env_already_sets() {
        let already = vec![(PORT_ENV.to_string(), "3000".to_string()), ("HOME".to_string(), "/h".to_string())];
        let env: HashMap<_, _> = PortBlock::new(40020).env_over(&already).into_iter().collect();
        assert_eq!(env.len(), 3, "only the block's variables: {env:?}");
        assert_eq!(env[PORT_ENV], "3000");
        assert_eq!(env[PORT_COUNT_ENV], "10");
        assert_eq!(env[CONDUCTOR_PORT], "40020");
        assert_eq!(PortBlock::new(40020).env_over(&[]), {
            let mut all = PortBlock::new(40020).env();
            all.sort();
            all
        });
    }

    #[test]
    fn the_prompt_names_the_block_only_when_there_is_one() {
        let block = PortBlock::new(40020);
        assert_eq!(prompt_section(None, None), "");
        assert_eq!(prompt_section(None, Some(block)), "");
        assert_eq!(prompt_section(Some(block), None), prompt_section(Some(block), Some(block)));
        let line = prompt_section(Some(block), Some(block));
        assert!(line.contains("40020 to 40029"), "{line}");
        assert!(line.contains("$OCTOPUSH_PORT to $OCTOPUSH_PORT+$OCTOPUSH_PORT_COUNT-1"), "{line}");
        assert!(!line.contains("Run terminal"), "its own $OCTOPUSH_PORT is the Run terminal's: {line}");
    }

    #[test]
    fn the_prompt_of_a_stage_beside_others_names_the_block_its_part_and_the_run_terminals_port() {
        let (own, block) = stage_ports(Some(PortBlock::new(40020)), 1, 2);
        let line = prompt_section(own, block);
        for said in [
            "This workspace's ports are 40020 to 40029, shared",
            "Yours are 40025 to 40029 ($OCTOPUSH_PORT to $OCTOPUSH_PORT+$OCTOPUSH_PORT_COUNT-1); start servers there",
            "the Run terminal's $OCTOPUSH_PORT, which is 40020.",
        ] {
            assert!(line.contains(said), "{said}: {line}");
        }
    }

    fn row(port: u16, pid: u32, process: &str) -> (u16, u32, String) {
        (port, pid, process.to_string())
    }

    #[test]
    fn parses_listeners_of_several_pids_counting_ipv4_and_ipv6_once() {
        let out = "p4100\ncnode\nf21\nn*:40020\nf22\nn[::]:40020\nf23\nn127.0.0.1:40021->127.0.0.1:5432\n\
                   p4200\ncvite\nf30\nn[::1]:5173\np4050\ncnode\nf9\nn127.0.0.1:40020\n";
        assert_eq!(parse_lsof(out), vec![row(5173, 4200, "vite"), row(40020, 4050, "node")]);
    }

    #[test]
    fn parsing_skips_garbage_and_lines_before_a_pid() {
        let out = "n*:1111\n\n???\npnot-a-pid\ncx\nn*:2222\np77\ncpython3\nn*:*\nnno-port\nn*:99999\nn*:8000\nzzz\n";
        assert_eq!(parse_lsof(out), vec![row(8000, 77, "python3")]);
        assert!(parse_lsof("").is_empty());
    }

    #[test]
    fn classifies_ports_in_and_out_of_the_block() {
        let found = vec![row(39999, 1, "a"), row(40020, 2, "b"), row(40029, 3, "c"), row(40030, 4, "d")];
        let got: Vec<(u16, bool)> = classify(found.clone(), Some(PortBlock::new(40020))).into_iter().map(|l| (l.port, l.in_block)).collect();
        assert_eq!(got, vec![(39999, false), (40020, true), (40029, true), (40030, false)]);
        assert!(classify(found, None).iter().all(|l| !l.in_block));
    }

    #[test]
    fn the_pid_set_holds_the_roots_and_all_their_descendants() {
        let p = |pid: u32, ppid: Option<u32>| ProcSample { pid, ppid, rss_bytes: 0, cpu_pct: 0.0 };
        // 10 → 11 → 12 and 10 → 13; 20 → 21; 30 is someone else's.
        let samples = [p(1, None), p(10, Some(1)), p(11, Some(10)), p(12, Some(11)), p(13, Some(10)), p(20, Some(1)), p(21, Some(20)), p(30, Some(1))];
        assert_eq!(pid_set(&[10, 20], &samples), vec![10, 11, 12, 13, 20, 21]);
        assert!(pid_set(&[], &samples).is_empty());
    }

    #[test]
    fn talk_terminals_belong_to_their_threads_workspace() {
        let terminals = HashSet::from(["t1".to_string(), "run-session".to_string()]);
        let threads = vec!["th-a".to_string()];
        for id in ["t1", "run-session", "talk-th-a", "talkproc-th-a-3", "talkproc-th-a-12"] {
            assert!(owns_terminal(id, &terminals, &threads), "{id}");
        }
        for id in ["t2", "talk-th-b", "talk-th-a-x", "talkproc-th-a-", "talkproc-th-a-x", "talkproc-th-ab-3", "talkproc-th-b-3"] {
            assert!(!owns_terminal(id, &terminals, &threads), "{id}");
        }
    }

    #[test]
    fn the_scope_takes_the_workspaces_running_terminals_and_stages() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        let root = "/tmp/octopush-listeners-scope-wt";
        db.insert_project("p1", "P", "/tmp/p1").unwrap();
        db.insert_workspace("w1", "p1", "ws", "", "b1", Some(root), "", None).unwrap();
        db.create_terminal("t1", "w1", "shell", 0, 0).unwrap();
        db.create_terminal("t2", "w1", "shell", 1, 0).unwrap();
        let thread = db.create_chat_thread("w1", "T").unwrap().id;
        let term = |id: &str, running: bool, pid: Option<u32>| TerminalInfo {
            id: id.to_string(),
            label: String::new(),
            running,
            cwd: String::new(),
            started_at: 0,
            pid,
        };
        let live = [
            term("t1", true, Some(101)),
            term("t2", false, Some(102)),
            term(&format!("talk-{thread}"), true, Some(103)),
            term(&format!("talkproc-{thread}-1"), true, Some(104)),
            term("elsewhere", true, Some(105)),
            term("t1-old-daemon", true, None),
        ];
        let _stage = track_stage(Some(4_000_001), Path::new(root));
        let _other = track_stage(Some(4_000_002), Path::new("/tmp/octopush-listeners-other-wt"));
        let got = scope(&db, "w1", &live).unwrap().expect("the workspace exists");
        let named: BTreeSet<u32> = got.terminals.iter().map(|(pid, _)| *pid).collect();
        assert_eq!(named, BTreeSet::from([101, 103, 104]), "terminals only, no stage");
        assert!(got.terminals.contains(&(101, "t1".to_string())));
        let roots: BTreeSet<u32> = got.roots.into_iter().collect();
        assert_eq!(roots, BTreeSet::from([101, 103, 104, 4_000_001]));
        assert!(got.block.is_some());
        assert_eq!(scope(&db, "ghost", &live).unwrap(), None);
    }

    #[test]
    fn the_scope_takes_a_detached_runs_worker_only_while_its_lease_is_fresh() {
        let tmp = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "P", "/tmp/p1").unwrap();
        db.insert_workspace("w1", "p1", "ws", "", "b1", Some("/tmp/octopush-listeners-worker-wt"), "", None).unwrap();
        db.insert_workspace("w2", "p1", "ws2", "", "b2", Some("/tmp/octopush-listeners-worker-wt2"), "", None).unwrap();
        let pipeline = db.insert_pipeline("PL", "d", false).unwrap();
        db.insert_pipeline_stage(&pipeline, 0, "plan", "m", "api", false, None, 0, None, 25).unwrap();
        let run = |ws: &str, nonce: &str, worker: i64| {
            let id = db.create_run(ws, &pipeline, "t", None, None, &[]).unwrap();
            assert!(db.reserve_worker_lease(&id, nonce).unwrap());
            assert!(db.confirm_worker_lease(&id, nonce, worker).unwrap());
            id
        };
        run("w1", "fresh", 4_000_021);
        let stale = run("w1", "stale", 4_000_022);
        run("w2", "elsewhere", 4_000_023);
        let old = (chrono::Utc::now() - chrono::Duration::seconds(300)).to_rfc3339();
        db.conn_ref().execute("UPDATE runs SET heartbeat_at = ?1 WHERE id = ?2", rusqlite::params![old, stale]).unwrap();
        let got = scope(&db, "w1", &[]).unwrap().expect("the workspace exists");
        assert_eq!(got.roots, vec![4_000_021], "only the fresh lease's worker");
    }

    #[test]
    fn a_stage_counts_until_its_guard_drops() {
        let ws = Path::new("/tmp/octopush-listeners-guard-wt");
        let guard = track_stage(Some(4_000_011), ws);
        assert_eq!(stage_pids(ws), vec![4_000_011]);
        drop(guard);
        assert!(stage_pids(ws).is_empty());
        assert!(track_stage(None, ws).is_none());
    }

    #[test]
    fn no_pids_means_no_lsof_call() {
        let mut called = false;
        let got = read_listeners(&[], Some(PortBlock::new(40020)), |_| {
            called = true;
            Ok("p1\ncx\nn*:40020\n".into())
        });
        assert!(got.is_empty());
        assert!(!called, "lsof ran with no pids");
    }

    #[test]
    fn lsof_is_asked_for_the_listeners_of_exactly_these_pids() {
        let mut seen = Vec::new();
        let got = read_listeners(&[7, 42], Some(PortBlock::new(40020)), |args| {
            seen = args.to_vec();
            Ok("p42\ncnode\nf3\nn*:40021\np7\ncruby\nf4\nn*:3000\n".into())
        });
        assert_eq!(seen, ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", "7,42", "-F", "pcn"]);
        let want = vec![
            Listener { port: 3000, pid: 7, process: "ruby".into(), in_block: false, terminal: None },
            Listener { port: 40021, pid: 42, process: "node".into(), in_block: true, terminal: None },
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn a_listener_names_the_terminal_it_runs_under() {
        let sample = |pid: u32, ppid: Option<u32>| ProcSample { pid, ppid, rss_bytes: 0, cpu_pct: 0.0 };
        // Shell 10 → npm 11 → node 12; shell 20 serves itself; 30 is a stage.
        let table = [sample(10, Some(1)), sample(11, Some(10)), sample(12, Some(11)), sample(20, Some(1)), sample(30, Some(1))];
        let mut found = classify(vec![(3000, 20, "zsh".into()), (40021, 12, "node".into()), (40022, 30, "claude".into())], Some(PortBlock::new(40020)));
        attribute(&mut found, &[(10, "t1".into()), (20, "t2".into())], &table);
        let got: Vec<(u16, Option<&str>)> = found.iter().map(|l| (l.port, l.terminal.as_deref())).collect();
        assert_eq!(got, [(3000, Some("t2")), (40021, Some("t1")), (40022, None)]);
    }

    #[derive(Clone, Default)]
    struct Logs(std::sync::Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Logs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_timeout_gives_no_listeners_and_is_logged() {
        let logs = Logs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt().with_writer(move || writer.clone()).with_ansi(false).finish();
        let got = tracing::subscriber::with_default(subscriber, || read_listeners(&[7], None, |_| Err(RunFailure::TimedOut)));
        assert!(got.is_empty());
        let text = String::from_utf8_lossy(&logs.0.lock()).into_owned();
        assert!(text.contains("lsof timed out"), "{text}");
    }

    #[cfg(unix)]
    #[test]
    fn a_run_past_its_limit_is_killed() {
        let started = Instant::now();
        let got = run_bounded("sleep", &["5".to_string()], Duration::from_millis(100));
        assert_eq!(got, Err(RunFailure::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(4), "waited for the run: {:?}", started.elapsed());
        assert_eq!(run_bounded("echo", &["hi".to_string()], Duration::from_secs(5)), Ok("hi\n".to_string()));
    }
}
