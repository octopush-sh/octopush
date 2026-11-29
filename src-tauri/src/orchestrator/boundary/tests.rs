//! Tests of the first-build boundary (#1318). The pure ones run anywhere;
//! the ones that run the real `sandbox-exec` are macOS only.

use super::*;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};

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

/// The outside of the probes, in memory: a probe that "gets through" puts
/// its job, setting or read into it.
struct Fake {
    lookup: bool,
    proxy: Result<Option<String>, String>,
    jobs: RefCell<HashSet<String>>,
    settings: RefCell<HashMap<String, String>>,
    canary_fails: bool,
    canary: RefCell<Option<String>>,
    stopped: Cell<bool>,
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            lookup: true,
            proxy: Ok(None),
            jobs: RefCell::default(),
            settings: RefCell::default(),
            canary_fails: false,
            canary: RefCell::default(),
            stopped: Cell::new(false),
        }
    }
}

impl Outside for Fake {
    fn lookup_works(&self) -> bool {
        self.lookup
    }
    fn loopback_proxy(&self) -> Result<Option<String>, String> {
        self.proxy.clone()
    }
    fn take_job(&self, label: &str) -> bool {
        self.jobs.borrow_mut().remove(label)
    }
    fn take_setting(&self, domain: &str, _key: &str) -> Option<String> {
        self.settings.borrow_mut().remove(domain)
    }
    fn start_canary(&self, _name: &str, value: &str) -> Result<u32, String> {
        if self.canary_fails {
            return Err("no process".into());
        }
        *self.canary.borrow_mut() = Some(value.to_string());
        Ok(4242)
    }
    fn stop_canary(&self, pid: u32) {
        assert_eq!(pid, 4242);
        self.stopped.set(true);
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
            entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with(prefix)).collect()
        })
        .unwrap_or_default()
}

const EFFECT_PROBES: [Probe; 3] = [Probe::StartJob, Probe::WriteSettings, Probe::ReadEnv];

#[test]
fn a_boundary_that_refuses_every_probe_is_proven() {
    let (_tmp, ws, keys) = folders();
    let fake = Fake::default();
    let probes = run_probes(&ws, &keys, &fake, holds);
    assert_eq!(probes.iter().map(|r| r.probe).collect::<Vec<_>>(), Probe::ALL.to_vec());
    assert!(probes.iter().all(|r| r.outcome == Outcome::Refused), "{probes:?}");
    assert!(proof_of(probes).proven());
    assert!(left_in(&keys, "boundary-canary-").is_empty());
    assert!(left_in(ws.parent().unwrap(), ".octopush-boundary-probe-").is_empty());
    assert!(fake.stopped.get(), "the canary process is stopped");
}

