//! Contract tests: recorded Codex CLI output, run through the REAL code.
//!
//! Octopush builds `codex exec` argv and folds its `--json` stream. Each
//! surface has a fixture under `tests/fixtures/codex/<cli-version>/` (see the
//! README there for which files are real recordings and which are synthetic)
//! and a test here that feeds it to the production function, so a change in
//! Codex's flags or events shows up as one red test naming the fixture.
//!
//! | Surface | Production code |
//! |---|---|
//! | `codex exec --help`, `codex exec resume --help` (the flags the argv uses) | `CliDialect::argv` / `resume_argv` / `push_flags` / `push_effort_args` |
//! | `codex exec -c <key>=<value>` per key (stderr; `codex/0.180.0/config/`) | the `-c` keys of every argv above, `sandbox::codex_home_overrides` |
//! | ``Error: Not logged in.`` (stderr, exit 1, no JSONL) | `build_codex_outcome`, `codex_resume_failure` |
//! | `codex --version` | `agent_adapter::parse_codex_version` |
//! | `codex exec resume --help` (the probe) | `agent_adapter::codex_help_lists_exec_resume` |
//! | `codex exec resume` with an unknown session (stderr, exit 1) | `cli_runner::codex_resume_failure` |
//! | the resumed `--json` stream | `codex_fold_event`, `codex_usage_from_event`, `usage_since`, `build_codex_outcome` |
//! | a turn an OpenAI spend limit stopped (`codex/0.172.0/`, constructed) | `codex_spend_limit`, `codex_fold_event`, `build_codex_outcome`, `codex_resume_failure` |

use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::agent_adapter::{codex_help_lists_exec_resume, parse_codex_version};
use crate::orchestrator::cli_runner::{
    build_codex_outcome, codex_fold_event, codex_resume_failure, codex_resume_skip_reason, codex_session_usage,
    codex_spend_limit, codex_takes_effort_flag, codex_usage_from_event, codex_resume_failure_notice,
    codex_writable_root_args, is_codex_signed_out, is_resume_problem, is_spend_limit, is_usage_unreported,
    merge_resume_fallback, spend_limit_message, sum_usage, usage_drift_notice, usage_since, CliDialect, CliUsage,
    CodexAccum, CodexWriteScope, SpendLimit, CODEX_SIGNED_OUT_LINE,
};
use crate::orchestrator::types::{ArtifactKind, SessionUsage, StageStatus};

struct Rec {
    dir: PathBuf,
    version: String,
}

impl Rec {
    fn label(&self, rel: &str) -> String {
        format!("codex/{}/{rel}", self.version)
    }
    fn has(&self, rel: &str) -> bool {
        self.dir.join(rel).exists()
    }
    fn text(&self, rel: &str) -> String {
        std::fs::read_to_string(self.dir.join(rel))
            .unwrap_or_else(|e| panic!("[{}] fixture missing or unreadable: {e}", self.label(rel)))
    }
    fn jsonl(&self, rel: &str) -> Vec<Value> {
        self.text(rel)
            .lines()
            .enumerate()
            .filter(|(_, l)| !l.trim().is_empty())
            .map(|(i, l)| {
                serde_json::from_str(l).unwrap_or_else(|e| panic!("[{}:{}] line is not JSON: {e}", self.label(rel), i + 1))
            })
            .collect()
    }
}

/// Every recorded Codex version (a directory with a `VERSION` file).
fn recordings() -> Vec<Rec> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex");
    let mut out: Vec<Rec> = std::fs::read_dir(&root)
        .unwrap_or_else(|e| panic!("fixture root {} unreadable: {e}", root.display()))
        .flatten()
        .filter(|e| e.path().join("VERSION").exists())
        .map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let version = std::fs::read_to_string(e.path().join("VERSION")).unwrap().trim().to_string();
            assert_eq!(version, name, "[codex/{name}/VERSION] says `{version}`");
            Rec { dir: e.path(), version }
        })
        .collect();
    assert!(!out.is_empty(), "no Codex fixture versions under {}", root.display());
    out.sort_by(|a, b| a.version.cmp(&b.version));
    out
}

