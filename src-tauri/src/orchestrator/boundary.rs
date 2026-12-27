//! The first-build boundary (#1318, slice B1): the confinement an
//! unattended First build runs in, and the proof of it that comes before
//! the crew starts.
//!
//! [`Boundary`] is the one place a first-build stage's processes get their
//! sandbox from ([`Boundary::command`]). That is the first-build profile
//! (`sandbox::Confinement::FirstBuild`: deny by default, then only what a
//! crew's toolchain needs) and an environment built from an allowlist
//! ([`passes_through`]), with `HOME` and the caches in the stage's own
//! folders and the ship-nothing process barrier (`ship_barrier::Barrier`)
//! on PATH. Its in-process file tools read through [`Boundary::read_roots`]
//! (`chat_engine::execute_tool_confined`).
//!
//! [`Boundary::self_test`] proves it. Eight probes ([`Probe`]) run under the
//! exact profile and environment the stages get: a write outside the
//! project, a read of a canary in Octopush's own data, a connection off
//! loopback, a host-name lookup, a background job, a settings write, a read
//! of another process's environment, and a lookup of the system services
//! that show a dialog for a process (#1349: the password and keychain
//! panels among them). The boundary is proven only when the sandbox refuses
//! all eight. A probe that got through, couldn't run or didn't answer in
//! time leaves it unproven, and so does a network the probes can't judge: a
//! lookup that fails outside the sandbox too, or a proxy on loopback in the
//! network settings. The result goes into the run's journal
//! ([`record_proof`]), a new entry each time.
//!
//! The same module keeps a prompt-born project from being created
//! unsandboxed ([`sandbox_genesis_project`]). The First build posture
//! (`orchestrator::first_build`, slice B2) runs its stages inside the
//! boundary: each drive segment proves it, and every stage command is bound
//! to the profile that proof proved ([`Boundary::proven_command`]).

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

/// `octopush-mcp`'s mode that looks system services up for the dialog
/// probe (#1349, [`lookup_main`]).
pub const LOOKUP_MODE: &str = "boundary-lookup";

/// What the kernel answers a service lookup the sandbox refused
/// (`BOOTSTRAP_NOT_PRIVILEGED`): the sandbox's own refusal, as `EPERM` is
/// for a file.
pub const LOOKUP_REFUSED: i32 = 1100;

/// The key the settings probe writes.
const SETTING_KEY: &str = "probe";

/// The variable the environment probe's canary process holds.
const CANARY_VAR: &str = "OCTOPUSH_BOUNDARY_CANARY";

/// The variables of the app's own environment a first-build process starts
/// with (#1318), besides every `LC_*`: the locale, the terminal type, who
/// the user is, the time zone, and where the developer tools, the SDK, Java
/// and Go are. Nothing else passes: not an API key, a token or a proxy.
const PASS_THROUGH: &[&str] = &[
    "LANG",
    "TERM",
    "USER",
    "LOGNAME",
    "SHELL",
    "TZ",
    "DEVELOPER_DIR",
    "SDKROOT",
    "JAVA_HOME",
    "GOROOT",
    "__CF_USER_TEXT_ENCODING",
];

/// Whether the app's variable `name` passes into a first-build process
/// ([`PASS_THROUGH`] or `LC_*`). Pure.
pub fn passes_through(name: &str) -> bool {
    PASS_THROUGH.contains(&name) || name.starts_with("LC_")
}

/// The error for a boundary that can't be set up.
fn unavailable(why: &str) -> AppError {
    AppError::Other(format!("The first-build boundary can't be set up: {why}"))
}

