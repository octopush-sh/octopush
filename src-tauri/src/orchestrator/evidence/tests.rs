//! The evidence reader against its shared cases
//! (`tests/fixtures/evidence/cases.json`, which `src/lib/evidence.test.ts`
//! draws), the recorded streams, and random commands.

use super::shell::{read, MAX_COMMAND};
use super::*;
use crate::orchestrator::cli_runner::{codex_fold_event, CodexAccum};
use crate::orchestrator::live::{entries_from_stream_event, entries_in};
use crate::secret_scan::{KnownSecret, REDACTED};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, Instant};

const DIFF: &ArtifactKind = &ArtifactKind::Diff;

fn read_fixture(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn cases() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/evidence/cases.json");
    serde_json::from_str(&read_fixture(&path)).expect("cases")
}

fn scope() -> Scope {
    Scope::new(Path::new("/work/app"), Vec::new())
}

/// Which files of the worktree each edit reports, whatever way it names
/// them, and which of them count as changed (#1944).
#[cfg(unix)]
#[test]
fn an_edit_says_which_files_it_changed() {
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().join("app");
    std::fs::create_dir_all(app.join("src")).unwrap();
    std::os::unix::fs::symlink(&app, dir.path().join("link")).unwrap();
    std::os::unix::fs::symlink(app.join("src"), app.join("lib")).unwrap();
    let scope = Scope::new(&dir.path().join("link"), Vec::new());
    let long = "deep/".repeat(40) + "a.ts";
    let at = |p: &str| app.join(p).to_string_lossy().into_owned();
    let entry = |id: &str, tool: &str, path: &str| {
        let mut e = json!({ "kind": "tool", "tool": tool, "callId": id });
        note_call(&mut e, Some(&json!({ "file_path": path })), &scope);
        e
    };
    let files = |path: &str| entry("1", "Edit", path)["files"].clone();
    for path in [at("src/a.ts"), at("lib/a.ts"), at("src/new/../a.ts"), "src/a.ts".into(), dir.path().join("link/src/a.ts").to_string_lossy().into()] {
        assert_eq!(files(&path), json!(["src/a.ts"]), "{path}");
    }
    assert_eq!(files(&at(&long)), json!([long]), "whole, where the hint is cut");
    assert_eq!(files("../other/a.ts"), json!([]));
    assert_eq!(files(&dir.path().join("notes.md").to_string_lossy()), Value::Null);
    let mut both = json!({ "kind": "tool", "tool": "edit_file" });
    note_files(&mut both, &["src/a.ts", &at("b.ts"), "/tmp/c.ts"], &scope);
    assert_eq!(both["files"], json!(["src/a.ts", "b.ts"]));

    let result = |id: &str, ok: bool| json!({ "kind": "tool_result", "callId": id, "ok": ok, "detail": "" });
    let edits = [entry("1", "Edit", "a.ts"), result("1", true), entry("2", "Write", "b.ts"), result("2", false), entry("3", "Edit", "c.ts"), both];
    let changed = |entries: &[Value]| files_changed(entries).unwrap();
    let list = |files: &[&str]| files.iter().map(|f| f.to_string()).collect::<Vec<_>>();
    assert_eq!(changed(&edits), (list(&["a.ts", "c.ts", "src/a.ts", "b.ts"]), false), "one that failed changed nothing");
    let undone = json!({ "kind": "notice", "text": "discarded", "reverted": true });
    assert_eq!(changed(&[&edits[..2], &[undone, entry("4", "Edit", "d.ts")]].concat()).0, ["d.ts"]);
    let old = json!({ "kind": "tool", "tool": "Edit", "callId": "5", "hint": "/work/app/a.ts" });
    assert_eq!(files_changed(&[&edits[..2], &[old]].concat()), None);
    assert!(changed(&[bash("6", json!({ "command": "touch e.ts" }))]).0.is_empty());
    // One patch can change thousands: the entry keeps some, and says so.
    let many: Vec<String> = (0..5000).map(|i| format!("gen/{i}.ts")).collect();
    let mut patch = json!({ "kind": "tool", "tool": "edit_file" });
    note_files(&mut patch, &many.iter().map(String::as_str).collect::<Vec<_>>(), &scope);
    assert_eq!((patch["files"].as_array().unwrap().len(), &patch["filesCut"]), (FILES_KEPT, &json!(true)));
    assert_eq!(changed(&[patch]), (many[..FILES_KEPT].to_vec(), true));
}

/// A tool call as a Claude Code stage journals it.
fn call(tool: &str, id: &str, input: Value) -> Value {
    let event = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": tool, "input": input }] } });
    entries_in(&event, &scope()).remove(0)
}

fn bash(id: &str, input: Value) -> Value {
    call("Bash", id, input)
}

fn answer(id: &str, is_error: bool, text: &str) -> Value {
    let event = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "is_error": is_error, "content": text }] } });
    entries_in(&event, &scope()).remove(0)
}

fn exit(id: &str, code: i64) -> Value {
    if code == 0 { answer(id, false, "done") } else { answer(id, true, &format!("Exit code {code}\nsomething broke")) }
}

fn edit(path: &str) -> Value {
    call("Edit", &format!("edit-{path}"), json!({ "file_path": path }))
}

/// One command and its exit code, as a whole journal.
fn ran(command: &str, code: i64) -> [Value; 2] {
    [bash("c1", json!({ "command": command })), exit("c1", code)]
}

/// [`ran`], as an API stage journals it.
fn api_ran(command: &str, code: i64) -> [Value; 2] {
    let mut call = json!({ "kind": "tool", "tool": "run_command" });
    note_call(&mut call, Some(&json!({ "command": command })), &scope());
    [call, api_result(code == 0, "done", Some(code as i32), false)]
}

/// Each class the journal shows, with its result.
fn shows(journal: &[Value]) -> BTreeMap<String, String> {
    let text = |v: Value| v.as_str().unwrap_or_default().to_string();
    from_journal(journal, DIFF, "").checks.into_iter().map(|c| (text(json!(c.class)), text(json!(c.result)))).collect()
}

fn result_of(journal: &[Value], class: CheckClass) -> Option<CheckResult> {
    from_journal(journal, DIFF, "").checks.iter().find(|c| c.class == class).map(|c| c.result)
}

fn claim_state(journal: &[Value], says: &str) -> Vec<ClaimState> {
    from_journal(journal, DIFF, says).unbacked.iter().map(|u| u.state).collect()
}