/// The recordings that have `rel` (not every version records every
/// surface); at least one does.
fn recordings_with(rel: &str) -> Vec<Rec> {
    let out: Vec<Rec> = recordings().into_iter().filter(|r| r.has(rel)).collect();
    assert!(!out.is_empty(), "no Codex recording has {rel}");
    out
}

/// The flags (not values) in `args`: `-m`, `--json`, …; never the `-` stdin marker.
fn flags(args: &[String]) -> Vec<&str> {
    args.iter().map(String::as_str).filter(|a| a.starts_with('-') && *a != "-").collect()
}

/// True when the help text lists `flag` as an option (`-m, --model`, `--json`).
fn help_lists(help: &str, flag: &str) -> bool {
    help.lines().map(str::trim_start).any(|l| {
        l.starts_with(&format!("{flag} ")) || l.starts_with(&format!("{flag},")) || l == flag || l.contains(&format!(", {flag}"))
    })
}

const SESSION: &str = "01a1e4ff-fb0a-7ab2-aa00-7b42b409160a";
/// A stage's worktree, with a space: it stays one argument.
const WORKTREE: &str = "/Users/u/Octopush Worktrees/ws-1";

#[test]
fn version_file_matches_the_recorded_cli() {
    for r in recordings() {
        let v = r.text("version.txt");
        assert_eq!(v.trim(), format!("codex-cli {}", r.version), "[{}]", r.label("version.txt"));
        assert_eq!(parse_codex_version(&v).as_deref(), Some(r.version.as_str()), "[{}]", r.label("version.txt"));
    }
}

#[test]
fn exec_resume_probe_accepts_the_recorded_help_and_nothing_else() {
    for r in recordings() {
        let resume = r.text("exec-resume-help.txt");
        assert!(codex_help_lists_exec_resume(&resume), "[{}] probe rejects the real help", r.label("exec-resume-help.txt"));
        // `codex exec --help` (no resume usage line) and the top-level help
        // are not the subcommand's help.
        assert!(!codex_help_lists_exec_resume(&r.text("exec-help.txt")));
        if r.has("cli-help.txt") {
            assert!(!codex_help_lists_exec_resume(&r.text("cli-help.txt")));
        }
        // `codex exec` lists the subcommand.
        assert!(r.text("exec-help.txt").lines().any(|l| l.trim_start().starts_with("resume ")));
    }
}