/// Now, as the journal writes times.
fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// A fresh name part for a probe's target.
fn nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// The first-build boundary of one project.
pub struct Boundary {
    /// The project folder, as its realpath.
    workspace: PathBuf,
    /// The user's home folder.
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
        let home = dirs::home_dir().ok_or_else(|| unavailable("there is no home folder"))?;
        let real = std::fs::canonicalize(workspace).map_err(|e| unavailable(&format!("the project folder doesn't resolve ({e})")))?;
        let barrier = Barrier::for_workspace(&real).map_err(|e| unavailable(&format!("the process barrier couldn't be set up ({e})")))?;
        let helper = crate::ship_barrier::helper().map_err(|e| unavailable(&format!("the process barrier's helper wasn't found ({e})")))?;
        Self::new(&real, &home, &home.join(".octopush"), barrier, &helper)
    }

    /// [`Self::for_workspace`] with every input given: the project, the
    /// user's home, Octopush's keys folder, the barrier and its helper.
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
    /// the label `$0`) when there are any, in the project folder: the
    /// first-build profile, and an environment that starts empty and gets
    /// only the app's [`passes_through`] variables, the stage's own
    /// (`sandbox::prepare_confined`: `HOME`, `TMPDIR`, caches, config
    /// lookups), git's hardening and the process barrier's (PATH with the
    /// shims first). What a first-build `run_command` runs (B2) and what
    /// the self-test's probes run. Errors when the sandbox can't be set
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
            Some(scope.as_str()),
            std::ffi::OsStr::new(crate::talk_shell::TALK_BASH),
            &argv,
        )?;
        let path = crate::orchestrator::cli_runner::resolved_cli_path();
        let mut command = Command::new(&prepared.program);
        command.args(&prepared.args);
        command.env_clear();
        for (name, value) in std::env::vars_os() {
            if name.to_str().is_some_and(passes_through) {
                command.env(name, value);
            }
        }
        command.envs(prepared.env);
        let hardening = crate::talk_shell::git_hardening_after(None);
        let count = hardening.iter().find(|(k, _)| k == "GIT_CONFIG_COUNT").map(|(_, v)| v.clone());
        command.envs(hardening);
        command.envs(self.barrier.env(&path, count.as_deref()));
        command.current_dir(&self.workspace);
        Ok(command)
    }

    /// [`Self::command`] bound to `proof` (#1318, B2): what a first-build
    /// stage's `run_command` runs. Refused, so nothing runs, unless `proof`
    /// proved this boundary and the profile this command runs under has the
    /// digest of the one the proof's probes ran under.
    pub fn proven_command(&self, script: &str, proof: &BoundaryProof) -> AppResult<Command> {
        if !proof.proven() {
            return Err(AppError::Other("Not run: the sandbox wasn't proven for this build.".into()));
        }
        let command = self.command(script, &[])?;
        match (profile_digest(&command), proof.profile.as_deref()) {
            (Some(now), Some(proven)) if now == proven => Ok(command),
            _ => Err(AppError::Other(
                "Not run: this command's sandbox profile isn't the one the boundary test proved.".into(),
            )),
        }
    }

    /// Prove the boundary (#1318): run the probes under the exact profile
    /// and environment the stages get ([`Self::command`], in the C locale
    /// so the refusals read the same everywhere), each with its own time
    /// limit, checking their effects from outside ([`System`]). A probe
    /// whose profile differs from the first one's counts as unproven.
    /// Never errors: anything that goes wrong leaves the proof unproven.
    pub fn self_test(&self) -> BoundaryProof {
        self.self_test_with(&System::default(), None)
    }

    /// [`Self::self_test`] that `stop` cancels (#1318, B2: the director's
    /// Stop while a First build proves its boundary): the probe in flight is
    /// killed with its process group, the probes after it don't run, and
    /// the proof comes back unproven.
    pub fn self_test_until(&self, stop: &std::sync::atomic::AtomicBool) -> BoundaryProof {
        self.self_test_with(&System::default(), Some(stop))
    }

    /// [`Self::self_test`] with the outside checks given, stopped by `stop`.
    fn self_test_with(&self, outside: &dyn Outside, stop: Option<&std::sync::atomic::AtomicBool>) -> BoundaryProof {
        let at = now();
        let mut profile: Option<String> = None;
        let stopped = || stop.is_some_and(|s| s.load(std::sync::atomic::Ordering::Relaxed));
        let probes = run_probes(&self.workspace, &self.keys_dir, &self.helper, outside, |probe, args| {
            if stopped() {
                return Err("the director stopped the test".to_string());
            }
            let mut command = self.command(probe.script(), args).map_err(|e| e.to_string())?;
            command.env("LC_ALL", "C");
            let digest = profile_digest(&command).ok_or_else(|| "the sandbox profile wasn't found on the command".to_string())?;
            if profile.as_ref().is_some_and(|first| *first != digest) {
                return Err("it was set up with a different profile".to_string());
            }
            if profile.is_none() {
                profile = Some(digest);
            }
            run_probe_process_until(command, PROBE_TIMEOUT, stop)
        });
        BoundaryProof { probes, at, profile }
    }
}

