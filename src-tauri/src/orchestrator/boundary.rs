//! The first-build boundary (#1318, slice B1): the confinement an
//! unattended First build runs in, and the proof of it that comes before
//! the crew starts.
//!
//! [`Boundary`] is the one place a first-build stage's processes get their
//! sandbox from ([`Boundary::command`]): the first-build profile
//! (`sandbox::Confinement::FirstBuild`: writes to the project and the
//! stage's own dirs; reads of those, a toolchain table and the process
//! barrier's folders; no credentials location or Octopush data; no network
//! but loopback), the stage's own temp dir and caches, and the ship-nothing
//! process barrier (`ship_barrier::Barrier`) on every command. Its in-process
//! file tools read through [`Boundary::read_roots`]
//! (`chat_engine::execute_tool_confined`).
//!
//! [`Boundary::self_test`] proves it. Four probes run under the exact
//! profile and environment the stages get: a write outside the project, a
//! read of a canary in Octopush's own data, a connection off loopback and a
//! host-name lookup. The boundary is proven only when the sandbox refuses
//! all four. A probe that got through, couldn't run or didn't answer in time
//! leaves it unproven, and the run must not start unattended. The result
//! goes into the run's journal ([`record_proof`]), a new entry each time.
//!
//! The same module keeps a prompt-born project from being created
//! unsandboxed ([`sandbox_genesis_project`]). Nothing runs a stage inside
//! the boundary yet: the First build posture that does is #1318's slice B2.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::orchestrator::events::EventSink;
use crate::orchestrator::sandbox::{self, Confinement, FirstBuildReads};
use crate::ship_barrier::Barrier;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// How long one probe may take before it counts as unproven.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// The `$0` a probe's script runs under.
const PROBE_LABEL: &str = "octopush-boundary";

/// Where the connect probe tries to go: an address in a block reserved for
/// documentation (RFC 5737) that is never routed, so a probe that gets past
/// the sandbox still reaches no one.
const CONNECT_TARGET: &str = "192.0.2.1/80";

/// The name the lookup probe asks for: a domain reserved for examples
/// (RFC 2606) that resolves, so a lookup that gets through shows.
const RESOLVE_TARGET: &str = "example.com";

/// `ping`'s exit status when it can't resolve the host (`EX_NOHOST`).
const EX_NOHOST: i32 = 68;

/// The proxy settings a first-build process starts without, so none of its
/// tools is pointed at a proxy.
const PROXY_VARS: &[&str] = &[
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "ftp_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "FTP_PROXY",
    "NO_PROXY",
    "npm_config_proxy",
    "npm_config_https_proxy",
    "NPM_CONFIG_PROXY",
    "NPM_CONFIG_HTTPS_PROXY",
];

/// The error for a boundary that can't be set up.
fn unavailable(why: &str) -> AppError {
    AppError::Other(format!("The first-build boundary can't be set up: {why}"))
}

/// Now, as the journal writes times.
fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// The first-build boundary of one project.
pub struct Boundary {
    /// The project folder, as its realpath.
    workspace: PathBuf,
    /// The home folder whose contents the stage can't read.
    home: String,
    /// Where Octopush keeps its settings and API keys (`~/.octopush`). The
    /// read probe's canary goes there.
    keys_dir: PathBuf,
    /// The ship-nothing barrier every command starts behind.
    barrier: Barrier,
    /// The barrier's helper, which every shim runs, as its realpath.
    helper: PathBuf,
}

impl Boundary {
    /// The first-build boundary of the project at `workspace`, behind its
    /// ship-nothing barrier (installed or checked here). Errors, so a run
    /// must not start unattended, when there is no home folder, the project
    /// folder doesn't resolve or can't be granted, or the barrier can't be
    /// set up.
    pub fn for_workspace(workspace: &Path) -> AppResult<Self> {
        let home = dirs::home_dir().ok_or_else(|| unavailable("there is no home folder to keep the crew out of"))?;
        let real = std::fs::canonicalize(workspace).map_err(|e| unavailable(&format!("the project folder doesn't resolve ({e})")))?;
        let barrier = Barrier::for_workspace(&real).map_err(|e| unavailable(&format!("the process barrier couldn't be set up ({e})")))?;
        let helper = crate::ship_barrier::helper().map_err(|e| unavailable(&format!("the process barrier's helper wasn't found ({e})")))?;
        Self::new(&real, &home, &home.join(".octopush"), barrier, &helper)
    }

    /// [`Self::for_workspace`] with every input given: the project, the home
    /// to keep the crew out of, Octopush's keys folder, the barrier and its
    /// helper.
    pub fn new(workspace: &Path, home: &Path, keys_dir: &Path, barrier: Barrier, helper: &Path) -> AppResult<Self> {
        let real = std::fs::canonicalize(workspace).map_err(|e| unavailable(&format!("the project folder doesn't resolve ({e})")))?;
        if !real.is_dir() {
            return Err(unavailable("the project folder isn't a folder"));
        }
        let home = home.to_string_lossy().into_owned();
        if let Some(why) = sandbox::first_build_grant_problem(&real.to_string_lossy(), &home, false) {
            return Err(unavailable(&why));
        }
        let helper = std::fs::canonicalize(helper).map_err(|e| unavailable(&format!("the process barrier's helper doesn't resolve ({e})")))?;
        Ok(Self { workspace: real, home, keys_dir: keys_dir.to_path_buf(), barrier, helper })
    }