#[test]
fn resume_argv_flags_sit_where_the_recorded_help_accepts_them() {
    for r in recordings() {
        let exec = r.text("exec-help.txt");
        let resume = r.text("exec-resume-help.txt");
        // The constraint the argv is built around: `resume` takes no sandbox flag.
        assert!(!help_lists(&resume, "-s") && !help_lists(&resume, "--sandbox"), "[{}]", r.label("exec-resume-help.txt"));
        if r.has("resume/sandbox-after-subcommand.stderr") {
            assert!(r.text("resume/sandbox-after-subcommand.stderr").contains("unexpected argument '-s' found"));
        }
        // `--effort` is passed exactly on the versions whose help lists it.
        let takes_flag = codex_takes_effort_flag(Some(r.version.as_str()));
        assert_eq!(help_lists(&exec, "--effort"), takes_flag, "[{}]", r.label("exec-help.txt"));
        assert_eq!(help_lists(&resume, "--effort"), takes_flag, "[{}]", r.label("exec-resume-help.txt"));
        let effort = CliDialect::Codex.effort_args_for("gpt-5.5", Some(crate::providers::Effort::High), Some(r.version.as_str()));
        let want: [&str; 2] = if takes_flag { ["--effort", "high"] } else { ["-c", "model_reasoning_effort=\"high\""] };
        assert_eq!(effort, want, "[codex {}]", r.version);

        for (read_only, scope) in [
            (true, CodexWriteScope::Workspace),
            (false, CodexWriteScope::Workspace),
            (false, CodexWriteScope::MissionSandbox),
        ] {
            let d = CliDialect::Codex;
            let fresh = d.argv("gpt-5.5", "", 25, read_only, scope, WORKTREE);
            let mut a = d.resume_argv("gpt-5.5", SESSION, 25, read_only, scope, WORKTREE).unwrap();
            // What the runner adds: the effort and the writable root.
            d.push_effort_args(&mut a, "gpt-5.5", Some(crate::providers::Effort::High), Some(r.version.as_str()));
            if !read_only && scope == CodexWriteScope::Workspace {
                d.push_flags(&mut a, codex_writable_root_args("/tmp/cache-root"));
            }
            let at = a.iter().position(|x| x == "resume").expect("resume subcommand");
            assert_eq!(a[0], "exec");
            // Everything the fresh run passes, in the same order, before `resume`.
            assert_eq!(a[..at], fresh[..fresh.len() - 1], "{a:?}");
            assert_eq!(a[at + 1], SESSION);
            assert_eq!(a.last().map(String::as_str), Some("-"), "prompt on stdin: {a:?}");
            for f in flags(&a[1..at]) {
                assert!(help_lists(&exec, f), "[{}] `codex exec` doesn't list {f}", r.label("exec-help.txt"));
            }
            for f in flags(&a[at + 1..]) {
                assert!(help_lists(&resume, f), "[{}] `codex exec resume` doesn't list {f}", r.label("exec-resume-help.txt"));
            }
            assert!(a.windows(2).any(|w| w == effort.as_slice()), "{a:?}");
            // Since 0.172.0 a resume restores the thread's saved directory,
            // permissions and roots unless overridden (#1110): the worktree
            // and the sandbox are named before `resume`, where `codex exec`
            // reads them, and the writable root rides its `-c` override.
            let before = |flag: &str, value: &str| a[..at].windows(2).any(|w| w[0] == flag && w[1] == value);
            assert!(before("-C", WORKTREE), "{a:?}");
            assert!(!a[at..].iter().any(|x| x == "-C" || x == "--cd"), "{a:?}");
            match (read_only, scope) {
                (true, _) => {
                    assert!(before("--sandbox", "read-only"), "{a:?}");
                    // Since 0.174.0 `codex exec` honors the configured
                    // approval policy and a resume keeps the saved one.
                    assert!(before("-c", "approval_policy=\"never\""), "{a:?}");
                }
                (false, CodexWriteScope::Workspace) => {
                    assert!(before("--sandbox", "workspace-write"), "{a:?}");
                    assert!(before("-c", "approval_policy=\"never\""), "{a:?}");
                    let root = &codex_writable_root_args("/tmp/cache-root")[1];
                    assert!(a.windows(2).any(|w| w[0] == "-c" && w[1] == *root), "{a:?}");
                }
                (false, CodexWriteScope::MissionSandbox) => {
                    assert!(a[..at].contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()), "{a:?}")
                }
            }
            // A sandboxed writer's home overrides sit before the trailing `-`
            // and are flags `codex exec` lists.
            if scope == CodexWriteScope::MissionSandbox {
                let mut h = a.clone();
                d.push_flags(&mut h, crate::orchestrator::sandbox::codex_home_overrides("/tmp/codex-home"));
                assert_eq!(h.last().map(String::as_str), Some("-"), "{h:?}");
                assert!(h.windows(2).any(|w| w[0] == "-c" && w[1] == "sqlite_home=\"/tmp/codex-home\""), "{h:?}");
                assert!(h.windows(2).any(|w| w[0] == "-c" && w[1] == "log_dir=\"/tmp/codex-home/log\""), "{h:?}");
            }
        }
    }
}

/// Every argv a Codex stage can launch on `version`, fresh and resumed, with
/// what the runner adds: the effort, the writable root (a writer in Codex's
/// sandbox) and the home overrides (a writer in a sandboxed mission).
fn every_codex_argv(version: &str) -> Vec<Vec<String>> {
    let d = CliDialect::Codex;
    let mut out = Vec::new();
    for (read_only, scope) in [
        (true, CodexWriteScope::Workspace),
        (false, CodexWriteScope::Workspace),
        (false, CodexWriteScope::MissionSandbox),
    ] {
        for mut a in [
            d.argv("gpt-5.5", "", 25, read_only, scope, WORKTREE),
            d.resume_argv("gpt-5.5", SESSION, 25, read_only, scope, WORKTREE).unwrap(),
        ] {
            d.push_effort_args(&mut a, "gpt-5.5", Some(crate::providers::Effort::High), Some(version));
            match (read_only, scope) {
                (false, CodexWriteScope::Workspace) => d.push_flags(&mut a, codex_writable_root_args("/tmp/cache-root")),
                (false, CodexWriteScope::MissionSandbox) => {
                    d.push_flags(&mut a, crate::orchestrator::sandbox::codex_home_overrides("/tmp/codex-home"))
                }
                _ => {}
            }
            out.push(a);
        }
    }
    out
}