#[test]
fn a_command_shows_only_what_its_exit_status_proves() {
    let mut wrong = Vec::new();
    for group in cases()["commands"].as_array().expect("groups") {
        for case in group["cases"].as_array().expect("cases") {
            let command = case[0].as_str().expect("a command");
            for (at, code) in [(1, 0), (2, 1)] {
                let want: BTreeMap<String, String> = serde_json::from_value(case[at].clone()).expect("results");
                let got = shows(&if group["tool"] == "run_command" { api_ran(command, code) } else { ran(command, code) });
                if got != want {
                    wrong.push(format!("{command:?} exit {code} ({}): got {got:?}, want {want:?}", group["about"]));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// The result of the test check, and why it is unknown (#1920).
fn why_of(journal: &[Value]) -> Option<(CheckResult, Option<Hidden>)> {
    from_journal(journal, DIFF, "").checks.into_iter().find(|c| c.class == CheckClass::Test).map(|c| (c.result, c.why))
}

#[test]
fn an_unknown_result_says_why() {
    use CheckResult::{Passed, Unknown};
    let (piped, background, unread) = (Some(Hidden::Piped), Some(Hidden::Background), Some(Hidden::Unread));
    for (command, want) in [
        ("npm test 2>&1 | tail -20", (Unknown, piped)),
        ("npm test | tee out.txt", (Unknown, piped)),
        ("(npm test) | tail", (Unknown, piped)),
        ("set -o pipefail; npm test 2>&1 | tail -20", (Passed, None)),
        ("npm test &", (Unknown, background)),
        ("wait; npm test &", (Unknown, background)),
        // It did come back, and the exit still doesn't single it out.
        ("npm test & PID=$!; wait $PID", (Unknown, None)),
        ("npm test $(cat files.txt)", (Unknown, unread)),
        // Not hidden: the exit doesn't single the check out.
        ("npm test || true", (Unknown, None)),
        ("npm test", (Passed, None)),
        // In a pipe only when the command before it passed.
        ("npm run build && npm test | tail", (Unknown, piped)),
        // `pipefail` keeps its exit, and a pipe's last part has its own: it is
        // `echo` that hides them.
        ("set -o pipefail; npm test | tail; echo done", (Unknown, None)),
        ("yes | npm test; echo done", (Unknown, None)),
        // The reason is the last one's, as the label is.
        ("npm test | tail -5; npm run test:e2e || true", (Unknown, None)),
        ("npm test & npm run test:e2e; echo done", (Unknown, None)),
        ("npm run test:e2e; npm test | tail -5", (Unknown, piped)),
        // Another exit would prove a failure: the pipe doesn't hide that.
        ("npm run test:e2e || npm test | ./report.sh", (Unknown, None)),
        // More commands than the outcomes tried.
        (&format!("{}npm test", "./step.sh; ".repeat(10)), (Unknown, unread)),
    ] {
        assert_eq!(why_of(&ran(command, 0)), Some(want), "{command}");
    }
    assert_eq!(why_of(&ran("npm run test:e2e || npm test | ./report.sh", 1)), Some((CheckResult::Failed, None)));
    assert_eq!(why_of(&api_ran("npm test | tail", 0)), Some((Unknown, piped)));
    // What came back says nothing.
    let call = || bash("t", json!({ "command": "npm test" }));
    assert_eq!(why_of(&[call()]), Some((Unknown, unread)), "no result");
    assert_eq!(why_of(&[call(), exit("t", 127)]), Some((Unknown, unread)), "not found");
    assert_eq!(why_of(&[call(), answer("t", false, "Command running in background with ID: b1")]), Some((Unknown, background)));
    let codex_run = codex(json!("/bin/bash -lc 'npm test'"), json!({ "status": "completed" }));
    assert_eq!(why_of(&codex_run), Some((Unknown, unread)));
    // pytest collected no test: no failure, and nothing hid it (#1921).
    let pytest = "python -m pytest -q tests/parser";
    let on_codex = codex(json!(format!("/bin/bash -lc '{pytest}'")), json!({ "exit_code": 5, "status": "failed" }));
    for journal in [&ran(pytest, 5)[..], &api_ran(pytest, 5)[..], &on_codex[..]] {
        assert_eq!(why_of(journal), Some((Unknown, None)), "{journal:?}");
    }
    assert_eq!(why_of(&api_ran(pytest, 1)), Some((CheckResult::Failed, None)));
    assert_eq!(why_of(&api_ran("npm test", 5)), Some((CheckResult::Failed, None)), "5 is pytest's");
    assert_eq!(why_of(&api_ran("npm test", 127)), Some((Unknown, unread)));
    // Started in the background is a result of its own, with no why.
    let started = [bash("t", json!({ "command": "npm test", "run_in_background": true })), exit("t", 0)];
    assert_eq!(why_of(&started), Some((CheckResult::Backgrounded, None)));
    let started = [bash("t", json!({ "command": "npm test | tail", "run_in_background": true })), exit("t", 0)];
    assert_eq!(why_of(&started), Some((CheckResult::Backgrounded, None)), "though it is piped too");
    // An exit 1 that Claude Code doesn't call an error: the command says why.
    for (command, want) in [("npm test 2>&1 | grep FAIL", piped), ("npm test && git diff --stat", None)] {
        let mut quiet = answer("t", false, "");
        quiet["exitHidden"] = json!(true);
        assert_eq!(why_of(&[bash("t", json!({ "command": command })), quiet]), Some((Unknown, want)), "{command}");
    }
    // An entry from before the facts were kept has only a cut first line.
    let old = json!({ "kind": "tool", "tool": "Bash", "callId": "t", "hint": "npm test" });
    assert_eq!(why_of(&[old, exit("t", 0)]), Some((Unknown, unread)));
    // Edits since, or no test in the run: unknown for another reason.
    assert_eq!(why_of(&[call(), exit("t", 0), bash("e", json!({ "command": "./gen.sh" })), exit("e", 0)]), Some((Unknown, None)));
    assert_eq!(why_of(&[call(), answer("t", false, "running 0 tests")]), Some((Unknown, None)));
}

#[test]
fn an_artifact_claims_only_what_it_says_passes() {
    for case in cases()["claims"].as_array().expect("claims") {
        let want: Vec<CheckClass> = serde_json::from_value(case[1].clone()).expect("classes");
        assert_eq!(claims(case[0].as_str().expect("a sentence")), want, "{}", case[0]);
    }
}

#[test]
fn each_hand_off_reads_as_its_case_says() {
    for case in cases()["handOffs"].as_array().expect("hand-offs") {
        let (mut journal, mut clock) = (Vec::new(), 1_000u64);
        for (i, step) in case["steps"].as_array().expect("steps").iter().enumerate() {
            let id = format!("c{i}");
            if let Some(path) = step["edit"].as_str() {
                journal.push(edit(path));
                continue;
            }
            if let Some(tool) = step["tool"].as_str() {
                journal.push(call(tool, &id, json!({ "description": "a sample call" })));
                if let Some(command) = step["calls"].as_str() {
                    let mut nested = bash("nested", json!({ "command": command }));
                    nested["parent"] = json!(id);
                    journal.push(nested);
                }
                journal.push(answer(&id, false, "done"));
                continue;
            }
            let mut call = bash(&id, json!({ "command": step["run"], "run_in_background": step["background"] == true }));
            let mut result = if step["refused"] == true {
                answer(&id, true, &format!("Permission to use Bash with command {} has been denied.", step["run"]))
            } else if step["timedOut"] == true {
                answer(&id, true, "Command timed out after 2m 0.0s")
            } else {
                exit(&id, step["exit"].as_i64().unwrap_or(0))
            };
            if let Some(ms) = step["ms"].as_u64() {
                (call["at"], result["at"]) = (json!(clock), json!(clock + ms));
                clock += ms;
            }
            journal.extend([call, result]);
        }
        let kind = if case["kind"] == "plan" { ArtifactKind::Plan } else { ArtifactKind::Diff };
        let got = from_journal(&journal, &kind, case["says"].as_str().expect("what it says"));
        assert_eq!(serde_json::to_value(&got).unwrap(), case["evidence"], "{}", case["name"]);
        assert_eq!(serde_json::from_value::<Evidence>(case["evidence"].clone()).unwrap(), got, "{}", case["name"]);
    }
}

#[test]
fn only_a_hand_off_of_work_makes_claims() {
    let said = "Acceptance: all tests pass and lint is clean.";
    for kind in [ArtifactKind::Plan, ArtifactKind::Review, ArtifactKind::Note] {
        assert!(from_journal(&[], &kind, said).unbacked.is_empty(), "{kind:?}");
    }
    for kind in [ArtifactKind::Diff, ArtifactKind::Tests] {
        let not_run = |class| Unbacked { class, state: ClaimState::NotRun };
        assert_eq!(from_journal(&[], &kind, said).unbacked, [not_run(CheckClass::Test), not_run(CheckClass::Lint)], "{kind:?}");
    }
}

#[test]
fn the_whole_command_is_read_not_the_line_the_journal_shows() {
    let long = format!("npm test -- {} || true", "src/some/long/path/to/a/file.test.ts ".repeat(8));
    let entry = bash("c1", json!({ "command": long }));
    assert!(entry["hint"].as_str().unwrap().chars().count() <= 120, "{entry}");
    assert!(!entry.to_string().contains("|| true"), "the journal keeps the facts, not the command: {entry}");
    assert_eq!(result_of(&[entry, exit("c1", 0)], CheckClass::Test), Some(CheckResult::Unknown));
    // A second line the hint doesn't show.
    assert_eq!(result_of(&ran("npm test\ntrue", 0), CheckClass::Test), Some(CheckResult::Unknown));
}

#[test]
fn a_command_past_the_cap_is_unknown() {
    let pad = "x".repeat(MAX_COMMAND);
    for command in [format!("npm test; echo {pad}"), format!("echo {pad}; npm test"), format!("npm test # {pad}")] {
        let facts = read(&command, false, &scope());
        assert_eq!(facts.checks.iter().map(|c| (c.class, c.pass, c.fail)).collect::<Vec<_>>(), [(CheckClass::Test, false, false)]);
        assert_eq!((facts.maybe.len(), facts.edits), (CLASSES.len(), Edits::Maybe));
    }
}

/// The time this thread has had the processor: what else the machine runs
/// isn't in it.
fn cpu_time() -> Duration {
    let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: `t` is the `timespec` the call fills.
    assert_eq!(unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t) }, 0);
    Duration::new(t.tv_sec as u64, t.tv_nsec as u32)
}

/// Reading takes a time that grows with the text, not with its square: four
/// times the text takes about four times as long, not sixteen.
#[test]
fn reading_is_bounded_for_any_command() {
    // An even number of them, so that quotes close in both lengths or in none.
    let long = |unit: &str, bytes: usize| unit.repeat(bytes / unit.len() / 2 * 2);
    let grows = |what: &str, bytes: usize, read: &dyn Fn(usize)| {
        let time = |bytes: usize| {
            let start = cpu_time();
            read(bytes);
            cpu_time() - start
        };
        let mut tries = Vec::new();
        // One try can still be a slow one.
        while tries.len() < 5 {
            let (quarter, whole) = (time(bytes / 4), time(bytes));
            if whole < quarter * 8 || whole < Duration::from_millis(20) {
                return;
            }
            tries.push((quarter, whole));
        }
        panic!("{what:?}, {bytes} bytes: {tries:?}");
    };
    let reads = |unit: &str, bytes: usize| grows(unit, bytes, &|bytes| drop(read(&long(unit, bytes), true, &scope())));
    for unit in [
        "npm test && ", "npm test | ", "npm test;", "(", "{ ", "bash -c '", "xargs ", "python -m ", "pnpm yarn ", "npx ", "time ", "a=b ", "$(", "\"", "# ",
        "find -exec ", "npm test || (", "\\\n", "type-check", "env A=1 ", "--filter x ", "make test ", "npx vitest --reporter=dot ", "curl -o a ",
        "npm test > a/b 2>/dev/null; ", "npm test & wait; ",
    ] {
        reads(unit, MAX_COMMAND - 100);
    }
    let nested = |bytes: usize| format!("{}npm test{}", "(".repeat(bytes / 3), ")".repeat(bytes / 3));
    grows("((npm test))", MAX_COMMAND - 100, &|bytes| drop(read(&nested(bytes), true, &scope())));
    grows("npm test '", MAX_COMMAND - 100, &|bytes| drop(read(&(long("npm test ", bytes) + "'"), true, &scope())));
    // Past the cap, a command is only searched for the checks it names.
    for unit in ["npm test && ", "(", "\"", "\\\n", "type-check"] {
        reads(unit, MAX_COMMAND * 5);
    }
    for text in ["tests pass ", "0 failed tests pass. ", "41/41 passed ", "`npm test` passes ", "1."] {
        grows(text, 80_000, &|bytes| drop(claims(&long(text, bytes))));
    }
    grows("0 passed ", 80_000, &|bytes| drop(ran_no_test(&long("0 passed ", bytes))));
}

/// Random commands from the pieces that matter: reading never panics, stays
/// within its bounds, and never lets a check behind `|| true` read as passed.
#[test]
fn random_commands_never_panic_or_pass_unproven() {
    const PIECES: &[&str] = &[
        "npm test", "npm run lint", "npx tsc", "cargo build", "echo", "cd app", "true", "false", "exit 1", "set -e", "set -o pipefail", "bash -c", "&&",
        "||", ";", "|", "&", "\n", "(", ")", "{", "}", "'", "\"", "\\", "#", "$", "$(", "`", ">", "<", "<<EOF", "2>&1", "é", "🦑", "=", "-", "--", "FOO=1",
        "xargs", "timeout 5", " ", "  ", "\t", "\r", "!", "*", "@", "npx", "pnpm", "-C", "--prefix", "/", "~", "\u{0}",
    ];
    // xorshift: the same cases on every run.
    let mut state = 0x1483_u64 | 1;
    let mut next = |n: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % n as u64) as usize
    };
    let start = Instant::now();
    for _ in 0..1_000 {
        let command: String = (0..next(24) + 1).map(|_| PIECES[next(PIECES.len())]).collect::<Vec<_>>().join(if next(2) == 0 { " " } else { "" });
        let claude = next(2) == 0;
        read(&command, claude, &scope());
        // A script that is whole on its own: what follows really follows it.
        let hidden = format!("{command}\n(npm test) || true");
        for run in read(&hidden, claude, &scope()).checks.iter().filter(|c| c.class == CheckClass::Test) {
            assert!(!run.pass, "{hidden:?}");
        }
        claims(&command);
    }
    assert!(start.elapsed() < Duration::from_secs(20), "{:?}", start.elapsed());
}

#[test]
fn results_pair_with_their_calls_by_id() {
    // Two calls at once, answered in the other order.
    let (test, lint) = (bash("t", json!({ "command": "npm test" })), bash("l", json!({ "command": "npm run lint" })));
    let journal = [test.clone(), lint.clone(), exit("l", 1), exit("t", 0)];
    assert_eq!(shows(&journal), BTreeMap::from([("lint".into(), "failed".into()), ("test".into(), "passed".into())]));

    // Without ids, one waiting call is the only one it can be; two aren't.
    let bare = |mut e: Value| {
        e.as_object_mut().unwrap().remove("callId");
        e
    };
    assert_eq!(result_of(&[bare(test.clone()), bare(exit("t", 0))], CheckClass::Test), Some(CheckResult::Passed));
    let journal = [bare(test.clone()), bare(lint.clone()), bare(exit("t", 0)), bare(exit("l", 0))];
    assert_eq!(shows(&journal), BTreeMap::from([("lint".into(), "unknown".into()), ("test".into(), "unknown".into())]));
    // A sub-agent's calls wait apart.
    let mut nested = bare(lint);
    nested["parent"] = json!("agent");
    let journal = [bare(test.clone()), nested, bare(exit("t", 0))];
    assert_eq!(shows(&journal), BTreeMap::from([("lint".into(), "unknown".into()), ("test".into(), "passed".into())]));

    // A result of a call the journal doesn't have, and a call with no result.
    assert_eq!(result_of(&[test, exit("other", 0)], CheckClass::Test), Some(CheckResult::Unknown));
}

#[test]
fn an_edit_counts_from_when_the_check_started() {
    let call = || bash("t", json!({ "command": "npm test" }));
    // While it ran.
    let during = [call(), edit("src/a.ts"), exit("t", 0)];
    assert!(from_journal(&during, DIFF, "").checks[0].before_edit);
    assert_eq!(claim_state(&during, "Tests pass."), [ClaimState::Stale]);
    // Before it, and one that failed, change nothing.
    let refused = [edit("src/a.ts"), call(), exit("t", 0), edit("src/b.ts"), json!({ "kind": "tool_result", "callId": "edit-src/b.ts", "ok": false })];
    assert_eq!(claim_state(&refused, "Tests pass."), []);
    // A scratch file is no source.
    assert_eq!(claim_state(&[call(), exit("t", 0), edit("/tmp/notes.md")], "Tests pass."), []);
    // Nor is one whose path only looks like it leaves the worktree.
    assert_eq!(claim_state(&[call(), exit("t", 0), edit("/work/app/src/a.ts")], "Tests pass."), [ClaimState::Stale]);
}

#[test]
fn an_edit_from_the_shell_is_an_edit() {
    let after = |command: &str| {
        let journal = [bash("t", json!({ "command": "npm test" })), exit("t", 0), bash("e", json!({ "command": command })), exit("e", 0)];
        claim_state(&journal, "Tests pass.")
    };
    for command in [
        "sed -i 's/a/b/' src/a.ts", "sed -i.bak -e s/a/b/ src/a.ts", "perl -pi -e s/a/b/ src/a.ts", "echo x > src/a.ts", "echo x >> src/a.ts",
        "echo x | tee src/a.ts", "git checkout -- src/a.ts", "git checkout main", "git restore src/a.ts", "git apply fix.patch", "git stash pop",
        "git reset --hard", "npx eslint --fix src", "npx prettier --write .", "npm run lint:fix", "npm run format", "cargo fmt", "npm install left-pad",
        "(cd app && sed -i s/a/b/ a.ts)", "bash -c 'echo x > a.ts'",
        // Downloads, edits in place and checkouts the reader once took for nothing (#1921).
        "curl -o src/data.json https://example.com/d.json", "curl -sSLO https://example.com/a.ts", "curl --output=src/a.ts https://example.com/a",
        "wget https://example.com/a.ts", "wget -qO src/a.ts https://example.com/a", "gh pr checkout 12", "gh run download 12", "yq -iP '.a = 1' config.yml",
        "sed --in-place s/a/b/ src/a.ts", "git sparse-checkout set src", "git lfs pull",
    ] {
        assert_eq!(after(command), [ClaimState::Stale], "{command}");
    }
    // What may have changed the code leaves the run unknown, an npm
    // subcommand the reader doesn't know too.
    for command in [
        "node scripts/codemod.js", "python3 fix.py", "mv src/a.ts src/b.ts", "rm src/a.ts", "cat > src/a.ts <<EOF\nx\nEOF", "./gen.sh", "npm tst", "npm cit",
        "npm pack",
    ] {
        assert_eq!(after(command), [ClaimState::Unknown], "{command}");
    }
    for command in [
        "git status", "git diff > /tmp/d.patch", "npm test 2>/dev/null", "ls src", "cat src/a.ts", "git checkout -b fix", "git add -A && git commit -m x", "rm -rf dist",
        "git restore --staged .", "sed -n 1,20p src/a.ts", "npm run build", "npm run lint > lint.txt", "mkdir -p out", "npm run dev > dev.log 2>&1 &",
        "curl -s https://example.com", "curl -sSL https://example.com/i.json | jq .", "curl -o /tmp/d.json https://example.com", "curl -o - https://example.com",
        "curl -O --output-dir /tmp https://example.com/a.ts", "gh release download v1 -D /tmp", "gh repo clone o/r", "yq -o json config.yml",
        "wget -qO- https://example.com", "wget -O /dev/null https://example.com", "wget --version", "gh pr view 12", "gh pr checks", "npm whoami",
        "git sparse-checkout list", "git lfs ls-files",
    ] {
        assert_eq!(after(command), [], "{command}");
    }
    // In one command: the edit's place in it counts, a check's own output doesn't.
    for (command, want) in [
        ("npx prettier --write . && npm test", vec![]),
        ("npm test && npx prettier --write .", vec![ClaimState::Stale]),
        ("npm test && node scripts/codemod.js", vec![ClaimState::Unknown]),
        ("npm test > out.txt", vec![]),
        ("set -o pipefail; npm test | tee out.txt", vec![]),
        ("(sleep 1; sed -i s/a/b/ a.ts) & npm test", vec![ClaimState::Stale]),
    ] {
        assert_eq!(claim_state(&ran(command, 0), "Tests pass."), want, "{command}");
    }
}

/// The worktree may be reached through a link, and may itself be a temporary
/// folder: an edit in it is one all the same.
#[test]
fn an_edit_is_outside_only_when_the_worktree_doesnt_hold_it() {
    let dir = tempfile::tempdir().unwrap();
    let (tree, link) = (dir.path().join("tree"), dir.path().join("link"));
    std::fs::create_dir_all(tree.join("src")).unwrap();
    std::os::unix::fs::symlink(&tree, &link).unwrap();
    for (worktree, reached) in [(&tree, &tree), (&link, &tree), (&tree, &link)] {
        let scope = Scope::new(worktree, Vec::new());
        assert!(!scope.outside(&reached.join("src/new/a.ts").to_string_lossy()), "{worktree:?} {reached:?}");
        assert!(scope.outside(&dir.path().join("notes.md").to_string_lossy()), "{worktree:?}");
        // The same for what a shell command removes, moves or copies.
        for (command, edits) in [("rm {in}", Edits::Maybe), ("mv {out} {in}", Edits::Maybe), ("cp {in} {in}", Edits::Maybe), ("rm {out}", Edits::No)] {
            let path = |at: std::path::PathBuf| at.to_string_lossy().into_owned();
            let command = command.replace("{in}", &path(reached.join("src/a.ts"))).replace("{out}", &path(dir.path().join("notes.md")));
            assert_eq!(read(&command, true, &scope).edits, edits, "{worktree:?}: {command}");
        }
    }
}

#[test]
fn a_call_claude_code_refused_never_ran() {
    // The fixture: `pytest tests/eval -q`, refused.
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-code/2.1.335/stream-json/worktree-path-refused.jsonl");
    let entries: Vec<Value> = read_fixture(&path)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .flat_map(|l| entries_from_stream_event(&serde_json::from_str(l).expect("an event")))
        .collect();
    assert_eq!(result_of(&entries, CheckClass::Test), Some(CheckResult::Refused));
    assert_eq!(claim_state(&entries, "Tests pass."), [ClaimState::NotRun]);
    // What it would have edited, it didn't.
    let journal = [bash("t", json!({ "command": "npm test" })), exit("t", 0), bash("e", json!({ "command": "git checkout main" })), answer("e", true, "Permission to use Bash with command git checkout main has been denied.")];
    assert_eq!(claim_state(&journal, "Tests pass."), []);
}

#[test]
fn a_result_is_read_from_what_the_call_printed() {
    for case in cases()["outputs"].as_array().expect("outputs") {
        let want: CheckResult = serde_json::from_value(case[2].clone()).expect("a result");
        let journal = [bash("t", json!({ "command": "npm test" })), answer("t", case[1] == true, case[0].as_str().expect("an output"))];
        assert_eq!(result_of(&journal, CheckClass::Test), Some(want), "{}", case[0]);
    }
    // What says that no test ran says nothing of a build.
    let build = [bash("b", json!({ "command": "npm run build" })), answer("b", false, "3 skipped")];
    assert_eq!(result_of(&build, CheckClass::Build), Some(CheckResult::Passed));
    // pytest's exit 5 is no failure: it collected no test (#1921).
    let exits = |command: &str, said: &str| result_of(&[bash("t", json!({ "command": command })), answer("t", true, said)], CheckClass::Test);
    assert_eq!(exits("python -m pytest -q", "Exit code 5\nno tests ran in 0.01s"), Some(CheckResult::Unknown));
    assert_eq!(exits("uv run pytest tests/a_test.py", "Exit code 5"), Some(CheckResult::Unknown));
    assert_eq!(exits("pytest", "Exit code 1\n1 failed"), Some(CheckResult::Failed));
    assert_eq!(exits("npm test", "Exit code 5"), Some(CheckResult::Failed));
}

/// Claude Code says when it calls an exit of 1 no error, for commands the
/// reader doesn't know it of.
#[test]
fn an_exit_claude_code_calls_no_error_proves_nothing() {
    let mut event = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t", "content": "done" }] } });
    let result = |event: &Value| result_of(&[bash("t", json!({ "command": "npm test" })), entries_in(event, &scope()).remove(0)], CheckClass::Test);
    event["tool_use_result"] = json!({ "stdout": "done", "returnCodeInterpretation": null });
    assert_eq!(result(&event), Some(CheckResult::Passed));
    event["tool_use_result"]["returnCodeInterpretation"] = json!("Files differ");
    assert_eq!(result(&event), Some(CheckResult::Unknown));
}

#[test]
fn a_codex_command_is_read_through_its_shell_wrapper() {
    let mut accum = CodexAccum { scope: scope(), ..CodexAccum::default() };
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex/0.169.0/stream-json/resume.jsonl");
    let entries: Vec<Value> = read_fixture(&path)
        .lines()
        .filter(|l| !l.trim().is_empty())
        .flat_map(|l| codex_fold_event(&mut accum, &serde_json::from_str(l).expect("an event")))
        .collect();
    // It ran its tests, then changed a file.
    let ev = from_journal(&entries, DIFF, "Tests pass.");
    assert_eq!((ev.checks[0].class, ev.checks[0].result, ev.checks[0].before_edit), (CheckClass::Test, CheckResult::Passed, true));
    assert_eq!(ev.checks[0].command, "cargo test --lib parser");
    assert_eq!(ev.unbacked, [Unbacked { class: CheckClass::Test, state: ClaimState::Stale }]);
    let call = entries.iter().find(|e| e["tool"] == "run_command").expect("the command");
    assert_eq!((call["callId"].as_str(), call["hint"].as_str()), (Some("item_1"), Some("/bin/bash -lc 'cargo test --lib parser'")));
}

/// One Codex command, given how it completed.
fn codex(command: Value, completed: Value) -> Vec<Value> {
    let mut accum = CodexAccum { scope: scope(), ..CodexAccum::default() };
    let mut item = json!({ "id": "item_0", "type": "command_execution", "command": command, "exit_code": null, "status": "in_progress" });
    let mut out = codex_fold_event(&mut accum, &json!({ "type": "item.started", "item": item }));
    for (key, value) in completed.as_object().expect("fields") {
        item[key] = value.clone();
    }
    out.extend(codex_fold_event(&mut accum, &json!({ "type": "item.completed", "item": item })));
    out
}

#[test]
fn a_codex_command_without_an_exit_code_never_passes() {
    let test = || json!("/bin/bash -lc 'npm test'");
    for (completed, want) in [
        (json!({ "exit_code": 0, "status": "completed" }), CheckResult::Passed),
        (json!({ "exit_code": 1, "status": "failed" }), CheckResult::Failed),
        (json!({ "exit_code": 1, "status": "completed" }), CheckResult::Failed),
        (json!({ "exit_code": 124, "status": "failed" }), CheckResult::TimedOut),
        (json!({ "exit_code": 137, "status": "failed" }), CheckResult::Unknown),
        (json!({ "exit_code": -1, "status": "failed" }), CheckResult::Unknown),
        (json!({ "status": "completed" }), CheckResult::Unknown),
        (json!({ "status": "failed" }), CheckResult::Unknown),
        (json!({ "exit_code": 0, "status": "failed" }), CheckResult::Unknown),
        (json!({ "status": "declined" }), CheckResult::Refused),
        (json!({ "exit_code": 0, "status": "declined" }), CheckResult::Refused),
    ] {
        assert_eq!(result_of(&codex(test(), completed.clone()), CheckClass::Test), Some(want), "{completed}");
    }
    // Given as its words, an argument stays one word.
    let words = |script: &str| codex(json!(["bash", "-lc", script]), json!({ "exit_code": 0, "status": "completed" }));
    assert_eq!(result_of(&words("npm test"), CheckClass::Test), Some(CheckResult::Passed));
    assert_eq!(result_of(&words("npm test || true"), CheckClass::Test), Some(CheckResult::Unknown));
    assert_eq!(result_of(&words("echo 'it'\\''s npm test'"), CheckClass::Test), None);

    // The legacy schema pairs by `call_id`.
    let mut accum = CodexAccum::default();
    let mut legacy = codex_fold_event(&mut accum, &json!({ "msg": { "type": "exec_command_begin", "call_id": "k", "command": ["npm", "test"] } }));
    legacy.extend(codex_fold_event(&mut accum, &json!({ "msg": { "type": "exec_command_end", "call_id": "k", "exit_code": 0 } })));
    assert_eq!(result_of(&legacy, CheckClass::Test), Some(CheckResult::Passed));
    legacy[1].as_object_mut().unwrap().remove("exitOk");
    assert_eq!(result_of(&legacy, CheckClass::Test), Some(CheckResult::Unknown));
}

#[test]
fn an_api_result_says_whether_the_command_ran() {
    let call = {
        let mut e = json!({ "kind": "tool", "tool": "run_command" });
        note_command(&mut e, "npm test", &scope());
        e
    };
    for (output, exit, refused, want) in [
        ("ok", Some(0), false, CheckResult::Passed),
        ("FAIL src/a.test.ts", Some(1), false, CheckResult::Failed),
        ("Denied by the director", None, true, CheckResult::Refused),
        ("Not run: keep_running is only available to Talk's main agent.", None, false, CheckResult::Refused),
        ("Sandbox unavailable — refusing to run the command unconfined: x", None, false, CheckResult::Refused),
        ("The sandbox couldn't start, so nothing ran: macOS says \u{201c}Error reading string\u{201d}", None, false, CheckResult::Refused),
        ("Failed to execute command: No such file or directory", None, false, CheckResult::Refused),
        ("Command timed out after 120s and was killed.", None, false, CheckResult::TimedOut),
        ("Command stopped by the director.", None, false, CheckResult::Unknown),
        // As `run_command` gives them: each line of the errors is marked.
        ("[stderr] /bin/bash: line 0: cd: web: No such file or directory", Some(1), false, CheckResult::Unknown),
        ("[stderr] /bin/bash: reports/out.txt: No such file or directory", Some(1), false, CheckResult::Unknown),
        ("3 passed\n[stderr] tee: reports/out.log: No such file or directory", Some(1), false, CheckResult::Unknown),
        ("[stderr] /bin/bash: line 1: 4321 Segmentation fault      npm test", Some(139), false, CheckResult::Failed),
        ("[stderr] open reports/in.txt: No such file or directory", Some(1), false, CheckResult::Failed),
        ("running 0 tests", Some(0), false, CheckResult::Unknown),
        ("[stderr] Ran 0 tests in 0.000s\n[stderr] \n[stderr] OK", Some(0), false, CheckResult::Unknown),
        ("Operation not permitted", None, false, CheckResult::Unknown),
        // The code says what no text does (#1921).
        ("running", Some(124), false, CheckResult::TimedOut),
        ("running", Some(137), false, CheckResult::Unknown),
        // Its own text is output, once it ended by itself.
        ("Not run: 0 suites", Some(0), false, CheckResult::Passed),
        ("Not run: 0 suites", Some(1), false, CheckResult::Failed),
        ("The sandbox couldn't start, so nothing ran: my own words", Some(1), false, CheckResult::Failed),
    ] {
        let journal = [call.clone(), api_result(true, output, exit, refused)];
        assert_eq!(result_of(&journal, CheckClass::Test), Some(want), "{output}");
    }
    // An entry from before the code was kept.
    let old = json!({ "kind": "tool_result", "ok": true, "detail": "running", "exitOk": false });
    assert_eq!(result_of(&[call, old], CheckClass::Test), Some(CheckResult::Failed));
}

/// A command that the sandbox never started is no test that ran: it neither
/// passed nor failed, backs no claim, and takes nothing from an earlier run.
#[test]
fn a_command_the_sandbox_never_started_is_no_run() {
    let call = |id: &str, command: &str| {
        let mut e = json!({ "kind": "tool", "tool": "run_command", "callId": id });
        note_command(&mut e, command, &scope());
        e
    };
    let result = |id: &str, output: &str, exit: Option<i32>| {
        let mut e = api_result(true, output, exit, false);
        e["callId"] = json!(id);
        e
    };
    let why = crate::orchestrator::sandbox::not_started("macOS says \u{201c}Error reading string\u{201d}");
    let never = [call("a", "npm test"), result("a", &why, None)];
    assert!(never[1].get("exitOk").is_none() && never[1].get("exitCode").is_none(), "{}", never[1]);
    let evidence = from_journal(&never, &ArtifactKind::Diff, "All tests pass.");
    assert_eq!(evidence.checks.iter().map(|c| c.result).collect::<Vec<_>>(), [CheckResult::Refused]);
    assert!(!evidence.holds_a_pass());
    assert_eq!(claim_state(&never, "All tests pass."), [ClaimState::NotRun]);
    // What ran before it still counts, and what it would have changed it didn't.
    let passed = [call("a", "npm test"), result("a", "3 passed", Some(0))];
    for after in ["npm test", "git checkout main", "npm run format"] {
        let journal = [&passed[..], &[call("b", after), result("b", &why, None)]].concat();
        assert_eq!(result_of(&journal, CheckClass::Test), Some(CheckResult::Passed), "{after}");
        assert_eq!(claim_state(&journal, "All tests pass."), [], "{after}");
    }
    let failed = [call("a", "npm test"), result("a", "3 failed", Some(1)), call("b", "npm test"), result("b", &why, None)];
    assert_eq!(claim_state(&failed, "All tests pass."), [ClaimState::LastFailed]);
}

/// macOS's own bash (3.2) names no line when it can't open a file.
#[cfg(target_os = "macos")]
#[test]
fn a_file_the_macs_bash_cant_open_is_no_failed_run() {
    let ws = tempfile::tempdir().unwrap();
    let command = "pytest > nope/out.txt";
    let (output, ok) = crate::chat_engine::execute_tool(ws.path(), "run_command", &json!({ "command": command }), None);
    assert!(!ok && output.contains("nope/out.txt: No such file or directory"), "{output}");
    let mut call = json!({ "kind": "tool", "tool": "run_command" });
    note_command(&mut call, command, &scope());
    assert_eq!(result_of(&[call, api_result(false, &output, Some(1), false)], CheckClass::Test), Some(CheckResult::Unknown), "{output}");
}

/// With the errors sent away, nothing says that a file didn't open. The
/// shell, or `tee`, exits 1 for that, so only a 1 is in doubt.
#[test]
fn only_an_exit_of_1_can_be_a_file_that_didnt_open() {
    for command in [
        "npm test 2>/dev/null > reports/out.txt", "{ npm test > reports/out.txt; } 2>/dev/null",
        "set -o pipefail; npm test | tee reports/out.log 2>/dev/null",
    ] {
        for (code, want) in [
            (0, CheckResult::Passed), (1, CheckResult::Unknown), (2, CheckResult::Failed), (101, CheckResult::Failed), (134, CheckResult::Failed),
            (124, CheckResult::TimedOut), (137, CheckResult::Unknown),
        ] {
            assert_eq!(result_of(&ran(command, code), CheckClass::Test), Some(want), "{command} exit {code}");
            assert_eq!(result_of(&api_ran(command, code), CheckClass::Test), Some(want), "{command} exit {code}, on an API stage");
        }
    }
}

#[test]
fn an_entry_from_before_the_facts_were_kept_is_never_a_pass() {
    let old = |command: &str| [json!({ "kind": "tool", "tool": "Bash", "hint": command }), json!({ "kind": "tool_result", "ok": true, "detail": "ok" })];
    assert_eq!(result_of(&old("npm test"), CheckClass::Test), Some(CheckResult::Unknown));
    assert_eq!(claim_state(&old("npm test"), "Tests pass."), [ClaimState::Unknown]);
    // Its first line shows no check; the rest of it may have run one.
    assert_eq!(claim_state(&old("cd app"), "Tests pass."), [ClaimState::Unknown]);
    // Facts written by hand, or by a later version, without the proof.
    let mut bare = old("npm test");
    bare[0]["shell"] = json!({ "checks": [{ "class": "test" }] });
    assert_eq!(result_of(&bare, CheckClass::Test), Some(CheckResult::Unknown));
    assert_eq!(serde_json::from_value::<Facts>(json!({})).unwrap(), Facts::default());
}

#[test]
fn a_resumed_session_keeps_its_checks_and_a_fresh_start_doesnt() {
    let rows = |entries: &[Value]| -> Vec<String> { entries.iter().map(Value::to_string).collect() };
    let [call, passed] = ran("npm test", 0);
    let after = |marker: Value, rest: &[Value]| {
        let mut all = vec![call.clone(), passed.clone(), marker];
        all.extend_from_slice(rest);
        claim_state(&current_attempt(&rows(&all)), "Tests pass.")
    };
    let resumed = json!({ "kind": "reset", "resumed": true });
    assert_eq!(after(resumed.clone(), &[]), []);
    assert_eq!(after(resumed.clone(), &[edit("src/a.ts")]), [ClaimState::Stale]);
    // Another stage worked in between.
    assert_eq!(after(json!({ "kind": "reset", "resumed": true, "touched": true }), &[]), [ClaimState::Unknown]);
    // A file changed while it waited: the director edited it by hand (#1921).
    assert_eq!(after(json!({ "kind": "reset", "resumed": true, "edited": true }), &[]), [ClaimState::Stale]);
    let [lint, linted] = [bash("l", json!({ "command": "npm run lint" })), exit("l", 0)];
    assert_eq!(after(json!({ "kind": "reset", "resumed": true, "edited": true }), &[lint, linted]), [ClaimState::Stale], "a later lint is no test run");
    assert_eq!(after(json!({ "kind": "reset" }), &[]), [ClaimState::NotRun]);
    // The director discarded the stage's changes before the resume.
    let discarded = json!({ "kind": "notice", "text": "changes discarded", "reverted": true });
    let journal = [call.clone(), passed.clone(), discarded, resumed.clone()];
    assert_eq!(claim_state(&current_attempt(&rows(&journal)), "Tests pass."), [ClaimState::Stale]);
    // The resume didn't take.
    assert_eq!(after(resumed.clone(), &[json!({ "kind": "notice", "text": "Running fresh.", "fresh": true })]), [ClaimState::NotRun]);
    // The call it was stopped in never answered; the resumed process's ids
    // may be the same ones again.
    let stopped = current_attempt(&rows(&[call.clone(), resumed, bash("c1", json!({ "command": "npm run lint" })), passed.clone()]));
    assert_eq!(shows(&stopped), BTreeMap::from([("lint".into(), "passed".into()), ("test".into(), "unknown".into())]));
    assert!(current_attempt(&["not json".to_string()]).is_empty());
}

/// A start that continues a session compares the worktree with how the
/// attempt right before it left it, never an older one (#1921).
#[tokio::test]
async fn a_start_uses_up_the_snapshot_the_last_attempt_kept() {
    struct Null;
    impl crate::orchestrator::events::EventSink for Null {
        fn emit(&self, _: &str, _: Value) {}
    }
    let (dir, data) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").args(args).current_dir(dir.path()).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    let write = |text: &str| std::fs::write(dir.path().join("a.txt"), text).unwrap();
    let db = crate::db::Db::open(&data.path().join("o.db")).unwrap();
    let rows = format!(
        "INSERT INTO projects (id,name,path,created_at,last_opened) VALUES ('p1','P','/tmp/p','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
         INSERT INTO workspaces (id,project_id,name,branch,worktree_path,created_at,last_active)
         VALUES ('w1','p1','W','main','{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');",
        dir.path().display()
    );
    db.conn_ref().execute_batch(&rows).unwrap();
    let pipeline = db.insert_pipeline("Snapshot", "d", false).unwrap();
    db.insert_pipeline_stage(&pipeline, 0, "implement", "m", "cli", false, None, 0, None, 25).unwrap();
    let id = db.create_run("w1", &pipeline, "t", None, None, &[]).unwrap();
    let (run, stage) = (db.get_run(&id).unwrap().expect("the run"), db.list_run_stages(&id).unwrap()[0].id.clone());
    let orch = crate::orchestrator::Orchestrator::new(std::sync::Arc::new(parking_lot::Mutex::new(db)), std::sync::Arc::new(Null));
    let since = |continues: bool| orch.worktree_since_park(&run, &stage, continues);

    assert_eq!(since(true).await, None, "a folder git can't snapshot reads as before");
    git(&["init", "-q"]);
    git(&["config", "user.name", "t"]);
    git(&["config", "user.email", "t@example.com"]);
    write("one");
    git(&["add", "-A"]);
    git(&["commit", "-qm", "init"]);
    write("two");
    orch.keep_parked_snapshot(&run, &stage).await;
    git(&["commit", "-qam", "the same files"]);
    assert_eq!(since(true).await, None, "nothing changed");
    assert_eq!(since(true).await, Some("unknown"), "it is used once");
    orch.keep_parked_snapshot(&run, &stage).await;
    write("three");
    assert_eq!(since(true).await, Some("changed"));
    // A fresh start whose attempt kept none (the app quit).
    orch.keep_parked_snapshot(&run, &stage).await;
    assert_eq!(since(false).await, None);
    write("four");
    assert_eq!(since(true).await, Some("unknown"));

    // Neither holds up what else runs on this one thread while Git works.
    let order = parking_lot::Mutex::new(Vec::new());
    let other = || async { order.lock().push("other") };
    tokio::join!(async { orch.keep_parked_snapshot(&run, &stage).await; order.lock().push("kept") }, other());
    tokio::join!(async { since(true).await; order.lock().push("compared") }, other());
    assert_eq!(*order.lock(), ["other", "kept", "other", "compared"]);
}

#[test]
fn no_credential_reaches_the_journal_or_the_evidence() {
    // Built here, so no scanner reads a key in this file.
    let (mine, token) = (format!("own-{}", "k3y".repeat(8)), format!("ghp_{}", "a1B2".repeat(9)));
    // One with no shape of its own: only the words around it say what it is.
    let plain = ["Qz7k", "mV2d", "xL9s", "pT4h", "wR6n"].concat();
    let scope = Scope::new(Path::new("/work/app"), vec![KnownSecret::new("your sample key", mine.clone())]);
    for command in [
        format!("API_TOKEN={mine} npm test -- --token {mine}"),
        format!("npm test -- --header 'Authorization: Bearer {token}'"),
        format!("npm test -- {} {token}", "x".repeat(70)),
        format!("npm test -- {} {mine}", "word ".repeat(900)),
        format!("npm test $(echo {token})"),
        format!("npm test -- api_key: \"{plain}\""),
        format!("PASSWORD='a b {plain}' npm test"),
        format!("npm test $(date) PASSWORD='a b {plain}'"),
        format!("npm test -- PRIVATE='a b {plain}'"),
        format!("npm test <<EOF\n{plain}\nEOF"),
    ] {
        let event = json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": "c1", "name": "Bash", "input": { "command": command } }] } });
        let call = entries_in(&event, &scope).remove(0);
        let refusal = json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "c1", "is_error": true,
            "content": format!("Permission to use Bash with command {command} has been denied.") }] } });
        let refused = entries_in(&refusal, &scope).remove(0);
        let evidence = serde_json::to_string(&from_journal(&[call.clone(), refused.clone()], DIFF, "")).unwrap();
        for said in [call.to_string(), refused.to_string(), evidence.clone()] {
            for secret in [&mine, &token, &plain] {
                assert!(!said.contains(&secret[..12]), "{said}");
            }
        }
        assert!(evidence.contains("npm test"), "{evidence}");
        assert!(call["shell"]["checks"][0]["label"].as_str().unwrap().chars().count() <= 80);
    }
    let shown = bash("c1", json!({ "command": format!("npm test -- --header 'Authorization: Bearer {token}'") }));
    assert!(shown["hint"].as_str().unwrap().contains(REDACTED), "{shown}");
    // An install is no check: nothing of it is kept but its hint.
    assert_eq!(bash("c1", json!({ "command": "npm ci" }))["shell"], json!({}));
}