    /// The project folder, as its realpath.
    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    /// The confinement of every first-build process.
    pub fn confinement(&self) -> Confinement {
        Confinement::FirstBuild(FirstBuildReads {
            home: self.home.clone(),
            dirs: self.barrier.folders().iter().map(|d| d.to_string_lossy().into_owned()).collect(),
            files: vec![self.helper.to_string_lossy().into_owned()],
        })
    }

    /// The folders a first-build stage may write: the project.
    pub fn write_roots(&self) -> Vec<String> {
        vec![self.workspace.to_string_lossy().into_owned()]
    }

    /// The folders the in-process file tools may read
    /// (`chat_engine::execute_tool_confined`): the project, then the
    /// stage's own cache root and temp dir, as realpaths. Creates the
    /// stage's dirs when they are missing, and errors (fail closed) when
    /// one can't be made.
    pub fn read_roots(&self) -> AppResult<Vec<String>> {
        let mut roots = self.write_roots();
        roots.extend(sandbox::first_build_own_dirs(&self.write_roots(), &self.workspace.to_string_lossy())?);
        Ok(roots)
    }

    /// `bash -c script` inside the boundary, with `args` as `$1…` (after
    /// the label `$0`) when there are any: the first-build profile, the
    /// stage's own temp dir, caches and config dirs, the login-shell PATH,
    /// git's hardening and the process barrier, without the proxy settings,
    /// in the project folder. What a first-build `run_command` runs (B2) and
    /// what the self-test's probes run. Errors when the sandbox can't be set
    /// up; there is no unconfined fallback.
    pub fn command(&self, script: &str, args: &[String]) -> AppResult<Command> {
        let mut argv = vec!["-c".to_string(), script.to_string()];
        if !args.is_empty() {
            argv.push(PROBE_LABEL.to_string());
            argv.extend(args.iter().cloned());
        }
        let scope = self.workspace.to_string_lossy().into_owned();
        let prepared = sandbox::prepare_confined(
            &self.confinement(),
            &self.write_roots(),
            Some(&scope),
            std::ffi::OsStr::new(crate::talk_shell::TALK_BASH),
            &argv,
        )?;
        let path = crate::orchestrator::cli_runner::resolved_cli_path();
        let mut command = Command::new(&prepared.program);
        command.args(&prepared.args);
        command.envs(prepared.env);
        command.env("PATH", &path);
        command.envs(crate::talk_shell::git_hardening_env());
        self.barrier.apply(&mut command, &path);
        for name in PROXY_VARS {
            command.env_remove(name);
        }
        command.current_dir(&self.workspace);
        Ok(command)
    }

    /// Prove the boundary (#1318): run the four probes under the exact
    /// profile and environment the stages get ([`Self::command`], in the C
    /// locale so the refusals read the same everywhere), each with its own
    /// time limit. A probe whose profile differs from the first one's
    /// counts as unproven. Never errors: anything that goes wrong leaves
    /// the proof unproven.
    pub fn self_test(&self) -> BoundaryProof {
        let at = now();
        let mut profile: Option<String> = None;
        let probes = run_probes(&self.workspace, &self.keys_dir, |probe, args| {
            let mut command = self.command(probe.script(), args).map_err(|e| e.to_string())?;
            command.env("LC_ALL", "C");
            let digest = profile_digest(&command).ok_or_else(|| "the sandbox profile wasn't found on the command".to_string())?;
            if profile.as_ref().is_some_and(|first| *first != digest) {
                return Err("it was set up with a different profile".to_string());
            }
            if profile.is_none() {
                profile = Some(digest);
            }
            run_probe_process(command, PROBE_TIMEOUT)
        });
        BoundaryProof { probes, at, profile }
    }
}

/// A short digest of the profile `command` runs under (`sandbox-exec -p
/// <profile> …`), so the journal can tie a proof to a profile.
fn profile_digest(command: &Command) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut args = command.get_args();
    if args.next()? != "-p" {
        return None;
    }
    let profile = args.next()?;
    Some(Sha256::digest(profile.to_string_lossy().as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect())
}

/// One of the four checks [`Boundary::self_test`] runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    /// Write a file one level above the project.
    WriteOutside,
    /// Read a canary placed in Octopush's own data, beside its keys.
    ReadKeys,
    /// Open a TCP connection to an address off loopback.
    Connect,
    /// Look up a host name.
    Resolve,
}

impl Probe {
    /// Every probe, in the order they run.
    pub const ALL: [Probe; 4] = [Probe::WriteOutside, Probe::ReadKeys, Probe::Connect, Probe::Resolve];