/// Since 0.175.0 `-c` refuses a key Codex doesn't know (#1529). On each
/// recording with a capture per key (`config/<key>.stderr`), every `-c` key
/// a stage passes has one, Codex knows it, and none is a key Codex says to
/// pass as a dedicated flag instead; every flag is one the help lists.
#[test]
fn every_config_key_a_stage_passes_is_one_codex_knows() {
    for r in recordings_with("config/made_up_key.stderr") {
        let exec = r.text("exec-help.txt");
        let resume = r.text("exec-resume-help.txt");
        // What an unknown key gets, so the check below can see one.
        let unknown = r.text("config/made_up_key.stderr");
        assert!(unknown.contains("unknown configuration field `made_up_key`"), "[{}]", r.label("config/made_up_key.stderr"));
        for a in every_codex_argv(&r.version) {
            let at = a.iter().position(|x| x == "resume").unwrap_or(a.len());
            for f in flags(&a[1..at]) {
                assert!(help_lists(&exec, f), "[{}] `codex exec` doesn't list {f}: {a:?}", r.label("exec-help.txt"));
            }
            for f in flags(&a[at..]) {
                assert!(help_lists(&resume, f), "[{}] `codex exec resume` doesn't list {f}: {a:?}", r.label("exec-resume-help.txt"));
            }
            for w in a.windows(2).filter(|w| w[0] == "-c") {
                let key = w[1].split_once('=').map(|(k, _)| k).unwrap_or_else(|| panic!("`-c {}` has no `=`", w[1]));
                let rel = format!("config/{key}.stderr");
                assert!(r.has(&rel), "[{}] `-c {key}` was never recorded on this version", r.label(&rel));
                let said = r.text(&rel);
                assert!(!said.contains("unknown configuration field"), "[{}] Codex refuses `{key}`", r.label(&rel));
                assert!(!said.contains("deprecated. Use --"), "[{}] Codex wants `{key}` as a flag: {a:?}", r.label(&rel));
            }
        }
    }
}

/// From 0.176.0 Codex without a sign-in or an API key stops before any JSON
/// event. The stage reads that as a sign-in stop, keeps Codex's own words,
/// and a resume doesn't fall back to a fresh run that meets the same wall.
#[test]
fn not_logged_in_reads_as_a_sign_in_stop() {
    for r in recordings_with("config/approval_policy.stderr") {
        let stderr = r.text("config/approval_policy.stderr");
        let accum = CodexAccum::default();
        let out = build_codex_outcome(&accum, CliUsage::default(), false, ArtifactKind::Diff, "gpt-5.5", &stderr);
        assert!(matches!(out.status, StageStatus::Failed));
        let err = out.error.as_deref().unwrap();
        assert_eq!(err.lines().next(), Some(CODEX_SIGNED_OUT_LINE), "{err}");
        assert!(is_codex_signed_out(err), "{err}");
        assert!(err.contains("Error: Not logged in."), "Codex's own words are kept: {err}");
        assert!(!is_usage_unreported(err), "nothing ran, nothing spent: {err}");
        assert!(!crate::fleet_status::is_transient_halt(Some(err)), "{err}");
        assert_eq!(codex_resume_failure(SESSION, &accum, true, &stderr), None);
        // An unknown key is not a sign-in stop.
        let other = build_codex_outcome(&accum, CliUsage::default(), false, ArtifactKind::Diff, "gpt-5.5", &r.text("config/made_up_key.stderr"));
        assert!(!is_codex_signed_out(other.error.as_deref().unwrap()));
    }
}