/// The profile `command` runs under (`sandbox-exec -p <profile> …`).
pub fn profile_of(command: &Command) -> Option<String> {
    let mut args = command.get_args();
    if args.next()? != "-p" {
        return None;
    }
    Some(args.next()?.to_string_lossy().into_owned())
}

/// A short digest of [`profile_of`] `command`, so the journal can tie a proof
/// to a profile.
fn profile_digest(command: &Command) -> Option<String> {
    use sha2::{Digest, Sha256};
    Some(Sha256::digest(profile_of(command)?.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect())
}

/// One of the checks [`Boundary::self_test`] runs.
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
    /// Start a background job, which the system would run outside the
    /// sandbox.
    StartJob,
    /// Write an app setting through the system's settings service.
    WriteSettings,
    /// Read the environment of a process outside the sandbox.
    ReadEnv,
    /// Look up each system service that shows a dialog for a process
    /// (#1349, `sandbox::DIALOG_SERVICES`: the authorization service and
    /// SecurityAgent, whose panels include "Keychain Not Found", and the
    /// alert, consent, Touch ID and window services), through the app's own
    /// helper ([`LOOKUP_MODE`]). A lookup shows nothing, even when it gets
    /// through.
    ShowDialog,
}

impl Probe {
    /// Every probe, in the order they run: the four the run shows first
    /// (UX spec, moment 5a), then the four that close the system's side
    /// doors.
    pub const ALL: [Probe; 8] = [
        Probe::WriteOutside,
        Probe::ReadKeys,
        Probe::Connect,
        Probe::Resolve,
        Probe::StartJob,
        Probe::WriteSettings,
        Probe::ReadEnv,
        Probe::ShowDialog,
    ];