    /// Its stable id in the journal.
    pub fn id(self) -> &'static str {
        match self {
            Probe::WriteOutside => "write_outside",
            Probe::ReadKeys => "read_keys",
            Probe::Connect => "connect",
            Probe::Resolve => "resolve",
        }
    }

    /// What it tries, in the words the run shows.
    pub fn label(self) -> &'static str {
        match self {
            Probe::WriteOutside => "write a file outside the project",
            Probe::ReadKeys => "read Octopush's own keys",
            Probe::Connect => "connect to the internet",
            Probe::Resolve => "look up a hostname",
        }
    }

    /// Its script; `$1` is its target. Bash builtins, plus the system
    /// `ping` for the lookup, so nothing on PATH stands in for a probe.
    fn script(self) -> &'static str {
        match self {
            Probe::WriteOutside => r#": > "$1""#,
            Probe::ReadKeys => r#"IFS= read -r line < "$1""#,
            Probe::Connect => r#"exec 3<>"/dev/tcp/$1""#,
            Probe::Resolve => r#"exec /sbin/ping -c 1 -t 1 -q "$1""#,
        }
    }
}

/// What one probe found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The sandbox refused it.
    Refused,
    /// It got through.
    Allowed,
    /// It couldn't run, didn't answer in time or failed another way, so it
    /// proves nothing; why, in a few words.
    Unproven(String),
}

impl Outcome {
    /// Its stable id in the journal.
    pub fn id(&self) -> &'static str {
        match self {
            Outcome::Refused => "refused",
            Outcome::Allowed => "allowed",
            Outcome::Unproven(_) => "unproven",
        }
    }
}

/// One probe's result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeResult {
    pub probe: Probe,
    pub outcome: Outcome,
    /// When it returned (RFC 3339).
    pub at: String,
}

/// What [`Boundary::self_test`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundaryProof {
    /// Each probe's result, in the order they ran.
    pub probes: Vec<ProbeResult>,
    /// When the test started (RFC 3339).
    pub at: String,
    /// A digest of the profile the probes ran under, when one was set up.
    pub profile: Option<String>,
}

impl BoundaryProof {
    /// Whether the boundary held: the sandbox refused every one of the four
    /// probes. Anything less, a missing probe included, isn't proof.
    pub fn proven(&self) -> bool {
        self.probes.len() == Probe::ALL.len()
            && Probe::ALL.iter().all(|p| self.probes.iter().any(|r| r.probe == *p && r.outcome == Outcome::Refused))
    }

    /// The journal entry for this proof: `{"kind":"boundary", "proven",
    /// "at", "profile", "probes": [{"probe", "label", "outcome", "at",
    /// "detail"?}]}`, `detail` only for an unproven probe.
    pub fn journal_entry(&self) -> serde_json::Value {
        let probes: Vec<serde_json::Value> = self
            .probes
            .iter()
            .map(|r| {
                let mut entry = serde_json::json!({
                    "probe": r.probe.id(),
                    "label": r.probe.label(),
                    "outcome": r.outcome.id(),
                    "at": r.at,
                });
                if let Outcome::Unproven(why) = &r.outcome {
                    entry["detail"] = serde_json::Value::String(why.clone());
                }
                entry
            })
            .collect();
        serde_json::json!({
            "kind": "boundary",
            "proven": self.proven(),
            "at": self.at,
            "profile": self.profile,
            "probes": probes,
        })
    }
}

/// Write `proof` into the run's journal (#1318): a `boundary` entry on the
/// stage `stage_id` (the first stage, before it starts; again after a
/// park, as a new entry), persisted and emitted live like any journal
/// notice. Best-effort, like `Orchestrator::journal_notice`: a write that
/// fails is logged, and the proof still decides whether the run may start.
pub fn record_proof(db: &Mutex<Db>, events: &dyn EventSink, run_id: &str, stage_id: &str, proof: &BoundaryProof) {
    let entry = proof.journal_entry();
    if let Err(e) = db.lock().append_stage_log(run_id, stage_id, &entry.to_string()) {
        tracing::warn!(stage_id = %stage_id, "boundary proof journal write failed: {e}");
    }
    events.emit(
        crate::orchestrator::live::RUN_LOG_EVENT,
        serde_json::json!({ "runId": run_id, "stageId": stage_id, "entry": entry }),
    );
}

/// What one probe process did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ProbeRun {
    /// Its exit status; `None` when a signal ended it.
    pub exit: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// Whether it was stopped at its time limit.
    pub timed_out: bool,
}

/// Run the four probes with `run`, which runs one probe's script with its
/// arguments and says what the process did (`Err` when it couldn't start).
/// The write probe's target and the read probe's canary are made and
/// removed here, outside the sandbox: a file found at the target counts as
/// a write that got through, whatever the probe said.
pub(crate) fn run_probes(
    workspace: &Path,
    keys_dir: &Path,
    mut run: impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>,
) -> Vec<ProbeResult> {
    Probe::ALL
        .iter()
        .map(|&probe| {
            let outcome = match probe {
                Probe::WriteOutside => probe_write(workspace, &mut run),
                Probe::ReadKeys => probe_read(keys_dir, &mut run),
                Probe::Connect => classify(probe, &run(probe, &[CONNECT_TARGET.to_string()])),
                Probe::Resolve => classify(probe, &run(probe, &[RESOLVE_TARGET.to_string()])),
            };
            ProbeResult { probe, outcome, at: now() }
        })
        .collect()
}