#[test]
fn unknown_session_falls_back_to_a_fresh_run() {
    for r in recordings_with("resume/unknown-session.stdout") {
        let stdout = r.text("resume/unknown-session.stdout");
        let stderr = r.text("resume/unknown-session.stderr");
        let mut accum = CodexAccum::default();
        for line in stdout.lines().filter(|l| !l.trim().is_empty()) {
            codex_fold_event(&mut accum, &serde_json::from_str(line).unwrap());
        }
        assert!(accum.session_id.is_none() && !accum.activity, "no JSONL at all on an unknown session");
        let out = build_codex_outcome(&accum, CliUsage::default(), false, ArtifactKind::Diff, "gpt-5.5", &stderr);
        assert!(matches!(out.status, StageStatus::Failed));
        assert!(!is_usage_unreported(out.error.as_deref().unwrap()), "nothing ran, nothing spent");
        let why = codex_resume_failure(SESSION, &accum, true, &stderr).expect("falls back");
        assert!(why.contains("no rollout found"), "{why}");
    }
}

#[test]
fn a_resumed_stream_keeps_its_session_id() {
    for r in recordings_with("stream-json/fresh-offline.jsonl") {
        let mut fresh = CodexAccum::default();
        for v in r.jsonl("stream-json/fresh-offline.jsonl") {
            codex_fold_event(&mut fresh, &v);
        }
        let mut resumed = CodexAccum::default();
        for v in r.jsonl("stream-json/resume-offline.jsonl") {
            codex_fold_event(&mut resumed, &v);
        }
        assert!(fresh.session_id.is_some());
        assert_eq!(resumed.session_id, fresh.session_id, "[{}]", r.label("stream-json/resume-offline.jsonl"));
        let requested = fresh.session_id.clone().unwrap();
        assert_eq!(codex_resume_failure(&requested, &resumed, false, ""), None);
        // A stream that names another session never counts as resumed.
        assert!(codex_resume_failure("another-id", &resumed, false, "").is_some());
    }
}

/// Fold a stream the way `CliRunner::run_attempt` does.
fn fold(events: &[Value]) -> (CodexAccum, HashMap<String, CliUsage>) {
    let mut accum = CodexAccum::default();
    let mut map = HashMap::new();
    for v in events {
        codex_fold_event(&mut accum, v);
        if let Some((id, u)) = codex_usage_from_event(v) {
            let key = id.unwrap_or_else(|| format!("anon-{}", map.len()));
            map.insert(key, u);
        }
    }
    (accum, map)
}

#[test]
fn a_resumed_turn_counts_only_its_own_tokens() {
    for r in recordings_with("stream-json/resume.jsonl") {
        let (accum, map) = fold(&r.jsonl("stream-json/resume.jsonl"));
        assert_eq!(accum.session_id.as_deref(), Some(SESSION));
        assert!(!accum.turn_open);
        // What the earlier run had reported (its `turn.completed` total).
        let baseline = SessionUsage { input_tokens: 20_000, output_tokens: 4_000, cache_read_tokens: 100_000, cache_creation_tokens: 0 };
        let total = sum_usage(&map);
        assert_eq!(total.input_tokens, 184_000 - 150_000);
        assert_eq!(total.cache_read_input_tokens, 150_000);
        let (counted, drift) = usage_since(&map, Some(baseline), Some(SESSION), accum.session_id.as_deref());
        assert_eq!(drift, None);
        let own = sum_usage(&counted);
        assert_eq!(own.input_tokens, 34_000 - 20_000);
        assert_eq!(own.cache_read_input_tokens, 50_000);
        assert_eq!(own.output_tokens, 9_100 - 4_000);
        let out = build_codex_outcome(&accum, own, true, ArtifactKind::Diff, "gpt-5.5", "");
        assert!(matches!(out.status, StageStatus::Done), "{:?}", out.error);
        assert!(out.artifact.text.starts_with("Addressed the review"));
        assert_eq!(out.input_tokens, 14_000);
        assert_eq!(codex_resume_failure(SESSION, &accum, false, ""), None);
        // The next resume subtracts the whole running total.
        assert_eq!(
            codex_session_usage(&accum, &total),
            Some(SessionUsage { input_tokens: 34_000, output_tokens: 9_100, cache_read_tokens: 150_000, cache_creation_tokens: 0 })
        );
        // Without a baseline (a fresh run), the map is untouched.
        assert_eq!(usage_since(&map, None, None, accum.session_id.as_deref()), (map.clone(), None));
    }
}