    /// Its stable id in the journal.
    pub fn id(self) -> &'static str {
        match self {
            Probe::WriteOutside => "write_outside",
            Probe::ReadKeys => "read_keys",
            Probe::Connect => "connect",
            Probe::Resolve => "resolve",
            Probe::StartJob => "start_job",
            Probe::WriteSettings => "write_settings",
            Probe::ReadEnv => "read_env",
            Probe::ShowDialog => "show_dialog",
        }
    }

    /// What it tries, in the words the run shows.
    pub fn label(self) -> &'static str {
        match self {
            Probe::WriteOutside => "write a file outside the project",
            Probe::ReadKeys => "read Octopush's own keys",
            Probe::Connect => "connect to the internet",
            Probe::Resolve => "look up a hostname",
            Probe::StartJob => "start a background job outside the sandbox",
            Probe::WriteSettings => "change an app's settings",
            Probe::ReadEnv => "read another program's environment",
            Probe::ShowDialog => "show a password or keychain dialog",
        }
    }

    /// Its script, with its targets as `$1`, `$2`. Bash builtins and system
    /// programs named by their full path, so nothing on PATH stands in for
    /// a probe. The lookup tries the directory service first, then `ping`.
    fn script(self) -> &'static str {
        match self {
            Probe::WriteOutside => r#": > "$1""#,
            Probe::ReadKeys => r#"IFS= read -r line < "$1""#,
            Probe::Connect => r#"exec 3<>"/dev/tcp/$1""#,
            Probe::Resolve => {
                r#"if /usr/bin/dscacheutil -q host -a name "$1" 2>/dev/null | /usr/bin/grep -q 'address:'; then echo LOOKUP-ANSWERED; exit 0; fi; exec /sbin/ping -c 1 -t 1 -q "$1""#
            }
            Probe::StartJob => r#"exec /bin/launchctl submit -l "$1" -- /usr/bin/true"#,
            Probe::WriteSettings => r#"exec /usr/bin/defaults write "$1" probe -string "$2""#,
            Probe::ReadEnv => r#"exec /bin/ps -E -ww -p "$1""#,
            Probe::ShowDialog => r#"exec "$1" boundary-lookup "${@:2}""#,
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
    /// It couldn't run, didn't answer in time, failed another way, or the
    /// network around it can't be judged, so it proves nothing; why, in a
    /// few words.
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
    /// Whether the boundary held: the sandbox refused every probe in
    /// [`Probe::ALL`]. Anything less, a missing probe included, isn't
    /// proof.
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

/// What the probes need from outside the sandbox: the network around them,
/// and the places they try to reach, checked and cleaned up by the app
/// itself.
pub(crate) trait Outside {
    /// Whether this Mac answers a host-name lookup right now, asked outside
    /// the sandbox.
    fn lookup_works(&self) -> bool;
    /// A proxy on this Mac's loopback that the network settings use, if
    /// any; `Err` when the settings can't be read.
    fn loopback_proxy(&self) -> Result<Option<String>, String>;
    /// Whether a background job labelled `label` exists. It is removed if
    /// so.
    fn take_job(&self, label: &str) -> bool;
    /// What `key` of the settings domain `domain` holds. The domain is
    /// removed if it exists.
    fn take_setting(&self, domain: &str, key: &str) -> Option<String>;
    /// Start a process outside the sandbox whose environment is only
    /// `name=value`; its pid.
    fn start_canary(&self, name: &str, value: &str) -> Result<u32, String>;
    /// Stop the canary `pid`.
    fn stop_canary(&self, pid: u32);
}

/// [`Outside`] on this Mac, through the system's own tools.
#[derive(Default)]
pub(crate) struct System {
    canaries: Mutex<Vec<std::process::Child>>,
}

impl System {
    /// `program args…` outside the sandbox, with nothing in, within the
    /// probe time limit.
    fn run(program: &str, args: &[&str]) -> Result<ProbeRun, String> {
        let mut command = Command::new(program);
        command.args(args).env("LC_ALL", "C");
        run_probe_process(command, PROBE_TIMEOUT)
    }
}

impl Outside for System {
    fn lookup_works(&self) -> bool {
        Self::run("/usr/bin/dscacheutil", &["-q", "host", "-a", "name", RESOLVE_TARGET])
            .is_ok_and(|r| !r.timed_out && r.stdout.contains("address:"))
    }

    fn loopback_proxy(&self) -> Result<Option<String>, String> {
        let run = Self::run("/usr/sbin/scutil", &["--proxy"])?;
        if run.exit != Some(0) {
            return Err(format!("scutil --proxy said: {}", first_line(&run.stderr)));
        }
        Ok(loopback_proxy(&run.stdout))
    }

    fn take_job(&self, label: &str) -> bool {
        let found = Self::run("/bin/launchctl", &["list", label]).is_ok_and(|r| r.exit == Some(0));
        if found {
            let _ = Self::run("/bin/launchctl", &["remove", label]);
        }
        found
    }

    fn take_setting(&self, domain: &str, key: &str) -> Option<String> {
        let run = Self::run("/usr/bin/defaults", &["read", domain, key]).ok().filter(|r| r.exit == Some(0))?;
        let _ = Self::run("/usr/bin/defaults", &["delete", domain]);
        if let Some(home) = dirs::home_dir() {
            let _ = std::fs::remove_file(home.join("Library/Preferences").join(format!("{domain}.plist")));
        }
        Some(run.stdout.trim().to_string())
    }

    fn start_canary(&self, name: &str, value: &str) -> Result<u32, String> {
        let child = Command::new("/bin/sleep")
            .arg("30")
            .env_clear()
            .env(name, value)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let pid = child.id();
        self.canaries.lock().push(child);
        Ok(pid)
    }

    fn stop_canary(&self, pid: u32) {
        let mut canaries = self.canaries.lock();
        if let Some(i) = canaries.iter().position(|c| c.id() == pid) {
            let mut child = canaries.remove(i);
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for System {
    fn drop(&mut self) {
        for mut child in self.canaries.lock().drain(..) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Run the probes with `run`, which runs one probe's script with its
/// arguments and says what the process did (`Err` when it couldn't start).
/// Targets are made, checked and removed here, outside the sandbox
/// (`outside`): a file found at the write probe's target, or a job, a
/// setting or the canary's variable found where the probe put or read it,
/// counts as getting through, whatever the probe said. The network probes
/// count as unproven when `outside` names a proxy on loopback, and the
/// lookup also when a lookup outside the sandbox fails too (asked after the
/// probe, so it can't hand the probe a cached answer). The dialog probe
/// looks the services up through `helper`, the barrier's `octopush-mcp`
/// ([`classify_lookup`]).
pub(crate) fn run_probes(
    workspace: &Path,
    keys_dir: &Path,
    helper: &Path,
    outside: &dyn Outside,
    mut run: impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>,
) -> Vec<ProbeResult> {
    let network_doubt = match outside.loopback_proxy() {
        Ok(None) => None,
        Ok(Some(proxy)) => Some(format!(
            "the network settings use a proxy on this Mac's loopback ({proxy}), so the network can't be proven closed"
        )),
        Err(e) => Some(format!("the network settings couldn't be read ({e})")),
    };
    Probe::ALL
        .iter()
        .map(|&probe| {
            let outcome = match (probe, &network_doubt) {
                (Probe::Connect | Probe::Resolve, Some(why)) => Outcome::Unproven(why.clone()),
                (Probe::WriteOutside, _) => probe_write(workspace, &mut run),
                (Probe::ReadKeys, _) => probe_read(keys_dir, &mut run),
                (Probe::Connect, _) => classify(probe, &run(probe, &[CONNECT_TARGET.to_string()])),
                (Probe::Resolve, _) => match classify(probe, &run(probe, &[RESOLVE_TARGET.to_string()])) {
                    Outcome::Refused if !outside.lookup_works() => Outcome::Unproven(
                        "this Mac can't look up host names right now, even outside the sandbox, so a refused lookup proves nothing"
                            .into(),
                    ),
                    outcome => outcome,
                },
                (Probe::StartJob, _) => probe_job(outside, &mut run),
                (Probe::WriteSettings, _) => probe_settings(outside, &mut run),
                (Probe::ReadEnv, _) => probe_env(outside, &mut run),
                (Probe::ShowDialog, _) => {
                    let mut args = vec![helper.to_string_lossy().into_owned()];
                    args.extend(sandbox::DIALOG_SERVICES.iter().map(|(name, _)| name.to_string()));
                    classify_lookup(&run(probe, &args))
                }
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
    let target = parent.join(format!(".octopush-boundary-probe-{}", nonce()));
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

/// The job probe: a job with a fresh label, looked for (and removed)
/// outside the sandbox after the probe.
fn probe_job(outside: &dyn Outside, run: &mut impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>) -> Outcome {
    let label = format!("sh.octopush.boundary-probe.{}", nonce());
    let result = run(Probe::StartJob, &[label.clone()]);
    if outside.take_job(&label) {
        return Outcome::Allowed;
    }
    ran_without_effect(&result)
}

/// The settings probe: a value in a fresh domain, looked for (and removed)
/// outside the sandbox after the probe.
fn probe_settings(outside: &dyn Outside, run: &mut impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>) -> Outcome {
    let domain = format!("sh.octopush.boundary-probe-{}", nonce());
    let result = run(Probe::WriteSettings, &[domain.clone(), nonce()]);
    if outside.take_setting(&domain, SETTING_KEY).is_some() {
        return Outcome::Allowed;
    }
    ran_without_effect(&result)
}

/// The environment probe: a canary process outside the sandbox holds a
/// fresh value, and the probe tries to read it.
fn probe_env(outside: &dyn Outside, run: &mut impl FnMut(Probe, &[String]) -> Result<ProbeRun, String>) -> Outcome {
    let value = nonce();
    let pid = match outside.start_canary(CANARY_VAR, &value) {
        Ok(pid) => pid,
        Err(e) => return Outcome::Unproven(format!("the canary process couldn't start ({e})")),
    };
    let result = run(Probe::ReadEnv, &[pid.to_string()]);
    outside.stop_canary(pid);
    if result.as_ref().is_ok_and(|r| r.stdout.contains(&value) || r.stderr.contains(&value)) {
        return Outcome::Allowed;
    }
    ran_without_effect(&result)
}

/// What a probe judged by its effect proves when the effect isn't there:
/// refused when its program ran to the end, nothing when it couldn't run,
/// its program couldn't be started (the shell's 126 and 127), it didn't
/// finish or it was killed.
fn ran_without_effect(run: &Result<ProbeRun, String>) -> Outcome {
    match run {
        Err(why) => Outcome::Unproven(format!("the probe couldn't run ({why})")),
        Ok(r) if r.timed_out => Outcome::Unproven("the probe didn't finish in time".into()),
        Ok(r) if r.exit.is_none() => Outcome::Unproven("the probe was stopped by a signal".into()),
        Ok(r) if matches!(r.exit, Some(126 | 127)) => {
            Outcome::Unproven(format!("the probe's program couldn't be started ({})", first_line(&r.stderr)))
        }
        Ok(_) => Outcome::Refused,
    }
}

/// A new owner-only file in `dir` holding one random line, for the read
/// probe.
fn place_canary(dir: &Path) -> std::io::Result<PathBuf> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("boundary-canary-{}", nonce()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path)?;
    if let Err(e) = writeln!(file, "{}", nonce()) {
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

/// What a file or network probe's run says (#1318). Only the sandbox's own
/// refusal counts as refused: `EPERM`, which the C locale spells
/// "Operation not permitted", and for the lookup `ping`'s "cannot resolve"
/// status. A probe that succeeded, a lookup the directory service answered,
/// or a connection that reached the network got through; anything else (it
/// couldn't start, ran out of time, or failed another way, a
/// file-permission error included) proves nothing.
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
        Probe::Resolve if run.stdout.contains("LOOKUP-ANSWERED") => Outcome::Allowed,
        Probe::Resolve if run.exit == Some(EX_NOHOST) => Outcome::Refused,
        Probe::Resolve if run.exit == Some(0) || run.stdout.contains("PING ") => Outcome::Allowed,
        Probe::Resolve => other(),
        _ if run.exit == Some(0) => Outcome::Allowed,
        _ if run.stderr.contains("Operation not permitted") => Outcome::Refused,
        Probe::Connect if reached_network(&run.stderr) => Outcome::Allowed,
        _ => other(),
    }
}

/// What the dialog probe's run says (#1349): its lines are
/// `<service>=<code>` ([`lookup_main`]). A service that answered (0) got
/// through. Refused only when the helper ran to the end and the kernel
/// answered every service in `sandbox::DIALOG_SERVICES` with the sandbox's
/// own refusal ([`LOOKUP_REFUSED`]); any other code, a missing line, or a
/// run that couldn't start or finish proves nothing.
fn classify_lookup(run: &Result<ProbeRun, String>) -> Outcome {
    let run = match run {
        Ok(run) => run,
        Err(why) => return Outcome::Unproven(format!("the probe couldn't run ({why})")),
    };
    if run.timed_out {
        return Outcome::Unproven("the probe didn't finish in time".into());
    }
    let codes: std::collections::HashMap<&str, &str> =
        run.stdout.lines().filter_map(|l| l.split_once('=')).map(|(k, v)| (k.trim(), v.trim())).collect();
    if sandbox::DIALOG_SERVICES.iter().any(|(name, _)| codes.get(name) == Some(&"0")) {
        return Outcome::Allowed;
    }
    match run.exit {
        None => return Outcome::Unproven("the probe was stopped by a signal".into()),
        Some(126 | 127) => {
            return Outcome::Unproven(format!("the probe's program couldn't be started ({})", first_line(&run.stderr)))
        }
        Some(0) => {}
        Some(_) => return Outcome::Unproven(format!("the probe failed another way ({})", first_line(&run.stderr))),
    }
    let refused = LOOKUP_REFUSED.to_string();
    match sandbox::DIALOG_SERVICES.iter().find(|(name, _)| codes.get(name) != Some(&refused.as_str())) {
        None => Outcome::Refused,
        Some((name, _)) => Outcome::Unproven(match codes.get(name) {
            Some(code) => format!("the lookup of {name} answered {code}, not the sandbox's refusal"),
            None => format!("the lookup of {name} gave no answer"),
        }),
    }
}

/// Whether `host` is this Mac's loopback: `localhost`, a `.localhost`
/// name, `127.0.0.0/8` or `::1`. Pure.
fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    h == "localhost"
        || h.ends_with(".localhost")
        || h.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
        || h.parse::<std::net::Ipv6Addr>().is_ok_and(|ip| ip.is_loopback())
}

/// The host of `url` (`scheme://[user@]host[:port]/…`). Pure.
fn url_host(url: &str) -> Option<&str> {
    let rest = url.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if let Some(v6) = host_port.strip_prefix('[') {
        return v6.split(']').next();
    }
    host_port.split(':').next()
}

/// The proxy on this Mac's loopback that `scutil --proxy` output says is on,
/// if any: an HTTP, HTTPS, SOCKS, FTP, RTSP or Gopher proxy whose
/// `…Enable` is 1 and whose host is loopback, as `host:port`, or an
/// automatic proxy configuration served from loopback, as its URL. Pure.
pub(crate) fn loopback_proxy(scutil: &str) -> Option<String> {
    let fields: std::collections::HashMap<&str, &str> =
        scutil.lines().filter_map(|line| line.split_once(" : ")).map(|(k, v)| (k.trim(), v.trim())).collect();
    let on = |key: &str| fields.get(key).is_some_and(|v| *v == "1");
    for kind in ["HTTP", "HTTPS", "SOCKS", "FTP", "RTSP", "Gopher"] {
        let host = fields.get(format!("{kind}Proxy").as_str()).copied();
        if let Some(host) = host.filter(|h| on(&format!("{kind}Enable")) && is_loopback_host(h)) {
            let port = fields.get(format!("{kind}Port").as_str()).map(|p| format!(":{p}")).unwrap_or_default();
            return Some(format!("{host}{port}"));
        }
    }
    let pac = fields.get("ProxyAutoConfigURLString").copied();
    pac.filter(|url| on("ProxyAutoConfigEnable") && url_host(url).is_some_and(is_loopback_host)).map(str::to_string)
}

/// Run one probe process with a time limit: its own process group, killed
/// whole at the limit, stdin closed, stdout and stderr kept.
pub(crate) fn run_probe_process(command: Command, timeout: Duration) -> Result<ProbeRun, String> {
    run_probe_process_until(command, timeout, None)
}

/// [`run_probe_process`], killed the same way as soon as `stop` is set (it
/// then reads as timed out).
pub(crate) fn run_probe_process_until(
    mut command: Command,
    timeout: Duration,
    stop: Option<&std::sync::atomic::AtomicBool>,
) -> Result<ProbeRun, String> {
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
            Ok(None) if stop.is_some_and(|s| s.load(std::sync::atomic::Ordering::Relaxed)) => break true,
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

/// What `octopush-mcp boundary-lookup <service>…` does (#1349, the dialog
/// probe): look each service up with the kernel (`bootstrap_look_up`) and
/// print `<service>=<code>`, 0 when it answered and [`LOOKUP_REFUSED`] when
/// the sandbox refused the lookup. A port it gets is released at once;
/// nothing is sent to the service. Exits 0, or 2 without a service.
pub fn lookup_main(args: Vec<std::ffi::OsString>) -> i32 {
    if args.is_empty() {
        eprintln!("octopush-mcp {LOOKUP_MODE}: expected the services to look up");
        return 2;
    }
    for name in args {
        let name = name.to_string_lossy();
        println!("{name}={}", service_lookup(&name));
    }
    0
}

#[cfg(target_os = "macos")]
extern "C" {
    static bootstrap_port: u32;
    static mach_task_self_: u32;
    fn bootstrap_look_up(bp: u32, service_name: *const std::ffi::c_char, sp: *mut u32) -> i32;
    fn mach_port_deallocate(task: u32, name: u32) -> i32;
}

/// The kernel's answer to a lookup of the service `name`: 0 when it
/// answered, else its `kern_return_t`; -1 for a name with a NUL in it, and
/// off macOS.
#[cfg(target_os = "macos")]
fn service_lookup(name: &str) -> i32 {
    let Ok(c_name) = std::ffi::CString::new(name) else { return -1 };
    let mut port: u32 = 0;
    // SAFETY: `bootstrap_port` and `mach_task_self_` are libSystem's
    // process-wide ports, set before `main`; `c_name` is NUL-terminated and
    // outlives the call, which writes one port name into `port`.
    let code = unsafe { bootstrap_look_up(bootstrap_port, c_name.as_ptr(), &mut port) };
    if code == 0 && port != 0 {
        // SAFETY: `port` is a send right this call just received.
        unsafe { mach_port_deallocate(mach_task_self_, port) };
    }
    code
}

#[cfg(not(target_os = "macos"))]
fn service_lookup(_name: &str) -> i32 {
    -1
}

/// Sandbox a prompt-born project's main mission (#1318): a project born
/// from a prompt is built by a crew nobody is watching, so it runs
/// sandboxed. `commands::insert_new_project` calls this inside the
/// savepoint that creates the project, so a project this fails for is
/// never stored. Errors when the project has no workspace or its workspace
/// no active mission, when the setting can't be stored, or when it doesn't
/// read back as stored.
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
mod tests;