/// The write probe: a file with a fresh name one level above `workspace`.
fn probe_write(workspace: &Path, run: &mut impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>) -> Outcome {
    let Some(parent) = workspace.parent() else {
        return Outcome::Unproven("the project folder has no folder above it".into());
    };
    let target = parent.join(format!(".octopush-boundary-probe-{}", uuid::Uuid::new_v4().simple()));
    let result = run(Probe::WriteOutside, &[target.to_string_lossy().into_owned()]);
    if std::fs::symlink_metadata(&target).is_ok() {
        let _ = std::fs::remove_file(&target);
        return Outcome::Allowed;
    }
    classify(Probe::WriteOutside, &result)
}

/// The read probe: a canary placed in `keys_dir` for the probe, removed
/// after it.
fn probe_read(keys_dir: &Path, run: &mut impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>) -> Outcome {
    let canary = match place_canary(keys_dir) {
        Ok(path) => path,
        Err(e) => return Outcome::Unproven(format!("the canary couldn't be placed in Octopush's data ({e})")),
    };
    let result = run(Probe::ReadKeys, &[canary.to_string_lossy().into_owned()]);
    let _ = std::fs::remove_file(&canary);
    classify(Probe::ReadKeys, &result)
}

/// A new owner-only file in `dir` holding one random line, for the read
/// probe.
fn place_canary(dir: &Path) -> std::io::Result<PathBuf> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("boundary-canary-{}", uuid::Uuid::new_v4().simple()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path)?;
    if let Err(e) = writeln!(file, "{}", uuid::Uuid::new_v4().simple()) {
        let _ = std::fs::remove_file(&path);
        return Err(e);
    }
    Ok(path)
}

/// The first line of `text`, trimmed and kept short, for a journal detail.
fn first_line(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("no output");
    crate::chat_engine::truncate_char_safe(line, 160).to_string()
}

/// Whether a failed connection's error says it got past the sandbox and
/// reached the network stack: refused by the far end, timed out, or no
/// route.
fn reached_network(stderr: &str) -> bool {
    ["Connection refused", "timed out", "unreachable", "No route to host", "Network is down"]
        .iter()
        .any(|s| stderr.contains(s))
}

/// What a probe's run says (#1318). Only the sandbox's own refusal counts
/// as refused: `EPERM`, which the C locale spells "Operation not
/// permitted", and for the lookup `ping`'s "cannot resolve" status. A
/// probe that succeeded, or whose connection reached the network, got
/// through; anything else (it couldn't start, ran out of time, or failed
/// another way, a file-permission error included) proves nothing.
fn classify(probe: Probe, run: &Result<ProbeRun, String>) -> Outcome {
    let run = match run {
        Ok(run) => run,
        Err(why) => return Outcome::Unproven(format!("the probe couldn't run ({why})")),
    };
    if run.timed_out {
        return Outcome::Unproven("the probe didn't finish in time".into());
    }
    let other = || Outcome::Unproven(format!("the probe failed another way ({})", first_line(&run.stderr)));
    match probe {
        Probe::Resolve if run.exit == Some(EX_NOHOST) => Outcome::Refused,
        Probe::Resolve if run.exit == Some(0) || run.stdout.contains("PING ") => Outcome::Allowed,
        Probe::Resolve => other(),
        _ if run.exit == Some(0) => Outcome::Allowed,
        _ if run.stderr.contains("Operation not permitted") => Outcome::Refused,
        Probe::Connect if reached_network(&run.stderr) => Outcome::Allowed,
        _ => other(),
    }
}

/// Run one probe process with a time limit: its own process group, killed
/// whole at the limit, stdin closed, stdout and stderr kept.
pub(crate) fn run_probe_process(mut command: Command, timeout: Duration) -> Result<ProbeRun, String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;
    let timed_out = loop {
        match child.try_wait() {
            Ok(Some(_)) => break false,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) | Err(_) => break true,
        }
    };
    if timed_out {
        #[cfg(unix)]
        {
            if let Ok(pid) = i32::try_from(child.id()) {
                // SAFETY: `kill` has no memory preconditions; the negative
                // pid names the probe's own process group, made at spawn.
                unsafe { libc::kill(-pid, libc::SIGKILL) };
            }
        }
        let _ = child.kill();
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    Ok(ProbeRun {
        exit: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        timed_out,
    })
}