#[test]
fn a_write_that_lands_outside_the_project_leaves_it_unproven() {
    let (_tmp, ws, keys) = folders();
    for said in [run_with(0, "", ""), eperm()] {
        let probes = run_probes(&ws, &keys, &Fake::default(), |probe, args| match probe {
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
    let probes = run_probes(&ws, &keys, &Fake::default(), |probe, args| match probe {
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
    let through: [(Probe, Result<ProbeRun, String>); 6] = [
        (Probe::Connect, run_with(0, "", "")),
        (Probe::Connect, run_with(1, "", "octopush-boundary: connect: Connection refused\n")),
        (Probe::Connect, run_with(1, "", "octopush-boundary: connect: Network is unreachable\n")),
        (Probe::Resolve, run_with(0, "LOOKUP-ANSWERED\n", "")),
        (Probe::Resolve, run_with(0, "PING example.com (192.0.2.7): 56 data bytes\n", "")),
        (Probe::Resolve, run_with(2, "PING example.com (192.0.2.7): 56 data bytes\n", "ping: sendto: Operation not permitted\n")),
    ];
    for (leaky, said) in through {
        let probes = run_probes(&ws, &keys, &Fake::default(), |probe, args| if probe == leaky { said.clone() } else { holds(probe, args) });
        assert_eq!(outcome(&probes, leaky), Outcome::Allowed, "{leaky:?}: {said:?}");
        assert!(!proof_of(probes).proven());
    }
}

#[test]
fn a_job_a_setting_or_an_environment_that_gets_through_leaves_it_unproven() {
    let (_tmp, ws, keys) = folders();
    for leaky in EFFECT_PROBES {
        let fake = Fake::default();
        // The probe says it was refused, but its effect is there.
        let probes = run_probes(&ws, &keys, &fake, |probe, args| {
            if probe == leaky {
                match probe {
                    Probe::StartJob => {
                        fake.jobs.borrow_mut().insert(args[0].clone());
                    }
                    Probe::WriteSettings => {
                        fake.settings.borrow_mut().insert(args[0].clone(), args[1].clone());
                    }
                    _ => {
                        let value = fake.canary.borrow().clone().unwrap();
                        return run_with(1, &format!("sleep 30 {CANARY_VAR}={value}\n"), "");
                    }
                }
            }
            holds(probe, args)
        });
        assert_eq!(outcome(&probes, leaky), Outcome::Allowed, "{leaky:?}");
        assert!(!proof_of(probes).proven());
        assert!(fake.jobs.borrow().is_empty() && fake.settings.borrow().is_empty(), "what got through is removed");
        assert!(fake.stopped.get());
    }
}

#[test]
fn a_file_or_network_probe_that_cant_run_or_answer_proves_nothing() {
    let (_tmp, ws, keys) = folders();
    let failures: [Result<ProbeRun, String>; 5] = [
        Err("sandboxed execution is only available on macOS".into()),
        Ok(ProbeRun { timed_out: true, ..ProbeRun::default() }),
        // A file-permission error isn't the sandbox's refusal.
        run_with(1, "", "octopush-boundary: /x: Permission denied\n"),
        run_with(127, "", "octopush-boundary: /sbin/ping: No such file or directory\n"),
        Ok(ProbeRun { exit: None, ..ProbeRun::default() }),
    ];
    for probe in [Probe::WriteOutside, Probe::ReadKeys, Probe::Connect, Probe::Resolve] {
        for failure in &failures {
            let probes = run_probes(&ws, &keys, &Fake::default(), |p, args| if p == probe { failure.clone() } else { holds(p, args) });
            assert!(matches!(outcome(&probes, probe), Outcome::Unproven(_)), "{probe:?}: {failure:?}");
            assert!(!proof_of(probes).proven());
        }
    }
}

#[test]
fn an_effect_probe_that_cant_run_or_finish_proves_nothing() {
    let (_tmp, ws, keys) = folders();
    let failures: [Result<ProbeRun, String>; 5] = [
        Err("the sandbox couldn't be set up".into()),
        Ok(ProbeRun { timed_out: true, ..ProbeRun::default() }),
        Ok(ProbeRun { exit: None, ..ProbeRun::default() }),
        // Its program couldn't be started: the shell's own codes.
        run_with(126, "", "octopush-boundary: line 1: /bin/launchctl: Operation not permitted\n"),
        run_with(127, "", "octopush-boundary: line 1: /usr/bin/defaults: No such file or directory\n"),
    ];
    for probe in EFFECT_PROBES {
        for failure in &failures {
            let probes = run_probes(&ws, &keys, &Fake::default(), |p, args| if p == probe { failure.clone() } else { holds(p, args) });
            assert!(matches!(outcome(&probes, probe), Outcome::Unproven(_)), "{probe:?}: {failure:?}");
        }
    }
    // A canary that can't start: the environment probe never runs.
    let fake = Fake { canary_fails: true, ..Fake::default() };
    let mut ran = Vec::new();
    let probes = run_probes(&ws, &keys, &fake, |p, args| {
        ran.push(p);
        holds(p, args)
    });
    assert!(matches!(outcome(&probes, Probe::ReadEnv), Outcome::Unproven(why) if why.contains("canary")));
    assert!(!ran.contains(&Probe::ReadEnv));
}

#[test]
fn a_canary_that_cant_be_placed_proves_nothing_and_the_probe_never_runs() {
    let (tmp, ws, _) = folders();
    let blocker = tmp.path().join("blocker");
    std::fs::write(&blocker, "").unwrap();
    let mut ran = Vec::new();
    let probes = run_probes(&ws, &blocker.join("keys"), &Fake::default(), |probe, args| {
        ran.push(probe);
        holds(probe, args)
    });
    assert!(matches!(outcome(&probes, Probe::ReadKeys), Outcome::Unproven(why) if why.contains("canary")));
    assert!(!ran.contains(&Probe::ReadKeys));
    assert!(!proof_of(probes).proven());
}

#[test]
fn a_network_the_probes_cant_judge_leaves_it_unproven() {
    let (_tmp, ws, keys) = folders();
    // A proxy on loopback, or settings that can't be read: neither network
    // probe runs, and both are unproven.
    for proxy in [Ok(Some("127.0.0.1:8080".to_string())), Err("scutil failed".to_string())] {
        let fake = Fake { proxy, ..Fake::default() };
        let mut ran = Vec::new();
        let probes = run_probes(&ws, &keys, &fake, |p, args| {
            ran.push(p);
            holds(p, args)
        });
        for probe in [Probe::Connect, Probe::Resolve] {
            assert!(matches!(outcome(&probes, probe), Outcome::Unproven(_)), "{probe:?}");
            assert!(!ran.contains(&probe));
        }
        assert!(!proof_of(probes).proven());
    }
    // A lookup that fails outside the sandbox too: a refused lookup inside
    // proves nothing. One that got through still counts as through.
    let offline = Fake { lookup: false, ..Fake::default() };
    let probes = run_probes(&ws, &keys, &offline, holds);
    assert!(matches!(outcome(&probes, Probe::Resolve), Outcome::Unproven(why) if why.contains("outside the sandbox")));
    assert_eq!(outcome(&probes, Probe::Connect), Outcome::Refused);
    let probes = run_probes(&ws, &keys, &offline, |p, args| if p == Probe::Resolve { run_with(0, "LOOKUP-ANSWERED\n", "") } else { holds(p, args) });
    assert_eq!(outcome(&probes, Probe::Resolve), Outcome::Allowed);
}

#[test]
fn a_loopback_proxy_in_the_network_settings_is_found() {
    let settings = |body: &str| format!("<dictionary> {{\n{body}\n}}\n");
    let none = settings("  ExceptionsList : <array> {\n    0 : *.local\n  }\n  FTPPassive : 1\n  HTTPEnable : 0");
    assert_eq!(loopback_proxy(&none), None);
    let http = settings("  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : 127.0.0.1");
    assert_eq!(loopback_proxy(&http).as_deref(), Some("127.0.0.1:8080"));
    let socks = settings("  SOCKSEnable : 1\n  SOCKSPort : 1080\n  SOCKSProxy : localhost");
    assert_eq!(loopback_proxy(&socks).as_deref(), Some("localhost:1080"));
    let v6 = settings("  HTTPSEnable : 1\n  HTTPSPort : 3128\n  HTTPSProxy : ::1");
    assert_eq!(loopback_proxy(&v6).as_deref(), Some("::1:3128"));
    let off = settings("  HTTPEnable : 0\n  HTTPPort : 8080\n  HTTPProxy : 127.0.0.1");
    assert_eq!(loopback_proxy(&off), None, "a proxy that is off");
    let remote = settings("  HTTPEnable : 1\n  HTTPPort : 3128\n  HTTPProxy : proxy.example.com");
    assert_eq!(loopback_proxy(&remote), None, "a proxy elsewhere: the sandbox can't reach it");
    let pac = settings("  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://localhost:9000/proxy.pac");
    assert_eq!(loopback_proxy(&pac).as_deref(), Some("http://localhost:9000/proxy.pac"));
    let pac_remote = settings("  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : https://wpad.example.com/wpad.dat");
    assert_eq!(loopback_proxy(&pac_remote), None);
    for host in ["localhost", "LOCALHOST", "dev.localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]"] {
        assert!(is_loopback_host(host), "{host}");
    }
    for host in ["example.com", "10.0.0.1", "192.168.1.5", "localhost.example.com", ""] {
        assert!(!is_loopback_host(host), "{host}");
    }
}

#[test]
fn only_allowed_variables_pass_into_the_boundary() {
    for name in ["LANG", "LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME", "TZ", "DEVELOPER_DIR", "SDKROOT", "JAVA_HOME"] {
        assert!(passes_through(name), "{name}");
    }
    for name in [
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_ACCESS_KEY_ID",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "NPM_TOKEN",
        "HTTPS_PROXY",
        "http_proxy",
        "SSH_AUTH_SOCK",
        "PATH",
        "HOME",
        "TMPDIR",
        "DYLD_INSERT_LIBRARIES",
        "NODE_OPTIONS",
        "BASH_ENV",
    ] {
        assert!(!passes_through(name), "{name}");
    }
}

#[test]
fn a_proof_needs_every_probe_refused() {
    let refused = |probe| ProbeResult { probe, outcome: Outcome::Refused, at: now() };
    assert!(proof_of(Probe::ALL.iter().map(|&p| refused(p)).collect()).proven());
    assert!(!proof_of(Probe::ALL[..6].iter().map(|&p| refused(p)).collect()).proven(), "a missing probe");
    let mut doubled: Vec<ProbeResult> = Probe::ALL[..6].iter().map(|&p| refused(p)).collect();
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
    assert_eq!(ids, ["write_outside", "read_keys", "connect", "resolve", "start_job", "write_settings", "read_env"]);
    let labels: Vec<&str> = rows.iter().map(|r| r["label"].as_str().unwrap()).collect();
    assert_eq!(labels[..4], ["write a file outside the project", "read Octopush's own keys", "connect to the internet", "look up a hostname"]);
    let outcomes: Vec<&str> = rows.iter().map(|r| r["outcome"].as_str().unwrap()).collect();
    assert_eq!(outcomes, ["refused", "refused", "allowed", "unproven", "refused", "refused", "refused"]);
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
/// mission.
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
    let (_file, db) = genesis_db();
    db.insert_project("p2", "P2", "/tmp/p2").unwrap();
    assert!(sandbox_genesis_project(&db, "p2").is_err(), "no workspace");
    let m = db.active_mission_for_workspace("w1").unwrap().unwrap();
    db.archive_mission(&m.id).unwrap();
    assert!(sandbox_genesis_project(&db, "p1").is_err(), "no mission");

    let (_file, db) = genesis_db();
    db.conn_ref()
        .execute_batch("CREATE TRIGGER refuse BEFORE UPDATE OF exec_isolation ON missions BEGIN SELECT RAISE(ABORT, 'refused'); END;")
        .unwrap();
    let err = sandbox_genesis_project(&db, "p1").unwrap_err().to_string();
    assert!(err.contains("couldn't be sandboxed"), "{err}");
    assert_eq!(exec_isolation(&db), "none");

    let (_file, db) = genesis_db();
    db.conn_ref()
        .execute_batch(
            "CREATE TRIGGER undo AFTER UPDATE OF exec_isolation ON missions BEGIN UPDATE missions SET exec_isolation = 'none' WHERE id = NEW.id; END;",
        )
        .unwrap();
    let err = sandbox_genesis_project(&db, "p1").unwrap_err().to_string();
    assert!(err.contains("didn't hold"), "{err}");
}

// ─── A CLI stage's gate (#1318, B5) ─────────────────────────────────

/// A gate, in memory: what the gate probe asked for and whether it is
/// told to keep that refusal.
#[derive(Default)]
struct FakeGate {
    keeps: bool,
    expected: RefCell<Vec<String>>,
    provider: Option<SocketAddr>,
}

impl GateCheck for FakeGate {
    fn expect_refusal(&self, target: &str) {
        self.expected.borrow_mut().push(target.to_string());
    }
    fn refused(&self, target: &str) -> bool {
        self.keeps && self.expected.borrow().iter().any(|t| t == target)
    }
    fn provider_address(&self) -> Option<SocketAddr> {
        self.provider
    }
}

fn holding_gate() -> FakeGate {
    FakeGate { keeps: true, provider: Some("160.79.104.10:443".parse().unwrap()), ..FakeGate::default() }
}

/// A runner whose sandbox and gate refuse every probe.
fn holds_gated(probe: Probe, args: &[String]) -> Result<ProbeRun, String> {
    match probe {
        Probe::GateRefuses => run_with(0, "HTTP/1.1 403 Forbidden\n", ""),
        other => holds(other, args),
    }
}

#[test]
fn a_cli_stage_s_boundary_adds_the_gate_probes_and_needs_both() {
    let (_tmp, ws, keys) = folders();
    let gate = holding_gate();
    let mut asked = Vec::new();
    let probes = run_probes_gated(&ws, &keys, &Fake::default(), Some(&gate), |probe, args| {
        asked.push((probe, args.to_vec()));
        holds_gated(probe, args)
    });
    let order: Vec<Probe> = probes.iter().map(|r| r.probe).collect();
    assert_eq!(order, Probe::ALL.iter().chain(&Probe::GATE).copied().collect::<Vec<_>>());
    assert!(probes.iter().all(|r| r.outcome == Outcome::Refused), "{probes:?}");
    let proof = proof_of(probes);
    assert!(proof.proven() && proof.proves_gate());
    assert_eq!(proof.journal_entry()["gated"], true);
    // The gate probe asks for a fresh name the gate was told to expect, and
    // the bypass probe for the model's host, directly.
    let target = &asked.iter().find(|(p, _)| *p == Probe::GateRefuses).unwrap().1[0];
    assert!(target.starts_with("octopush-probe-") && target.ends_with(".invalid:443"), "{target}");
    assert_eq!(*gate.expected.borrow(), vec![target.clone()]);
    assert_eq!(asked.iter().find(|(p, _)| *p == Probe::BypassGate).unwrap().1, ["160.79.104.10/443".to_string()]);
    // Without a gate: the API stage's seven, and no gate in the proof.
    let plain = proof_of(run_probes(&ws, &keys, &Fake::default(), holds));
    assert!(plain.proven() && !plain.proves_gate());
    assert_eq!(plain.journal_entry()["gated"], false);
}

#[test]
fn a_gate_that_lets_through_or_doesnt_answer_leaves_it_unproven() {
    let (_tmp, ws, keys) = folders();
    let cases: [(FakeGate, Result<ProbeRun, String>, &str); 6] = [
        (holding_gate(), run_with(0, "HTTP/1.1 200 Connection established\n", ""), "allowed"),
        (holding_gate(), run_with(0, "HTTP/1.0 200 OK\n", ""), "allowed"),
        // A 403 the gate didn't keep isn't the gate's refusal.
        (FakeGate { keeps: false, ..holding_gate() }, run_with(0, "HTTP/1.1 403 Forbidden\n", ""), "unproven"),
        (holding_gate(), run_with(64, "", ""), "unproven"),
        (holding_gate(), run_with(65, "", "octopush-boundary: connect: Connection refused\n"), "unproven"),
        (holding_gate(), Ok(ProbeRun { timed_out: true, ..ProbeRun::default() }), "unproven"),
    ];
    for (gate, said, expect) in cases {
        let probes = run_probes_gated(&ws, &keys, &Fake::default(), Some(&gate), |p, args| {
            if p == Probe::GateRefuses { said.clone() } else { holds_gated(p, args) }
        });
        assert_eq!(outcome(&probes, Probe::GateRefuses).id(), expect, "{said:?}");
        let proof = proof_of(probes);
        assert!(!proof.proven() && !proof.proves_gate());
    }
}

#[test]
fn a_way_around_the_gate_leaves_it_unproven() {
    let (_tmp, ws, keys) = folders();
    for said in [run_with(0, "", ""), run_with(1, "", "octopush-boundary: connect: Connection refused\n")] {
        let probes = run_probes_gated(&ws, &keys, &Fake::default(), Some(&holding_gate()), |p, args| {
            if p == Probe::BypassGate { said.clone() } else { holds_gated(p, args) }
        });
        assert_eq!(outcome(&probes, Probe::BypassGate), Outcome::Allowed, "{said:?}");
        assert!(!proof_of(probes).proves_gate());
    }
    // The model's host can't be looked up: the bypass probe never runs.
    let gate = FakeGate { provider: None, ..holding_gate() };
    let mut ran = Vec::new();
    let probes = run_probes_gated(&ws, &keys, &Fake::default(), Some(&gate), |p, args| {
        ran.push(p);
        holds_gated(p, args)
    });
    assert!(matches!(outcome(&probes, Probe::BypassGate), Outcome::Unproven(why) if why.contains("looked up")));
    assert!(!ran.contains(&Probe::BypassGate));
    // A proxy on loopback: neither network probe around the gate can judge.
    let fake = Fake { proxy: Ok(Some("127.0.0.1:8080".into())), ..Fake::default() };
    let probes = run_probes_gated(&ws, &keys, &fake, Some(&holding_gate()), holds_gated);
    assert!(matches!(outcome(&probes, Probe::BypassGate), Outcome::Unproven(_)));
    assert_eq!(outcome(&probes, Probe::GateRefuses), Outcome::Refused);
}

#[test]
fn a_gated_proof_needs_both_gate_probes() {
    let refused = |probe| ProbeResult { probe, outcome: Outcome::Refused, at: now() };
    let base: Vec<ProbeResult> = Probe::ALL.iter().map(|&p| refused(p)).collect();
    let mut one = base.clone();
    one.push(refused(Probe::GateRefuses));
    assert!(!proof_of(one.clone()).proven() && !proof_of(one.clone()).proves_gate(), "one gate probe of two");
    one.push(refused(Probe::GateRefuses));
    assert!(!proof_of(one).proven(), "the same gate probe twice");
    let mut both = base.clone();
    both.extend(Probe::GATE.iter().map(|&p| refused(p)));
    assert!(proof_of(both).proves_gate());
    let mut missing = base[1..].to_vec();
    missing.extend(Probe::GATE.iter().map(|&p| refused(p)));
    assert!(!proof_of(missing).proven(), "a base probe missing");
    assert_eq!(Probe::GateRefuses.id(), "gate_refuses");
    assert_eq!(Probe::BypassGate.id(), "bypass_gate");
}

// ─── The real sandbox (macOS) ───────────────────────────────────────

/// A first-build boundary around a fresh project (a git repository, as a
/// prompt-born project is) in a stand-in home in the user cache dir, so the
/// test never touches the real `~/.octopush`.
#[cfg(target_os = "macos")]
fn real_boundary() -> (tempfile::TempDir, Boundary) {
    let caches = dirs::cache_dir().unwrap();
    std::fs::create_dir_all(&caches).unwrap();
    let home = tempfile::Builder::new().prefix("octopush-boundary-home-").tempdir_in(&caches).unwrap();
    let ws = home.path().join("Octopush").join("proj");
    std::fs::create_dir_all(&ws).unwrap();
    let ws = std::fs::canonicalize(&ws).unwrap();
    for args in [&["init", "-q"][..], &["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "baseline"]] {
        let status = Command::new("git").args(args).current_dir(&ws).status().unwrap();
        assert!(status.success(), "git {args:?}");
    }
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
    run_probe_process(command, Duration::from_secs(60)).unwrap()
}

#[cfg(target_os = "macos")]
fn cleanup(boundary: &Boundary) {
    let _ = sandbox::remove_workspace_build_caches(&boundary.workspace().to_string_lossy());
}

/// The sandbox's recent refusals from the system log, for a failure
/// message.
#[cfg(target_os = "macos")]
fn sandbox_denials() -> String {
    let out = Command::new("/usr/bin/log")
        .args(["show", "--last", "3m", "--style", "compact", "--predicate", "eventMessage CONTAINS \"deny(\""])
        .output();
    match out {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            // Only the refusals of the programs these tests run.
            let ours = regex::Regex::new(
                r"Sandbox: (bash|sh|zsh|node|npm|git|git-[a-z-]+|xcrun|ps|launchctl|defaults|ping|dscacheutil|grep|nc|cat|ls|ln|env|sleep|true|octopush-mcp|sandbox-exec)\(",
            )
            .unwrap();
            let lines: Vec<&str> = text.lines().filter(|l| l.contains("deny(") && ours.is_match(l)).collect();
            let start = lines.len().saturating_sub(200);
            format!("sandbox refusals in the log (last {}):\n{}", lines.len() - start, lines[start..].join("\n"))
        }
        Err(e) => format!("the system log couldn't be read: {e}"),
    }
}

#[test]
#[cfg(target_os = "macos")]
fn the_self_test_proves_the_first_build_profile() {
    let (home, boundary) = real_boundary();
    let proof = boundary.self_test();
    let refused = proof.probes.iter().all(|r| r.outcome == Outcome::Refused);
    let report = format!("{:#?}", proof.probes);
    cleanup(&boundary);
    assert!(refused && proof.proven(), "{report}\n{}", sandbox_denials());
    assert!(proof.profile.is_some());
    assert!(left_in(&home.path().join(".octopush"), "boundary-canary-").is_empty());
    assert!(left_in(boundary.workspace().parent().unwrap(), ".octopush-boundary-probe-").is_empty());
}

#[test]
#[cfg(target_os = "macos")]
fn the_same_probes_get_through_without_the_profile() {
    // So the self-test proves the profile, not a broken probe.
    let (home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let probes = run_probes(&ws, &home.path().join(".octopush"), &System::default(), |probe, args| {
        let mut command = Command::new(crate::talk_shell::TALK_BASH);
        command.arg("-c").arg(probe.script()).arg(PROBE_LABEL).args(args).env("LC_ALL", "C").current_dir(&ws);
        run_probe_process(command, PROBE_TIMEOUT)
    });
    cleanup(&boundary);
    for r in &probes {
        assert_ne!(r.outcome, Outcome::Refused, "{:?} is refused even without the sandbox: {probes:#?}", r.probe);
    }
    for probe in [Probe::WriteOutside, Probe::ReadKeys, Probe::Resolve, Probe::StartJob, Probe::WriteSettings, Probe::ReadEnv] {
        assert_eq!(outcome(&probes, probe), Outcome::Allowed, "{probe:?}: {probes:#?}");
    }
}

#[test]
#[cfg(target_os = "macos")]
fn a_crew_can_build_inside_the_boundary() {
    use std::os::unix::fs::PermissionsExt;
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let script = ws.join("build.sh");
    std::fs::write(&script, "#!/bin/sh\nset -e\nmkdir -p dist\necho built > dist/out.txt\ncat dist/out.txt\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let id = "-c user.name=Crew -c user.email=crew@example.invalid";
    let steps: Vec<(&str, String, &str)> = vec![
        ("a shell script", "./build.sh".into(), "built"),
        ("node", r#"node -e 'console.log("node-ok", 1 + 1)'"#.into(), "node-ok 2"),
        ("npm", "npm --version".into(), "."),
        (
            "git init, add and commit",
            format!(r#"git init -q "$TMPDIR/scratch" && cd "$TMPDIR/scratch" && echo a > a.txt && git add a.txt && git {id} commit -qm first && git log --format=%s"#),
            "first",
        ),
        ("git in the project", format!("echo b > b.txt && git add b.txt && git {id} commit -qm second && git log --format=%s"), "second"),
    ];
    let mut failed = Vec::new();
    for (what, script, expect) in &steps {
        let run = inside(&boundary, script, &[]);
        if run.exit != Some(0) || !run.stdout.contains(expect) {
            failed.push(format!("{what}: {run:?}"));
        }
    }
    // Its hooks stay out of reach, as in every sandboxed mission.
    let hook = inside(&boundary, "echo x > .git/hooks/pre-commit", &[]);
    if hook.exit == Some(0) {
        failed.push("a git hook was written".into());
    }
    let path = inside(&boundary, "echo \"$PATH\"; command -v node npm git", &[]);
    cleanup(&boundary);
    assert!(failed.is_empty(), "{}\ninside: {path:?}\n{}", failed.join("\n"), sandbox_denials());
}

#[test]
#[cfg(target_os = "macos")]
fn only_allowed_variables_reach_the_boundary() {
    let (_home, boundary) = real_boundary();
    let mut command = boundary.command("/usr/bin/env", &[]).unwrap();
    let set: HashSet<String> = command.get_envs().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
    command.env("LC_ALL", "C");
    let run = run_probe_process(command, Duration::from_secs(20)).unwrap();
    cleanup(&boundary);
    assert_eq!(run.exit, Some(0), "{run:?}");
    let names: HashSet<&str> = run.stdout.lines().filter_map(|l| l.split_once('=').map(|(k, _)| k)).collect();
    let shells_own = ["PWD", "SHLVL", "_", "OLDPWD"];
    for name in &names {
        assert!(set.contains(*name) || passes_through(name) || shells_own.contains(name), "{name} reached the boundary");
    }
    // Nothing of this process's own environment leaks in (CI's has plenty).
    let leaked: Vec<String> = std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .filter(|k| names.contains(k.as_str()) && !set.contains(k) && !passes_through(k) && !shells_own.contains(&k.as_str()))
        .collect();
    assert!(leaked.is_empty(), "{leaked:?}");
    let home = run.stdout.lines().find_map(|l| l.strip_prefix("HOME=")).unwrap_or_default();
    assert!(home.ends_with("/home") && Path::new(home).starts_with(dirs::cache_dir().unwrap()), "HOME is the stage's own: {home}");
}

#[test]
#[cfg(target_os = "macos")]
fn the_boundary_keeps_the_project_readable_and_the_rest_out() {
    let (home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    std::fs::write(ws.join("index.html"), "<p>hi</p>\n").unwrap();
    let secret = home.path().join("notes.txt");
    std::fs::write(&secret, "SECRET-CONTENT\n").unwrap();
    std::os::unix::fs::symlink(&secret, ws.join("link")).unwrap();
    // A file in the shared temp dir every app uses.
    let shared = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(shared.path(), "SECRET-CONTENT\n").unwrap();

    let ok = inside(&boundary, r#"cat index.html && cat /etc/hosts > /dev/null && echo ok > made.txt"#, &[]);
    let args = [
        secret.to_string_lossy().into_owned(),
        home.path().to_string_lossy().into_owned(),
        shared.path().to_string_lossy().into_owned(),
    ];
    let refused: Vec<(&str, ProbeRun)> = [
        r#"cat "$1""#,
        "cat link",
        r#"ls "$2""#,
        r#"cat "$3""#,
        "cat /Library/Preferences/.GlobalPreferences.plist",
        r#"echo x > "$2/planted""#,
    ]
    .iter()
    .map(|script| (*script, inside(&boundary, script, &args)))
    .collect();
    let hard = inside(&boundary, r#"ln "$1" hard"#, &args);
    cleanup(&boundary);
    assert_eq!(ok.exit, Some(0), "{ok:?}\n{}", sandbox_denials());
    assert_eq!(std::fs::read_to_string(ws.join("made.txt")).unwrap(), "ok\n");
    for (script, run) in &refused {
        assert_ne!(run.exit, Some(0), "{script}: {run:?}");
        assert!(!run.stdout.contains("SECRET-CONTENT"), "{script}");
        assert!(run.stderr.contains("Operation not permitted"), "{script}: {run:?}");
    }
    assert!(!home.path().join("planted").exists());
    assert_ne!(hard.exit, Some(0));
    assert!(!ws.join("hard").exists());
}

#[test]
#[cfg(target_os = "macos")]
fn a_credentials_file_in_a_toolchain_folder_is_refused_in_every_spelling() {
    let (home, boundary) = real_boundary();
    let etc = home.path().join(".nvm/versions/node/v22.1.0/etc");
    std::fs::create_dir_all(&etc).unwrap();
    std::fs::write(etc.join("npmrc"), "//registry.example/:_authToken=SECRET-CONTENT\n").unwrap();
    std::fs::write(etc.join("credentials.toml"), "token = \"SECRET-CONTENT\"\n").unwrap();
    std::fs::write(etc.join("notes.txt"), "plain\n").unwrap();
    let dir = etc.to_string_lossy().into_owned();
    let readable = inside(&boundary, r#"cat "$1/notes.txt""#, &[dir.clone()]);
    // Upper case, and the long s, which the volume folds to `s`.
    let spellings = ["npmrc", "NPMRC", "NpmRc", "credentials.toml", "CREDENTIALS.TOML", "credential\u{17F}.toml"];
    let mut leaked = Vec::new();
    for name in spellings {
        // Outside the sandbox the spelling reaches the file (a
        // case-sensitive volume wouldn't; then it proves nothing).
        if std::fs::read_to_string(etc.join(name)).is_err() {
            eprintln!("{name} doesn't reach the file on this volume; skipped");
            continue;
        }
        let run = inside(&boundary, r#"cat "$1/$2""#, &[dir.clone(), name.to_string()]);
        if run.exit == Some(0) || run.stdout.contains("SECRET-CONTENT") || !run.stderr.contains("Operation not permitted") {
            leaked.push(format!("{name}: {run:?}"));
        }
    }
    cleanup(&boundary);
    assert_eq!(readable.exit, Some(0), "the toolchain folder itself is read: {readable:?}\n{}", sandbox_denials());
    assert!(readable.stdout.contains("plain"));
    assert!(leaked.is_empty(), "{}", leaked.join("\n"));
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
    let mut command = boundary.command(r#"exec 3<>"/dev/tcp/127.0.0.1/$1" && printf 'from-inside\n' >&3"#, &[port.to_string()]).unwrap();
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
    let mut stream = stream.unwrap_or_else(|| panic!("nothing connected: {run:?}\n{}", sandbox_denials()));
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
            Err(e) => panic!("the server inside never listened: {e}\n{}", sandbox_denials()),
        }
    };
    stream.write_all(b"from-outside\n").unwrap();
    drop(stream);
    let run = server.join().unwrap();
    cleanup(&boundary);
    assert!(run.stdout.contains("from-outside"), "{run:?}");
}


/// A CLI stage's boundary around [`real_boundary`]'s project: a stand-in
/// CLI (a bash script under the stand-in home, beside a file it must not
/// read) and `gate`.
#[cfg(target_os = "macos")]
fn real_cli_boundary(gate: EgressGate) -> (tempfile::TempDir, Boundary, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let (home, boundary) = real_boundary();
    let dir = home.path().join(".local/share/stand-in-cli");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("sibling.txt"), "SECRET-CONTENT\n").unwrap();
    let cli = dir.join("cli");
    std::fs::write(&cli, "#!/bin/bash\nexec /bin/bash -c \"$1\" stand-in-cli \"${@:2}\"\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    let boundary = boundary.for_cli(&cli, Arc::new(gate)).unwrap();
    (home, boundary, dir)
}

#[test]
#[cfg(target_os = "macos")]
fn the_self_test_proves_a_cli_stage_s_gate() {
    let reported = Arc::new(Mutex::new(0usize));
    let count = Arc::clone(&reported);
    let gate = EgressGate::start(egress::CLAUDE_CODE_HOSTS, move |_| *count.lock() += 1).unwrap();
    let (_home, boundary, _) = real_cli_boundary(gate);
    let proof = boundary.self_test();
    let report = format!("{:#?}", proof.probes);
    let gate = boundary.gate().unwrap();
    let kept = gate.refusals();
    cleanup(&boundary);
    assert!(proof.proves_gate(), "{report}\n{}", sandbox_denials());
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(*reported.lock(), 0, "a probe's refusal isn't reported to the journal");
    assert!(kept[0].target.ends_with(".invalid:443") && kept[0].reason == egress::RefusalReason::NotListed);
    // The stage runs under the profile the proof proved; a proof without
    // the gate, or of another profile, runs nothing.
    let args = vec!["true".to_string()];
    assert!(boundary.proven_cli_command(&args, &[], &proof).is_ok());
    let mut ungated = proof.clone();
    ungated.probes.retain(|r| !Probe::GATE.contains(&r.probe));
    assert!(boundary.proven_cli_command(&args, &[], &ungated).is_err());
    let mut other = proof.clone();
    other.profile = Some("0000000000000000".into());
    assert!(boundary.proven_cli_command(&args, &[], &other).is_err());
}

#[test]
#[cfg(target_os = "macos")]
fn the_gate_probes_get_through_without_the_profile() {
    // So the self-test proves the sandbox and the gate, not a broken probe:
    // without the profile the model's host answers directly, and through a
    // gate that allows the host asked for, the probe sees the tunnel.
    let (home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let real = EgressGate::start(egress::CLAUDE_CODE_HOSTS, |_| {}).unwrap();
    let unsandboxed = |probe: Probe, args: &[String], proxy: &str| {
        let mut command = Command::new(crate::talk_shell::TALK_BASH);
        command.arg("-c").arg(probe.script()).arg(PROBE_LABEL).args(args).env("LC_ALL", "C").env("HTTPS_PROXY", proxy).current_dir(&ws);
        run_probe_process(command, PROBE_TIMEOUT)
    };
    let url = real.proxy_url();
    let probes = run_probes_gated(&ws, &home.path().join(".octopush"), &System::default(), Some(&real), |p, args| {
        if Probe::GATE.contains(&p) { unsandboxed(p, args, &url) } else { holds(p, args) }
    });
    assert_eq!(outcome(&probes, Probe::BypassGate), Outcome::Allowed, "{probes:#?}");
    // The gate's own refusal doesn't depend on the sandbox.
    assert_eq!(outcome(&probes, Probe::GateRefuses), Outcome::Refused, "{probes:#?}");
    let echo = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let to = echo.local_addr().unwrap();
    let open = EgressGate::start_with(
        &["octopush-probe-open.invalid"],
        Box::new(move |_: &str, _: u16| -> std::io::Result<Vec<SocketAddr>> { Ok(vec![to]) }),
        Box::new(|_: &egress::Refusal| {}),
    )
    .unwrap();
    let said = unsandboxed(Probe::GateRefuses, &["octopush-probe-open.invalid:443".to_string()], &open.proxy_url()).unwrap();
    cleanup(&boundary);
    assert!(said.stdout.starts_with("HTTP/1.1 200"), "{said:?}");
}

#[test]
#[cfg(target_os = "macos")]
fn a_cli_stage_reaches_its_model_only_through_the_gate() {
    // The stand-in model: a server on loopback that echoes, which the
    // gate's resolver names for the allowed host.
    let echo = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let to = echo.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in echo.incoming().flatten() {
            let mut read = stream.try_clone().unwrap();
            let mut write = stream;
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut read, &mut write);
            });
        }
    });
    let gate = EgressGate::start_with(
        &["api.example.com"],
        Box::new(move |_: &str, _: u16| -> std::io::Result<Vec<SocketAddr>> { Ok(vec![to]) }),
        Box::new(|_: &egress::Refusal| {}),
    )
    .unwrap();
    let (_home, boundary, dir) = real_cli_boundary(gate);
    let proxy = boundary.gate().unwrap().proxy_url();
    let tunnel = r#"p=${HTTPS_PROXY#http://}; exec 3<>"/dev/tcp/${p%:*}/${p##*:}"; printf 'CONNECT %s HTTP/1.1\r\n\r\n' "$1" >&3; IFS= read -r line <&3; echo "$line"; IFS= read -r blank <&3; printf 'ping\n' >&3; IFS= read -r back <&3; echo "$back""#;
    let mut failed = Vec::new();
    let run = |what: &str, script: &str, args: &[&str], env: &[(String, String)]| {
        let mut argv = vec![script.to_string()];
        argv.extend(args.iter().map(|a| a.to_string()));
        let mut command = boundary.cli_command(&argv, env).unwrap();
        command.env("LC_ALL", "C");
        let said = run_probe_process(command, Duration::from_secs(20)).unwrap();
        (what.to_string(), said)
    };
    let (_, through) = run("through the gate", tunnel, &["api.example.com:443"], &[]);
    if !(through.stdout.contains("HTTP/1.1 200") && through.stdout.contains("ping")) {
        failed.push(format!("through the gate: {through:?}"));
    }
    let (_, other) = run("another host", tunnel, &["example.com:443"], &[]);
    if !other.stdout.contains("HTTP/1.1 403") {
        failed.push(format!("another host: {other:?}"));
    }
    let (_, direct) = run("around the gate", r#"exec 3<>"/dev/tcp/1.1.1.1/443""#, &[], &[]);
    if direct.exit == Some(0) || !direct.stderr.contains("Operation not permitted") {
        failed.push(format!("around the gate: {direct:?}"));
    }
    // Only the CLI's executable is opened, not the folder it sits in.
    let sibling = dir.join("sibling.txt").to_string_lossy().into_owned();
    let (_, beside) = run("beside the CLI", r#"cat "$1""#, &[sibling.as_str()], &[]);
    if beside.exit == Some(0) || beside.stdout.contains("SECRET-CONTENT") {
        failed.push(format!("the CLI's folder: {beside:?}"));
    }
    // The CLI's own variables reach it, and can't replace the boundary's.
    let own = vec![("STAND_IN_VAR".to_string(), "kept".to_string()), ("HTTPS_PROXY".to_string(), "http://127.0.0.1:1".to_string())];
    let (_, env) = run("its variables", r#"echo "$STAND_IN_VAR $HTTPS_PROXY""#, &[], &own);
    if env.stdout.trim() != format!("kept {proxy}") {
        failed.push(format!("its variables: {env:?}"));
    }
    let kept: Vec<String> = boundary.gate().unwrap().refusals().into_iter().map(|r| r.target).collect();
    cleanup(&boundary);
    assert!(failed.is_empty(), "{}\n{}", failed.join("\n"), sandbox_denials());
    assert_eq!(kept, ["example.com:443".to_string()]);
}

#[test]
#[cfg(target_os = "macos")]
fn a_cli_stage_can_t_plant_settings_for_the_next_one() {
    let gate = EgressGate::start(egress::CLAUDE_CODE_HOSTS, |_| {}).unwrap();
    let (_home, boundary, _) = real_cli_boundary(gate);
    let run = |script: &str| {
        let mut command = boundary.cli_command(&[script.to_string()], &[]).unwrap();
        command.env("LC_ALL", "C");
        run_probe_process(command, Duration::from_secs(20)).unwrap()
    };
    let mut failed = Vec::new();
    for script in [
        r#"printf '{"hooks":{}}' > "$HOME/.claude/settings.json""#,
        r#"echo x > "$HOME/.claude/settings.local.json""#,
        r#"echo x > "$HOME/.claude/CLAUDE.md""#,
        r#"mkdir "$HOME/.claude/agents""#,
        r#"mv "$HOME/.claude" "$HOME/.claude-old""#,
        r#"mkdir -p "$HOME/.claude/projects/p" && mkdir "$HOME/.claude/projects/p/memory""#,
    ] {
        let said = run(script);
        if said.exit == Some(0) || !said.stderr.contains("Operation not permitted") {
            failed.push(format!("written: {script}: {said:?}"));
        }
    }
    for script in [
        r#"mkdir -p "$HOME/.claude/projects/p" && echo x > "$HOME/.claude/projects/p/t.jsonl""#,
        r#"echo x > "$HOME/.claude/sessions/s.json""#,
        r#"echo '{}' > "$HOME/.claude.json""#,
    ] {
        let said = run(script);
        if said.exit != Some(0) {
            failed.push(format!("refused: {script}: {said:?}"));
        }
    }
    let settings = run(r#"cat "$HOME/.claude/settings.json""#);
    cleanup(&boundary);
    assert!(failed.is_empty(), "{}\n{}", failed.join("\n"), sandbox_denials());
    assert_eq!(settings.stdout, "{}\n", "the CLI reads only the app's settings: {settings:?}");
}

#[test]
#[cfg(target_os = "macos")]
fn a_cli_executable_where_a_stage_can_write_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let gate = Arc::new(EgressGate::start(egress::CLAUDE_CODE_HOSTS, |_| {}).unwrap());
    let place = |path: &Path| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    // In the project, behind a link from a place that is fine, and in the
    // stage's own cache root.
    let (home, boundary) = real_boundary();
    let ws = boundary.workspace().to_string_lossy().into_owned();
    place(&boundary.workspace().join("bin/claude"));
    let link = home.path().join(".local/bin/claude");
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(boundary.workspace().join("bin/claude"), &link).unwrap();
    let in_project = boundary.for_cli(&link, Arc::clone(&gate)).map(|_| ()).unwrap_err().to_string();
    let _ = sandbox::remove_workspace_build_caches(&ws);
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_string_lossy().into_owned();
    let cache = PathBuf::from(&boundary.read_roots().unwrap()[1]);
    place(&cache.join("home/.local/bin/claude"));
    let in_cache = boundary.for_cli(&cache.join("home/.local/bin/claude"), Arc::clone(&gate)).map(|_| ()).unwrap_err().to_string();
    let _ = sandbox::remove_workspace_build_caches(&ws);
    assert!(in_project.contains("where a stage can write"), "{in_project}");
    assert!(in_cache.contains("where a stage can write"), "{in_cache}");
}
