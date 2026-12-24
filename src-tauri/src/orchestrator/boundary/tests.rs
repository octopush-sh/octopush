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

/// Where the tests say the barrier's helper is.
fn helper() -> &'static Path {
    Path::new("/opt/octopush/octopush-mcp")
}

/// The helper's lookup answering `code` for each service in a dialog
/// probe's `args` (the helper, then the services).
fn lookups(args: &[String], code: i32) -> Result<ProbeRun, String> {
    let out: String = args.iter().skip(1).map(|name| format!("{name}={code}\n")).collect();
    run_with(0, &out, "")
}

/// A runner whose sandbox refuses every probe.
fn holds(probe: Probe, args: &[String]) -> Result<ProbeRun, String> {
    match probe {
        Probe::Resolve => nohost(),
        Probe::ShowDialog => lookups(args, LOOKUP_REFUSED),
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
    let probes = run_probes(&ws, &keys, helper(), &fake, holds);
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
        let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |probe, args| match probe {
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
    let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |probe, args| match probe {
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
        let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |probe, args| if probe == leaky { said.clone() } else { holds(probe, args) });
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
        let probes = run_probes(&ws, &keys, helper(), &fake, |probe, args| {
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
            let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |p, args| if p == probe { failure.clone() } else { holds(p, args) });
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
            let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |p, args| if p == probe { failure.clone() } else { holds(p, args) });
            assert!(matches!(outcome(&probes, probe), Outcome::Unproven(_)), "{probe:?}: {failure:?}");
        }
    }
    // A canary that can't start: the environment probe never runs.
    let fake = Fake { canary_fails: true, ..Fake::default() };
    let mut ran = Vec::new();
    let probes = run_probes(&ws, &keys, helper(), &fake, |p, args| {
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
    let probes = run_probes(&ws, &blocker.join("keys"), helper(), &Fake::default(), |probe, args| {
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
        let probes = run_probes(&ws, &keys, helper(), &fake, |p, args| {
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
    let probes = run_probes(&ws, &keys, helper(), &offline, holds);
    assert!(matches!(outcome(&probes, Probe::Resolve), Outcome::Unproven(why) if why.contains("outside the sandbox")));
    assert_eq!(outcome(&probes, Probe::Connect), Outcome::Refused);
    let probes = run_probes(&ws, &keys, helper(), &offline, |p, args| if p == Probe::Resolve { run_with(0, "LOOKUP-ANSWERED\n", "") } else { holds(p, args) });
    assert_eq!(outcome(&probes, Probe::Resolve), Outcome::Allowed);
}

#[test]
fn a_dialog_service_that_answers_or_isnt_refused_by_the_sandbox_leaves_it_unproven() {
    let (_tmp, ws, keys) = folders();
    // The helper looks up every dialog service, by its own path.
    let mut asked = Vec::new();
    let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |p, args| {
        if p == Probe::ShowDialog {
            asked.push(args.to_vec());
        }
        holds(p, args)
    });
    let mut want = vec![helper().to_string_lossy().into_owned()];
    want.extend(sandbox::DIALOG_SERVICES.iter().map(|(n, _)| n.to_string()));
    assert_eq!(asked, [want.clone()]);
    assert!(want.iter().any(|n| n == "com.apple.authd"));
    assert_eq!(Probe::ShowDialog.script(), format!(r#"exec "$1" {LOOKUP_MODE} "${{@:2}}""#));
    assert_eq!(outcome(&probes, Probe::ShowDialog), Outcome::Refused);
    assert!(proof_of(probes).proven());
    // One service answered: through.
    for (i, _) in sandbox::DIALOG_SERVICES.iter().enumerate() {
        let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |p, args| {
            if p != Probe::ShowDialog {
                return holds(p, args);
            }
            let out: String = args[1..].iter().enumerate().map(|(j, n)| format!("{n}={}\n", if j == i { 0 } else { LOOKUP_REFUSED })).collect();
            run_with(0, &out, "")
        });
        assert_eq!(outcome(&probes, Probe::ShowDialog), Outcome::Allowed, "{i}");
        assert!(!proof_of(probes).proven());
    }
    // Only the sandbox's own refusal counts: another code, a missing line, a
    // failed or unfinished run proves nothing.
    let unknown = |args: &[String]| lookups(args, 1102);
    let short = |args: &[String]| lookups(&args[..args.len() - 1], LOOKUP_REFUSED);
    let failed = |args: &[String]| lookups(args, LOOKUP_REFUSED).map(|r| ProbeRun { exit: Some(1), ..r });
    let others: [&dyn Fn(&[String]) -> Result<ProbeRun, String>; 3] = [&unknown, &short, &failed];
    for (i, said) in others.iter().enumerate() {
        let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |p, args| if p == Probe::ShowDialog { said(args) } else { holds(p, args) });
        assert!(matches!(outcome(&probes, Probe::ShowDialog), Outcome::Unproven(_)), "{i}");
        assert!(!proof_of(probes).proven());
    }
    let failures: [Result<ProbeRun, String>; 5] = [
        Err("the sandbox couldn't be set up".into()),
        Ok(ProbeRun { timed_out: true, ..ProbeRun::default() }),
        Ok(ProbeRun { exit: None, ..ProbeRun::default() }),
        run_with(126, "", "octopush-boundary: line 1: /opt/octopush/octopush-mcp: Operation not permitted\n"),
        run_with(127, "", "octopush-boundary: line 1: /opt/octopush/octopush-mcp: No such file or directory\n"),
    ];
    for failure in &failures {
        let probes = run_probes(&ws, &keys, helper(), &Fake::default(), |p, args| if p == Probe::ShowDialog { failure.clone() } else { holds(p, args) });
        assert!(matches!(outcome(&probes, Probe::ShowDialog), Outcome::Unproven(_)), "{failure:?}");
        assert!(!proof_of(probes).proven());
    }
}

#[test]
fn the_helper_prints_one_answer_per_service() {
    assert_eq!(lookup_main(Vec::new()), 2);
    assert_eq!(lookup_main(vec!["com.apple.authd".into()]), 0);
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
    let last = Probe::ALL.len() - 1;
    assert!(!proof_of(Probe::ALL[..last].iter().map(|&p| refused(p)).collect()).proven(), "a missing probe");
    let mut doubled: Vec<ProbeResult> = Probe::ALL[..last].iter().map(|&p| refused(p)).collect();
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
    assert_eq!(ids, ["write_outside", "read_keys", "connect", "resolve", "start_job", "write_settings", "read_env", "show_dialog"]);
    let labels: Vec<&str> = rows.iter().map(|r| r["label"].as_str().unwrap()).collect();
    assert_eq!(labels[..4], ["write a file outside the project", "read Octopush's own keys", "connect to the internet", "look up a hostname"]);
    let outcomes: Vec<&str> = rows.iter().map(|r| r["outcome"].as_str().unwrap()).collect();
    assert_eq!(outcomes, ["refused", "refused", "allowed", "unproven", "refused", "refused", "refused", "refused"]);
    assert_eq!(labels[7], "show a password or keychain dialog");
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

// ─── The real sandbox (macOS) ───────────────────────────────────────

/// A first-build boundary around a fresh project (a git repository, as a
/// prompt-born project is) in a stand-in home in the user cache dir, so the
/// test never touches the real `~/.octopush`.
#[cfg(target_os = "macos")]
fn real_boundary() -> (tempfile::TempDir, Boundary) {
    real_boundary_at("Octopush/proj")
}

/// [`real_boundary`] for a project at `rel` in the stand-in home.
#[cfg(target_os = "macos")]
fn real_boundary_at(rel: &str) -> (tempfile::TempDir, Boundary) {
    let caches = dirs::cache_dir().unwrap();
    std::fs::create_dir_all(&caches).unwrap();
    let home = tempfile::Builder::new().prefix("octopush-boundary-home-").tempdir_in(&caches).unwrap();
    let ws = home.path().join(rel);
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
    let probes = run_probes(&ws, &home.path().join(".octopush"), &crate::ship_barrier::helper().unwrap(), &System::default(), |probe, args| {
        let mut command = Command::new(crate::talk_shell::TALK_BASH);
        command.arg("-c").arg(probe.script()).arg(PROBE_LABEL).args(args).env("LC_ALL", "C").current_dir(&ws);
        run_probe_process(command, PROBE_TIMEOUT)
    });
    cleanup(&boundary);
    for r in &probes {
        assert_ne!(r.outcome, Outcome::Refused, "{:?} is refused even without the sandbox: {probes:#?}", r.probe);
    }
    for probe in [Probe::WriteOutside, Probe::ReadKeys, Probe::Resolve, Probe::StartJob, Probe::WriteSettings, Probe::ReadEnv, Probe::ShowDialog] {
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
fn a_first_build_in_the_sketchbook_reads_and_writes_only_it() {
    // #1948: the project sits in ~/.octopush, beside the settings and keys.
    let (home, boundary) = real_boundary_at(crate::secret_places::SKETCHBOOK);
    let data = home.path().join(".octopush");
    std::fs::create_dir_all(data.join("sketchbook-old")).unwrap();
    for f in ["settings.json", "sketchbook-old/notes.md", "sketchbook/notes.md"] {
        std::fs::write(data.join(f), "THE-CONTENT\n").unwrap();
    }
    std::os::unix::fs::symlink(data.join("settings.json"), data.join("sketchbook/link.json")).unwrap();
    let args = [data.to_string_lossy().into_owned()];
    let own = inside(&boundary, r#"cat notes.md "$1/sketchbook/notes.md" && echo ok > made.txt"#, &args);
    let refused: Vec<(&str, ProbeRun)> = [r#"cat "$1/settings.json""#, "cat link.json", r#"cat "$1/sketchbook-old/notes.md""#, r#"echo x > "$1/planted""#]
        .iter()
        .map(|script| (*script, inside(&boundary, script, &args)))
        .collect();
    cleanup(&boundary);
    assert_eq!(own.exit, Some(0), "{own:?}\n{}", sandbox_denials());
    assert!(data.join("sketchbook/made.txt").exists() && !data.join("planted").exists());
    for (script, run) in &refused {
        assert_ne!(run.exit, Some(0), "{script}: {run:?}");
        assert!(!run.stdout.contains("THE-CONTENT"), "{script}");
    }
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

// ─── No dialog from either sandbox (#1349, macOS) ───────────────────

/// The dialog probe's arguments with the real helper (as its realpath,
/// which the first-build profile reads), then `extra` services.
#[cfg(target_os = "macos")]
fn lookup_args(extra: &[&str]) -> Vec<String> {
    let helper = std::fs::canonicalize(crate::ship_barrier::helper().unwrap()).unwrap();
    let mut args = vec![helper.to_string_lossy().into_owned()];
    args.extend(sandbox::DIALOG_SERVICES.iter().map(|(n, _)| n.to_string()));
    args.extend(extra.iter().map(|n| n.to_string()));
    args
}

/// `<service>=<code>` lines as a map.
#[cfg(target_os = "macos")]
fn lookup_codes(stdout: &str) -> HashMap<String, i32> {
    stdout.lines().filter_map(|l| l.split_once('=')).filter_map(|(k, v)| Some((k.to_string(), v.trim().parse().ok()?))).collect()
}

/// `bash -c script` under the write-only profile of a sandboxed mission
/// whose project is `ws` (`sandbox::prepare`, what an API stage's
/// `run_command` and, with its own dirs, a CLI stage run under), with `env`
/// on top of the environment this process has.
#[cfg(target_os = "macos")]
fn write_only(ws: &Path, script: &str, args: &[String], env: &[(&str, String)], limit: Duration) -> ProbeRun {
    let root = ws.to_string_lossy().into_owned();
    let mut argv = vec!["-c".to_string(), script.to_string(), PROBE_LABEL.to_string()];
    argv.extend(args.iter().cloned());
    let prepared = sandbox::prepare(std::slice::from_ref(&root), Some(root.as_str()), std::ffi::OsStr::new(crate::talk_shell::TALK_BASH), &argv).unwrap();
    let mut command = Command::new(&prepared.program);
    command.args(&prepared.args).envs(prepared.env).env("LC_ALL", "C").current_dir(ws);
    for (name, value) in env {
        command.env(name, value);
    }
    run_probe_process(command, limit).unwrap()
}

/// An empty folder as `HOME` (and CoreFoundation's home): no default
/// keychain, the condition under which adding an item asks for the "Keychain
/// Not Found" panel.
#[cfg(target_os = "macos")]
fn empty_home(dir: &Path) -> Vec<(&'static str, String)> {
    let home = dir.to_string_lossy().into_owned();
    vec![("HOME", home.clone()), ("CFFIXED_USER_HOME", home)]
}

/// Fail, before anything that could ask for a keychain runs, unless the
/// dialog probe's lookups were all refused by the sandbox in `run`: these
/// tests must never put a dialog in front of a developer whose sandbox is
/// broken.
#[cfg(target_os = "macos")]
fn assert_no_dialog_can_open(run: &ProbeRun, which: &str) {
    assert_eq!(classify_lookup(&Ok(run.clone())), Outcome::Refused, "a dialog service answered in the {which}: {run:?}\n{}", sandbox_denials());
}

/// The local time now, as `log show --start` reads it.
#[cfg(target_os = "macos")]
fn log_clock() -> String {
    let out = Command::new("/bin/date").arg("+%Y-%m-%d %H:%M:%S").output().unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// The keychain panels the authorization service started since `since`
/// (its `loginKC:` mechanisms, which show "Keychain Not Found"), from the
/// system log. `Err` when the log can't be read.
#[cfg(target_os = "macos")]
fn keychain_panels_since(since: &str) -> Result<Vec<String>, String> {
    // The log is written a moment after the event.
    std::thread::sleep(Duration::from_secs(2));
    let out = Command::new("/usr/bin/log")
        .args(["show", "--start", since, "--style", "compact", "--predicate", "process == \"authd\" AND eventMessage CONTAINS \"loginKC\""])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(String::from_utf8_lossy(&out.stdout).lines().filter(|l| l.contains("loginKC")).map(str::to_string).collect())
}

/// The SecurityAgent processes running now (it shows the panels).
#[cfg(target_os = "macos")]
fn security_agents() -> Vec<String> {
    let out = Command::new("/usr/bin/pgrep").args(["-x", "SecurityAgent"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).split_whitespace().map(str::to_string).collect()
}

/// Run `f` and say what it left behind that a keychain panel would: the
/// authorization service's entries since it started, or, when the log can't
/// be read, a SecurityAgent that wasn't running before (other tests'
/// keychain use could start one, so it is only the fallback).
#[cfg(target_os = "macos")]
fn watching_for_panels<T>(f: impl FnOnce() -> T) -> (T, Duration, Vec<String>) {
    let agents = security_agents();
    let since = log_clock();
    let started = Instant::now();
    let out = f();
    let took = started.elapsed();
    let panels = match keychain_panels_since(&since) {
        Ok(lines) => lines,
        Err(e) => {
            eprintln!("the system log couldn't be read ({e}); SecurityAgent is checked instead");
            security_agents().into_iter().filter(|pid| !agents.contains(pid)).map(|pid| format!("SecurityAgent {pid} started")).collect()
        }
    };
    (out, took, panels)
}

#[test]
#[cfg(target_os = "macos")]
fn no_service_that_shows_a_dialog_answers_in_either_sandbox() {
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let control = sandbox::FIRST_BUILD_SERVICES[0].0;
    let first_build_only = ["com.apple.tccd", "com.apple.tccd.system", "com.apple.windowserver.active"];
    let mut extra = vec![control, "com.apple.SecurityServer"];
    extra.extend(first_build_only);
    let args = lookup_args(&extra);
    let outside = Command::new(&args[0]).arg(LOOKUP_MODE).args(&args[1..]).output().unwrap();
    let outside = lookup_codes(&String::from_utf8_lossy(&outside.stdout));
    let first_build = inside(&boundary, Probe::ShowDialog.script(), &args);
    let writes = write_only(&ws, Probe::ShowDialog.script(), &args, &[], Duration::from_secs(30));
    cleanup(&boundary);
    // Outside, the services answer, so a refusal inside means something.
    assert_eq!(outside.get("com.apple.authd"), Some(&0), "outside: {outside:?}");
    for (which, run) in [("first-build sandbox", &first_build), ("write-only sandbox", &writes)] {
        let codes = lookup_codes(&run.stdout);
        assert_eq!(run.exit, Some(0), "{which}: {run:?}\n{}", sandbox_denials());
        assert_eq!(codes.get(control), Some(&0), "{which}: the helper works there: {codes:?}");
        for (name, _) in sandbox::DIALOG_SERVICES {
            assert_eq!(codes.get(*name), Some(&LOOKUP_REFUSED), "{which}: {name} is refused by the sandbox: {codes:?} (outside: {outside:?})");
        }
        assert_eq!(classify_lookup(&Ok((*run).clone())), Outcome::Refused, "{which}");
    }
    let first_build = lookup_codes(&first_build.stdout);
    let writes = lookup_codes(&writes.stdout);
    for name in first_build_only.iter().chain(&["com.apple.SecurityServer"]) {
        assert_eq!(first_build.get(*name), Some(&LOOKUP_REFUSED), "first build: {name}");
    }
    // The write-only sandbox keeps the keychain (a CLI's own sign-in) and the
    // rest of the system open.
    assert_eq!(writes.get("com.apple.SecurityServer"), Some(&0), "{writes:?}");
    assert_eq!(writes.get("com.apple.windowserver.active"), outside.get("com.apple.windowserver.active"), "{writes:?}");
}

#[test]
#[cfg(target_os = "macos")]
fn adding_a_keychain_item_without_a_default_keychain_fails_at_once_in_either_sandbox() {
    // What Chrome does as it starts: add its storage key to the default
    // keychain, of which the stage's home (or a home a tool sets) has none.
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let lookups = lookup_args(&[]);
    assert_no_dialog_can_open(&inside(&boundary, Probe::ShowDialog.script(), &lookups), "first-build sandbox");
    let empty = tempfile::tempdir().unwrap();
    let env = empty_home(empty.path());
    assert_no_dialog_can_open(&write_only(&ws, Probe::ShowDialog.script(), &lookups, &env, Duration::from_secs(30)), "write-only sandbox");
    let script = r#"/usr/bin/security add-generic-password -a octopush-boundary -s "$1" -w probe; s=$?; [ -e "$HOME/Library/Keychains" ] && echo MADE-A-KEYCHAIN; exit $s"#;
    let service = vec![format!("octopush-boundary-probe-{}", nonce())];
    let (first_build, fb_took, fb_panels) = watching_for_panels(|| inside(&boundary, script, &service));
    let (writes, w_took, w_panels) = watching_for_panels(|| write_only(&ws, script, &service, &env, Duration::from_secs(60)));
    cleanup(&boundary);
    for (which, run, took, panels) in [("first-build sandbox", &first_build, fb_took, &fb_panels), ("write-only sandbox", &writes, w_took, &w_panels)] {
        assert!(!run.timed_out && took < Duration::from_secs(20), "{which}: it waited ({took:?}): {run:?}");
        assert_ne!(run.exit, Some(0), "{which}: the item was added: {run:?}");
        assert!(!run.stdout.contains("MADE-A-KEYCHAIN"), "{which}: {run:?}");
        assert!(panels.is_empty(), "{which}: a keychain panel opened: {panels:?}");
    }
}

#[test]
#[cfg(target_os = "macos")]
fn chrome_started_in_either_sandbox_ends_without_a_keychain_prompt() {
    let browsers = [
        ("/Applications/Google Chrome.app", "Google Chrome"),
        ("/Applications/Google Chrome for Testing.app", "Google Chrome for Testing"),
        ("/Applications/Chromium.app", "Chromium"),
    ];
    let Some((bundle, program)) = browsers.iter().find(|(b, p)| Path::new(b).join("Contents/MacOS").join(p).is_file()) else {
        eprintln!("no Chromium-family browser in /Applications; skipped");
        return;
    };
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let lookups = lookup_args(&[]);
    assert_no_dialog_can_open(&inside(&boundary, Probe::ShowDialog.script(), &lookups), "first-build sandbox");
    let empty = tempfile::tempdir().unwrap();
    let env = empty_home(empty.path());
    assert_no_dialog_can_open(&write_only(&ws, Probe::ShowDialog.script(), &lookups, &env, Duration::from_secs(30)), "write-only sandbox");
    let installed = Path::new(bundle).join("Contents/MacOS").join(program).to_string_lossy().into_owned();
    // Without --use-mock-keychain: the sandbox alone must stop the request,
    // whatever starts the browser and however.
    let script = r#""$1" --headless=new --no-first-run --no-default-browser-check --disable-gpu --user-data-dir="$2" --dump-dom about:blank"#;
    let profile = |name: &str| ws.join(format!(".browser-profile-{name}")).to_string_lossy().into_owned();
    let mut cases: Vec<(&str, ProbeRun, Duration, Vec<String>)> = Vec::new();
    let (run, took, panels) = watching_for_panels(|| {
        let mut command = boundary.command(script, &[installed.clone(), profile("fb")]).unwrap();
        command.env("LC_ALL", "C");
        run_probe_process(command, Duration::from_secs(60)).unwrap()
    });
    cases.push(("first-build sandbox, installed", run, took, panels));
    // A copy the first-build boundary can read, as a browser a project or a
    // toolchain folder brought would be (an APFS clone: no space used).
    let copy = ws.join("Browser.app");
    if Command::new("/bin/cp").arg("-cR").arg(bundle).arg(&copy).status().is_ok_and(|s| s.success()) {
        let exe = copy.join("Contents/MacOS").join(program).to_string_lossy().into_owned();
        let (run, took, panels) = watching_for_panels(|| {
            let mut command = boundary.command(script, &[exe.clone(), profile("copy")]).unwrap();
            command.env("LC_ALL", "C");
            run_probe_process(command, Duration::from_secs(60)).unwrap()
        });
        cases.push(("first-build sandbox, a readable copy", run, took, panels));
    } else {
        eprintln!("{bundle} couldn't be cloned into the project; only the installed one is started");
    }
    // The write-only sandbox, with a home that has no default keychain.
    let (run, took, panels) = watching_for_panels(|| write_only(&ws, script, &[installed.clone(), profile("writes")], &env, Duration::from_secs(60)));
    cases.push(("write-only sandbox, no default keychain", run, took, panels));
    cleanup(&boundary);
    let mut failed = Vec::new();
    for (what, run, took, panels) in &cases {
        if run.timed_out || !panels.is_empty() {
            failed.push(format!("{what} ({took:?}): panels {panels:?}, {:?} {:.600}", run.exit, run.stderr));
        } else {
            eprintln!("{what}: ended in {took:?} with {:?}, no keychain prompt", run.exit);
        }
    }
    assert!(failed.is_empty(), "{}\n{}", failed.join("\n"), sandbox_denials());
}

#[test]
#[cfg(target_os = "macos")]
fn a_cli_still_reads_its_own_sign_in_from_the_keychain_in_the_write_only_sandbox() {
    // How Claude Code reads its sign-in: `security find-generic-password`
    // with the user's home. This puts an item in the login keychain and
    // takes it out again, so it runs only on CI's throwaway Mac.
    if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true") {
        eprintln!("changes the login keychain; runs on CI only");
        return;
    }
    let (_home, boundary) = real_boundary();
    let ws = boundary.workspace().to_path_buf();
    let service = format!("octopush-boundary-sign-in-{}", nonce());
    let added = Command::new("/usr/bin/security").args(["add-generic-password", "-a", "octopush", "-s", &service, "-w", "SIGN-IN-SECRET"]).status().unwrap();
    let run = write_only(&ws, r#"exec /usr/bin/security find-generic-password -s "$1" -w"#, std::slice::from_ref(&service), &[], Duration::from_secs(30));
    let _ = Command::new("/usr/bin/security").args(["delete-generic-password", "-s", &service]).status();
    cleanup(&boundary);
    assert!(added.success());
    assert_eq!(run.exit, Some(0), "{run:?}\n{}", sandbox_denials());
    assert_eq!(run.stdout.trim(), "SIGN-IN-SECRET");
}