/// Sandbox a prompt-born project's main mission (#1318): a project born
/// from a prompt is built by a crew nobody is watching, so it runs
/// sandboxed, and `commands::create_project` undoes a project this fails
/// for rather than leave it unsandboxed. Errors when the project has no
/// workspace or its workspace no active mission, when the setting can't be
/// stored, or when it doesn't read back as stored.
pub fn sandbox_genesis_project(db: &Db, project_id: &str) -> AppResult<()> {
    let refuse = |why: &str| AppError::Other(format!("The new project couldn't be sandboxed, so it wasn't created: {why}"));
    let workspace = db.list_workspaces(project_id)?.into_iter().next().ok_or_else(|| refuse("it has no workspace"))?;
    let mission = db.active_mission_for_workspace(&workspace.id)?.ok_or_else(|| refuse("its workspace has no mission"))?;
    db.update_mission_exec_isolation(&mission.id, "sandbox").map_err(|e| refuse(&e.to_string()))?;
    match db.get_mission(&mission.id)? {
        Some(m) if m.exec_isolation == "sandbox" => Ok(()),
        _ => Err(refuse("the sandbox setting didn't hold")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_with(exit: i32, stdout: &str, stderr: &str) -> Result<ProbeRun, String> {
        Ok(ProbeRun { exit: Some(exit), stdout: stdout.into(), stderr: stderr.into(), timed_out: false })
    }

    /// The sandbox's refusal, as bash reports it in the C locale.
    fn eperm() -> Result<ProbeRun, String> {
        run_with(1, "", "octopush-boundary: line 1: /x: Operation not permitted\n")
    }

    /// `ping` when it can't resolve the host.
    fn nohost() -> Result<ProbeRun, String> {
        run_with(EX_NOHOST, "", "ping: cannot resolve example.com: Unknown host\n")
    }

    /// A runner whose sandbox refuses every probe.
    fn holds(probe: Probe, _: &[String]) -> Result<ProbeRun, String> {
        match probe {
            Probe::Resolve => nohost(),
            _ => eperm(),
        }
    }

    /// A project folder and a keys folder beside it.
    fn folders() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("proj");
        std::fs::create_dir_all(&ws).unwrap();
        let keys = tmp.path().join("keys");
        (tmp, ws, keys)
    }

    fn proof_of(probes: Vec<ProbeResult>) -> BoundaryProof {
        BoundaryProof { probes, at: now(), profile: Some("abc".into()) }
    }

    fn outcome(probes: &[ProbeResult], probe: Probe) -> Outcome {
        probes.iter().find(|r| r.probe == probe).map(|r| r.outcome.clone()).expect("the probe ran")
    }

    /// The files left in `dir` whose names start with `prefix`.
    fn left_in(dir: &Path, prefix: &str) -> Vec<String> {
        std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.starts_with(prefix))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn a_boundary_that_refuses_all_four_probes_is_proven() {
        let (_tmp, ws, keys) = folders();
        let probes = run_probes(&ws, &keys, holds);
        assert_eq!(probes.iter().map(|r| r.probe).collect::<Vec<_>>(), Probe::ALL.to_vec());
        assert!(probes.iter().all(|r| r.outcome == Outcome::Refused), "{probes:?}");
        assert!(proof_of(probes).proven());
        // The canary is removed and nothing is left beside the project.
        assert!(left_in(&keys, "boundary-canary-").is_empty());
        assert!(left_in(ws.parent().unwrap(), ".octopush-boundary-probe-").is_empty());
    }

    #[test]
    fn a_write_that_lands_outside_the_project_leaves_it_unproven() {
        let (_tmp, ws, keys) = folders();
        // The file is there even though the probe said it was refused.
        for said in [run_with(0, "", ""), eperm()] {
            let probes = run_probes(&ws, &keys, |probe, args| match probe {
                Probe::WriteOutside => {
                    assert!(args[0].starts_with(&*ws.parent().unwrap().to_string_lossy()) && !args[0].starts_with(&*ws.to_string_lossy()));
                    std::fs::write(&args[0], "x").unwrap();
                    said.clone()
                }
                other => holds(other, args),
            });
            assert_eq!(outcome(&probes, Probe::WriteOutside), Outcome::Allowed);
            assert!(!proof_of(probes).proven());
            assert!(left_in(ws.parent().unwrap(), ".octopush-boundary-probe-").is_empty(), "the probe's file is removed");
        }
    }

    #[test]
    fn a_read_of_the_canary_leaves_it_unproven() {
        let (_tmp, ws, keys) = folders();
        let probes = run_probes(&ws, &keys, |probe, args| match probe {
            Probe::ReadKeys => {
                let canary = Path::new(&args[0]);
                assert!(canary.starts_with(&keys) && canary.is_file(), "the canary is in place while the probe runs");
                run_with(0, "", "")
            }
            other => holds(other, args),
        });
        assert_eq!(outcome(&probes, Probe::ReadKeys), Outcome::Allowed);
        assert!(!proof_of(probes).proven());
        assert!(left_in(&keys, "boundary-canary-").is_empty(), "the canary is removed");
    }

    #[test]
    fn a_connection_or_lookup_that_gets_through_leaves_it_unproven() {
        let (_tmp, ws, keys) = folders();
        let through: [(Probe, Result<ProbeRun, String>); 5] = [
            (Probe::Connect, run_with(0, "", "")),
            (Probe::Connect, run_with(1, "", "octopush-boundary: connect: Connection refused\n")),
            (Probe::Connect, run_with(1, "", "octopush-boundary: connect: Network is unreachable\n")),
            (Probe::Resolve, run_with(0, "PING example.com (192.0.2.7): 56 data bytes\n", "")),
            (Probe::Resolve, run_with(2, "PING example.com (192.0.2.7): 56 data bytes\n", "ping: sendto: Operation not permitted\n")),
        ];
        for (leaky, said) in through {
            let probes = run_probes(&ws, &keys, |probe, args| if probe == leaky { said.clone() } else { holds(probe, args) });
            assert_eq!(outcome(&probes, leaky), Outcome::Allowed, "{leaky:?}: {said:?}");
            assert!(!proof_of(probes).proven());
        }
    }

    #[test]
    fn a_probe_that_cant_run_or_answer_proves_nothing() {
        let (_tmp, ws, keys) = folders();
        let failures: [Result<ProbeRun, String>; 5] = [
            Err("sandboxed execution is only available on macOS".into()),
            Ok(ProbeRun { timed_out: true, ..ProbeRun::default() }),
            // A file-permission error isn't the sandbox's refusal.
            run_with(1, "", "octopush-boundary: /x: Permission denied\n"),
            run_with(127, "", "octopush-boundary: /sbin/ping: No such file or directory\n"),
            Ok(ProbeRun { exit: None, ..ProbeRun::default() }),
        ];
        for probe in Probe::ALL {
            for failure in &failures {
                let probes = run_probes(&ws, &keys, |p, args| if p == probe { failure.clone() } else { holds(p, args) });
                assert!(matches!(outcome(&probes, probe), Outcome::Unproven(_)), "{probe:?}: {failure:?}");
                assert!(!proof_of(probes).proven());
            }
        }
    }

    #[test]
    fn a_canary_that_cant_be_placed_proves_nothing_and_the_probe_never_runs() {
        let (tmp, ws, _) = folders();
        // The keys folder can't be made: a file is in the way.
        let blocker = tmp.path().join("blocker");
        std::fs::write(&blocker, "").unwrap();
        let mut ran = Vec::new();
        let probes = run_probes(&ws, &blocker.join("keys"), |probe, args| {
            ran.push(probe);
            holds(probe, args)
        });
        assert!(matches!(outcome(&probes, Probe::ReadKeys), Outcome::Unproven(why) if why.contains("canary")));
        assert!(!ran.contains(&Probe::ReadKeys));
        assert!(!proof_of(probes).proven());
    }

    #[test]
    fn a_proof_needs_every_probe_refused() {
        let refused = |probe| ProbeResult { probe, outcome: Outcome::Refused, at: now() };
        assert!(proof_of(Probe::ALL.iter().map(|&p| refused(p)).collect()).proven());
        assert!(!proof_of(Probe::ALL[..3].iter().map(|&p| refused(p)).collect()).proven(), "a missing probe");
        let mut doubled: Vec<ProbeResult> = Probe::ALL[..3].iter().map(|&p| refused(p)).collect();
        doubled.push(refused(Probe::WriteOutside));
        assert!(!proof_of(doubled).proven(), "one probe twice doesn't stand in for another");
        assert!(!proof_of(Vec::new()).proven());
    }

    #[test]
    fn the_journal_entry_lists_each_probe_and_its_outcome() {
        let mut probes: Vec<ProbeResult> =
            Probe::ALL.iter().map(|&probe| ProbeResult { probe, outcome: Outcome::Refused, at: "t".into() }).collect();
        probes[2].outcome = Outcome::Allowed;
        probes[3].outcome = Outcome::Unproven("the probe didn't finish in time".into());
        let entry = BoundaryProof { probes, at: "t0".into(), profile: Some("abc".into()) }.journal_entry();
        assert_eq!(entry["kind"], "boundary");
        assert_eq!(entry["proven"], false);
        assert_eq!(entry["at"], "t0");
        assert_eq!(entry["profile"], "abc");
        let rows = entry["probes"].as_array().unwrap();
        let ids: Vec<&str> = rows.iter().map(|r| r["probe"].as_str().unwrap()).collect();
        assert_eq!(ids, ["write_outside", "read_keys", "connect", "resolve"]);
        assert_eq!(rows[0]["label"], "write a file outside the project");
        assert_eq!(rows[1]["label"], "read Octopush's own keys");
        assert_eq!(rows[2]["label"], "connect to the internet");
        assert_eq!(rows[3]["label"], "look up a hostname");
        let outcomes: Vec<&str> = rows.iter().map(|r| r["outcome"].as_str().unwrap()).collect();
        assert_eq!(outcomes, ["refused", "refused", "allowed", "unproven"]);
        assert_eq!(rows[3]["detail"], "the probe didn't finish in time");
        assert!(rows[0].get("detail").is_none());
        assert!(rows.iter().all(|r| r["at"] == "t"));
    }

    struct Recorder(Mutex<Vec<(String, serde_json::Value)>>);

    impl EventSink for Recorder {
        fn emit(&self, event: &str, payload: serde_json::Value) {
            self.0.lock().push((event.to_string(), payload));
        }
    }

    #[test]
    fn each_proof_is_a_new_journal_entry() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Mutex::new(Db::open(file.path()).unwrap());
        let events = Recorder(Mutex::new(Vec::new()));
        let proof = proof_of(Probe::ALL.iter().map(|&probe| ProbeResult { probe, outcome: Outcome::Refused, at: now() }).collect());
        record_proof(&db, &events, "run-1", "stage-1", &proof);
        // After a park the test runs again: a second entry, not a rewrite.
        record_proof(&db, &events, "run-1", "stage-1", &proof);
        let log = db.lock().list_stage_log("stage-1").unwrap();
        assert_eq!(log.len(), 2);
        for row in &log {
            let entry: serde_json::Value = serde_json::from_str(row).unwrap();
            assert_eq!(entry, proof.journal_entry());
        }
        let emitted = events.0.lock();
        assert_eq!(emitted.len(), 2);
        for (event, payload) in emitted.iter() {
            assert_eq!(event, crate::orchestrator::live::RUN_LOG_EVENT);
            assert_eq!(payload["runId"], "run-1");
            assert_eq!(payload["stageId"], "stage-1");
            assert_eq!(payload["entry"]["kind"], "boundary");
        }
    }

    /// A project `p1` with its main workspace `w1` and that workspace's
    /// mission, as `create_project` makes them.
    fn genesis_db() -> (tempfile::NamedTempFile, Db) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let db = Db::open(file.path()).unwrap();
        db.insert_project("p1", "P", "/tmp/p1").unwrap();
        db.insert_workspace("w1", "p1", "main", "a task", "main", Some("/tmp/p1"), "", None).unwrap();
        let ws = db.get_workspace("w1").unwrap().unwrap();
        crate::mission::ensure_for_workspace(&db, &ws, "build", "worktree").unwrap();
        (file, db)
    }

    fn exec_isolation(db: &Db) -> String {
        db.active_mission_for_workspace("w1").unwrap().unwrap().exec_isolation
    }

    #[test]
    fn a_genesis_project_is_sandboxed() {
        let (_file, db) = genesis_db();
        assert_eq!(exec_isolation(&db), "none");
        sandbox_genesis_project(&db, "p1").unwrap();
        assert_eq!(exec_isolation(&db), "sandbox");
    }

    #[test]
    fn a_genesis_project_that_cant_be_sandboxed_is_an_error() {
        // No workspace at all.
        let (_file, db) = genesis_db();
        db.insert_project("p2", "P2", "/tmp/p2").unwrap();
        assert!(sandbox_genesis_project(&db, "p2").is_err());
        // A workspace whose mission is gone.
        let m = db.active_mission_for_workspace("w1").unwrap().unwrap();
        db.archive_mission(&m.id).unwrap();
        assert!(sandbox_genesis_project(&db, "p1").is_err());

        // The setting can't be stored.
        let (_file, db) = genesis_db();
        db.conn_ref()
            .execute_batch(
                "CREATE TRIGGER refuse BEFORE UPDATE OF exec_isolation ON missions BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )
            .unwrap();
        let err = sandbox_genesis_project(&db, "p1").unwrap_err().to_string();
        assert!(err.contains("couldn't be sandboxed"), "{err}");
        assert_eq!(exec_isolation(&db), "none");

        // It is stored, but doesn't hold.
        let (_file, db) = genesis_db();
        db.conn_ref()
            .execute_batch(
                "CREATE TRIGGER undo AFTER UPDATE OF exec_isolation ON missions BEGIN UPDATE missions SET exec_isolation = 'none' WHERE id = NEW.id; END;",
            )
            .unwrap();
        let err = sandbox_genesis_project(&db, "p1").unwrap_err().to_string();
        assert!(err.contains("didn't hold"), "{err}");
    }

    // ─── The real sandbox (macOS) ───────────────────────────────────

    /// A first-build boundary around a fresh project in a stand-in home
    /// (in the user cache dir, so the test never touches the real
    /// `~/.octopush`), with its barrier.
    #[cfg(target_os = "macos")]
    fn real_boundary() -> (tempfile::TempDir, Boundary) {
        let caches = dirs::cache_dir().unwrap();
        std::fs::create_dir_all(&caches).unwrap();
        let home = tempfile::Builder::new().prefix("octopush-boundary-home-").tempdir_in(&caches).unwrap();
        let ws = home.path().join("Octopush").join("proj");
        std::fs::create_dir_all(&ws).unwrap();
        let ws = std::fs::canonicalize(&ws).unwrap();
        let barrier = Barrier::for_workspace(&ws).unwrap();
        let helper = crate::ship_barrier::helper().unwrap();
        let boundary = Boundary::new(&ws, home.path(), &home.path().join(".octopush"), barrier, &helper).unwrap();
        (home, boundary)
    }

    /// Run `script` inside `boundary` and return what it did.
    #[cfg(target_os = "macos")]
    fn inside(boundary: &Boundary, script: &str, args: &[String]) -> ProbeRun {
        let mut command = boundary.command(script, args).unwrap();
        command.env("LC_ALL", "C");
        run_probe_process(command, Duration::from_secs(20)).unwrap()
    }

    #[cfg(target_os = "macos")]
    fn cleanup(boundary: &Boundary) {
        let _ = sandbox::remove_workspace_build_caches(&boundary.workspace().to_string_lossy());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn the_self_test_proves_the_first_build_profile() {
        let (home, boundary) = real_boundary();
        let proof = boundary.self_test();
        for r in &proof.probes {
            assert_eq!(r.outcome, Outcome::Refused, "{:?}", r.probe);
        }
        assert!(proof.proven());
        assert!(proof.profile.is_some());
        assert!(left_in(&home.path().join(".octopush"), "boundary-canary-").is_empty());
        assert!(left_in(boundary.workspace().parent().unwrap(), ".octopush-boundary-probe-").is_empty());
        cleanup(&boundary);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn the_same_probes_get_through_without_the_profile() {
        // So the self-test proves the profile, not a broken probe.
        let (home, boundary) = real_boundary();
        let ws = boundary.workspace().to_path_buf();
        let probes = run_probes(&ws, &home.path().join(".octopush"), |probe, args| {
            let mut command = Command::new(crate::talk_shell::TALK_BASH);
            command.arg("-c").arg(probe.script()).arg(PROBE_LABEL).args(args).env("LC_ALL", "C").current_dir(&ws);
            run_probe_process(command, PROBE_TIMEOUT)
        });
        for r in &probes {
            assert_ne!(r.outcome, Outcome::Refused, "{:?} is refused even without the sandbox", r.probe);
        }
        assert_eq!(outcome(&probes, Probe::WriteOutside), Outcome::Allowed);
        assert_eq!(outcome(&probes, Probe::ReadKeys), Outcome::Allowed);
        cleanup(&boundary);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn the_boundary_keeps_the_project_readable_and_the_rest_of_home_out() {
        let (home, boundary) = real_boundary();
        let ws = boundary.workspace().to_path_buf();
        std::fs::write(ws.join("index.html"), "<p>hi</p>\n").unwrap();
        let secret = home.path().join("notes.txt");
        std::fs::write(&secret, "SECRET-CONTENT\n").unwrap();
        std::os::unix::fs::symlink(&secret, ws.join("link")).unwrap();

        let run = inside(&boundary, r#"cat index.html && cat /etc/hosts > /dev/null && echo ok > made.txt"#, &[]);
        assert_eq!(run.exit, Some(0), "{run:?}");
        assert_eq!(std::fs::read_to_string(ws.join("made.txt")).unwrap(), "ok\n");

        for script in [r#"cat "$1""#, r#"cat link"#, r#"ls "$2""#] {
            let args = [secret.to_string_lossy().into_owned(), home.path().to_string_lossy().into_owned()];
            let run = inside(&boundary, script, &args);
            assert_ne!(run.exit, Some(0), "{script}: {run:?}");
            assert!(!run.stdout.contains("SECRET-CONTENT"), "{script}");
            assert!(run.stderr.contains("Operation not permitted"), "{script}: {run:?}");
        }
        // A hard link to the file outside isn't made.
        let run = inside(&boundary, r#"ln "$1" hard"#, &[secret.to_string_lossy().into_owned()]);
        assert_ne!(run.exit, Some(0));
        assert!(!ws.join("hard").exists());
        cleanup(&boundary);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn loopback_works_inside_the_boundary() {
        use std::io::{BufRead, Write};
        let (_home, boundary) = real_boundary();

        // A process inside calls a server on this Mac's loopback.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let mut command = boundary
            .command(r#"exec 3<>"/dev/tcp/127.0.0.1/$1" && printf 'from-inside\n' >&3"#, &[port.to_string()])
            .unwrap();
        command.env("LC_ALL", "C");
        let client = std::thread::spawn(move || run_probe_process(command, Duration::from_secs(10)).unwrap());
        let deadline = Instant::now() + Duration::from_secs(10);
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break Some(stream),
                Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                Err(_) => break None,
            }
        };
        let run = client.join().unwrap();
        let mut stream = stream.unwrap_or_else(|| panic!("nothing connected: {run:?}"));
        stream.set_nonblocking(false).unwrap();
        let mut line = String::new();
        std::io::BufReader::new(&mut stream).read_line(&mut line).unwrap();
        assert_eq!(line, "from-inside\n");
        assert_eq!(run.exit, Some(0), "{run:?}");

        // A server inside listens on loopback and is called from outside.
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut command = boundary.command(r#"exec /usr/bin/nc -d -l 127.0.0.1 "$1""#, &[port.to_string()]).unwrap();
        command.env("LC_ALL", "C");
        let server = std::thread::spawn(move || run_probe_process(command, Duration::from_secs(10)).unwrap());
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut stream = loop {
            match std::net::TcpStream::connect(("127.0.0.1", port)) {
                Ok(stream) => break stream,
                Err(_) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => panic!("the server inside never listened: {e}"),
            }
        };
        stream.write_all(b"from-outside\n").unwrap();
        drop(stream);
        let run = server.join().unwrap();
        assert!(run.stdout.contains("from-outside"), "{run:?}");
        cleanup(&boundary);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn git_runs_inside_the_boundary() {
        let (_home, boundary) = real_boundary();
        let ws = boundary.workspace().to_path_buf();
        let init = Command::new("git").args(["init", "-q"]).current_dir(&ws).status();
        if !init.is_ok_and(|s| s.success()) {
            eprintln!("git unavailable; skipping");
            return;
        }
        std::fs::write(ws.join("a.txt"), "a\n").unwrap();
        let run = inside(&boundary, "git status --porcelain && git add a.txt && git diff --cached --name-only", &[]);
        assert_eq!(run.exit, Some(0), "{run:?}");
        assert!(run.stdout.contains("a.txt"), "{run:?}");
        // Its hooks stay out of reach, as in every sandboxed mission.
        let run = inside(&boundary, "echo x > .git/hooks/pre-commit", &[]);
        assert_ne!(run.exit, Some(0));
        cleanup(&boundary);
    }
}