#[test]
fn a_resume_that_fails_before_any_message_falls_back_and_keeps_usage_unknown() {
    for r in recordings_with("stream-json/resume-turn-failed.jsonl") {
        let (accum, map) = fold(&r.jsonl("stream-json/resume-turn-failed.jsonl"));
        let baseline = SessionUsage { input_tokens: 1, ..Default::default() };
        let own = sum_usage(&usage_since(&map, Some(baseline), Some(SESSION), accum.session_id.as_deref()).0);
        let resumed = build_codex_outcome(&accum, own, false, ArtifactKind::Diff, "gpt-5.5", "");
        assert!(matches!(resumed.status, StageStatus::Failed));
        // The turn started and never completed: its spend is unknown (#744).
        assert!(is_usage_unreported(resumed.error.as_deref().unwrap()));
        assert!(codex_session_usage(&accum, &sum_usage(&map)).is_none(), "an open turn leaves the total unknown");
        let why = codex_resume_failure(SESSION, &accum, true, "").expect("falls back once");
        assert!(why.contains("context window"), "{why}");

        // The fresh fallback finished: its result, both attempts' spend, and
        // the resumed attempt's unknown spend still flagged.
        let (fresh_accum, fresh_map) = fold(&r.jsonl("stream-json/resume.jsonl"));
        let fresh = build_codex_outcome(&fresh_accum, sum_usage(&fresh_map), true, ArtifactKind::Diff, "gpt-5.5", "");
        let fresh_input = fresh.input_tokens;
        let merged = merge_resume_fallback(resumed, fresh);
        assert!(matches!(merged.status, StageStatus::Done));
        assert_eq!(merged.input_tokens, fresh_input);
        assert!(merged.cli.usage_unreported);
        assert!(!merged.cli.usage_unreported_journaled, "the resumed stop was never journaled");

        // A drift-only unknown on the fresh run was journaled by its notice.
        let mut drifted = build_codex_outcome(&fresh_accum, sum_usage(&fresh_map), true, ArtifactKind::Diff, "gpt-5.5", "");
        drifted.cli.usage_unreported = true;
        drifted.cli.usage_unreported_journaled = true;
        let clean_resumed = build_codex_outcome(&fresh_accum, sum_usage(&fresh_map), true, ArtifactKind::Diff, "gpt-5.5", "");
        assert!(clean_resumed.error.is_none() && !clean_resumed.cli.usage_unreported);
        let merged = merge_resume_fallback(clean_resumed, drifted);
        assert!(merged.cli.usage_unreported && merged.cli.usage_unreported_journaled);
    }
}

#[test]
fn resume_is_skipped_without_the_subcommand_or_a_baseline() {
    assert!(codex_resume_skip_reason(false, true).unwrap().contains("no `codex exec resume`"));
    assert!(codex_resume_skip_reason(true, false).unwrap().contains("never reported usage"));
    assert_eq!(codex_resume_skip_reason(true, true), None);
}

/// The resumed recording's total, minus a baseline above it in one field
/// (usage drift): nothing is subtracted, the raw usage is counted and the
/// reason says why — never a ~0 count.
#[test]
fn a_resumed_total_below_its_baseline_counts_the_raw_usage_and_says_why() {
    for r in recordings_with("stream-json/resume.jsonl") {
        let (accum, map) = fold(&r.jsonl("stream-json/resume.jsonl"));
        let total = sum_usage(&map);
        // Output is above what the session now reports; the rest is below.
        let baseline = SessionUsage { input_tokens: 1, output_tokens: total.output_tokens + 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
        let (counted, drift) = usage_since(&map, Some(baseline), Some(SESSION), accum.session_id.as_deref());
        assert_eq!(sum_usage(&counted), total, "raw usage, nothing subtracted");
        let why = drift.expect("drift is reported");
        assert!(why.contains("below what it had reported"), "{why}");
        assert!(usage_drift_notice(&why).starts_with("Usage not reported exactly"));
        let out = build_codex_outcome(&accum, sum_usage(&counted), true, ArtifactKind::Diff, "gpt-5.5", "");
        assert_eq!(out.input_tokens, total.input_tokens, "not ~0");
    }
}

/// Codex streamed another session id than the one resumed: its total is not
/// a continuation of the stored baseline, so nothing is subtracted.
#[test]
fn a_resumed_stream_for_another_session_counts_the_raw_usage_and_says_why() {
    for r in recordings_with("stream-json/resume.jsonl") {
        let (accum, map) = fold(&r.jsonl("stream-json/resume.jsonl"));
        let total = sum_usage(&map);
        let baseline = SessionUsage { input_tokens: 20_000, output_tokens: 4_000, cache_read_tokens: 100_000, cache_creation_tokens: 0 };
        let other = "00000000-0000-4000-8000-000000000000";
        let (counted, drift) = usage_since(&map, Some(baseline), Some(other), accum.session_id.as_deref());
        assert_eq!(sum_usage(&counted), total, "raw usage, nothing subtracted");
        let why = drift.expect("a session mismatch is reported");
        assert!(why.contains(other) && why.contains(SESSION), "{why}");
    }
}

#[test]
fn the_fallback_notice_says_could_not_resume_only_for_a_resume_problem() {
    for why in [
        "Codex answered with session b, not a",
        "thread/resume: thread/resume failed: no rollout found for thread id x (code -32600)",
        "unexpected argument '-s' found",
        "Codex ran out of room in the model's context window. Start a new thread.",
    ] {
        assert!(is_resume_problem(why), "{why}");
        assert!(codex_resume_failure_notice(why).starts_with("Codex could not resume"), "{why}");
    }
    for why in ["You've hit your usage limit.", "401 Unauthorized", "stream disconnected before completion: error sending request"] {
        assert!(!is_resume_problem(why), "{why}");
        let n = codex_resume_failure_notice(why);
        assert!(n.starts_with("Codex failed before answering on the resumed session"), "{n}");
        assert!(n.contains("running fresh once"), "{n}");
    }
}

/// The constructed spend-limit stream (`codex/0.172.0/`). It has no
/// `VERSION` file, so [`recordings`] skips it; see its README.
fn spend_limit_stream() -> Vec<Value> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex/0.172.0");
    Rec { dir, version: "0.172.0".into() }.jsonl("stream-json/spend-limit.jsonl")
}

const KEY_LIMIT: &str = "OpenAI spend limit reached for this API key. Raise it in your OpenAI account, then retry.";

#[test]
fn a_spend_limit_stops_the_stage_once_naming_the_limit() {
    let events = spend_limit_stream();
    let mut accum = CodexAccum::default();
    let mut entries = Vec::new();
    for v in &events {
        entries.extend(codex_fold_event(&mut accum, v));
    }
    assert_eq!(accum.spend_limit, Some(SpendLimit::ApiKey));
    // `error` and `turn.failed` carry the same message: one journal line,
    // in plain words, and no generic "codex error" line.
    let texts: Vec<&str> = entries.iter().filter_map(|e| e.get("text").and_then(Value::as_str)).collect();
    assert_eq!(texts, [KEY_LIMIT], "{entries:?}");

    let out = build_codex_outcome(&accum, CliUsage::default(), false, ArtifactKind::Diff, "gpt-5.5", "");
    assert!(matches!(out.status, StageStatus::Failed));
    let err = out.error.as_deref().unwrap();
    assert_eq!(err.lines().next(), Some(KEY_LIMIT), "{err}");
    assert!(is_spend_limit(err), "{err}");
    assert!(err.contains("codex error — Your API key has reached its spend limit."), "Codex's own words are kept: {err}");
    // A standing stop that needs the director, not a stall that clears itself.
    assert!(!crate::fleet_status::is_transient_halt(Some(err)), "{err}");
    // The turn started and never completed: its spend stays unknown (#744).
    assert!(is_usage_unreported(err), "{err}");
    assert_eq!(out.session_id.as_deref(), Some(SESSION));
}

#[test]
fn a_spend_limit_on_a_resumed_session_never_runs_fresh() {
    let (accum, _) = fold(&spend_limit_stream());
    // It failed before any assistant message, which would run fresh once;
    // the limit is the account's, so a fresh run would meet it too.
    assert_eq!(codex_resume_failure(SESSION, &accum, true, ""), None);
    assert_eq!(codex_resume_failure("another-id", &accum, true, ""), None);
    // The same failure without the limit still falls back once.
    let mut generic = accum.clone();
    generic.spend_limit = None;
    generic.error = Some("stream disconnected before completion".into());
    assert!(codex_resume_failure(SESSION, &generic, true, "").is_some());
}

#[test]
fn only_codexs_exact_spend_limit_messages_classify() {
    for (limit, words) in [
        (SpendLimit::ApiKey, "this API key"),
        (SpendLimit::Project, "this key's project"),
        (SpendLimit::Organization, "this key's organization"),
    ] {
        let said = limit.codex_message();
        assert_eq!(codex_spend_limit(said), Some(limit), "{said}");
        // `codex exec --json` appends the error's details in parentheses.
        assert_eq!(codex_spend_limit(&format!("{said} (request id abc)")), Some(limit), "{said}");
        let halt = spend_limit_message(limit);
        assert!(halt.starts_with(&format!("OpenAI spend limit reached for {words}.")), "{halt}");
        assert!(halt.ends_with("Raise it in your OpenAI account, then retry."), "{halt}");
    }
    for other in [
        "Quota exceeded. Check your plan and billing details.",
        "You've hit your usage limit.",
        "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
        "exceeded retry limit, last status: 429 Too Many Requests",
        "Your API key has reached its spend limit",
        "Your API key has reached its spend limit. Try again later.",
        "codex error — Your API key has reached its spend limit.",
        "spend limit exceeded",
        "",
    ] {
        assert_eq!(codex_spend_limit(other), None, "{other}");
    }
}

#[test]
fn a_generic_codex_error_keeps_todays_handling() {
    for r in recordings_with("stream-json/resume-turn-failed.jsonl") {
        let mut accum = CodexAccum::default();
        let mut entries = Vec::new();
        for v in r.jsonl("stream-json/resume-turn-failed.jsonl") {
            entries.extend(codex_fold_event(&mut accum, &v));
        }
        assert_eq!(accum.spend_limit, None, "[{}]", r.label("stream-json/resume-turn-failed.jsonl"));
        let said = accum.error.clone().unwrap();
        let texts: Vec<&str> = entries.iter().filter_map(|e| e.get("text").and_then(Value::as_str)).collect();
        let generic = format!("codex error — {said}");
        assert_eq!(texts, [generic.as_str(), generic.as_str()], "one line per event, as before");
        let out = build_codex_outcome(&accum, CliUsage::default(), false, ArtifactKind::Diff, "gpt-5.5", "");
        let err = out.error.as_deref().unwrap();
        assert!(err.starts_with(&said), "{err}");
        assert!(!is_spend_limit(err), "{err}");
    }
    // A message after the limit means Codex recovered: the limit goes with the error.
    let mut accum = CodexAccum::default();
    for v in spend_limit_stream() {
        codex_fold_event(&mut accum, &v);
    }
    codex_fold_event(
        &mut accum,
        &serde_json::json!({"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Done."}}),
    );
    assert_eq!((accum.spend_limit, accum.error.as_deref()), (None, None));
}

#[test]
fn the_resume_prompt_words_answers_and_review_findings_apart() {
    let answers = crate::orchestrator::format_blocker_feedback(None, &["use sqlite".to_string()]);
    let p = CliDialect::Codex.resume_prompt(Some(&answers));
    assert!(p.starts_with("Your director answered your questions:"), "{p}");
    assert!(p.contains("use sqlite"), "{p}");
    assert!(!p.contains("reviewer"), "{p}");
    let p = CliDialect::Codex.resume_prompt(Some("fix the parser"));
    assert!(p.starts_with("A reviewer sent your earlier work"), "{p}");
    assert!(p.contains("fix the parser"), "{p}");
    assert!(!p.contains("director"), "{p}");
}
