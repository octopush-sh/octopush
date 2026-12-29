//! The evidence behind a stage's hand-off (#1483): which checks the stage
//! ran, read from its own journal, and which of its artifact's claims
//! ("tests pass", "build succeeds") that journal doesn't back.
//!
//! The rule: a false tick is the worst answer, a false accusation the second
//! worst. Whatever can't be told reads as unknown, neither passed nor
//! "claimed, not run".
//!
//! Two halves. As a shell call is journaled, [`shell::read`] reads the whole
//! command and the entry keeps only what its exit status can prove
//! ([`Facts`]) and a short redacted label, never the command. When the
//! attempt ends, [`from_journal`] pairs calls with results and compares them
//! with the artifact. Nothing here blocks a stage or runs anything.

mod shell;

pub use shell::{Edits, Facts, Hidden, Scope};

use crate::orchestrator::types::ArtifactKind;
use serde::{Deserialize, Serialize};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// A kind of check. `src/lib/ipc.ts` mirrors these names and the ones below;
/// `tests/fixtures/evidence/cases.json` holds both sides to the same cases.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckClass {
    Test,
    Build,
    Lint,
    /// Type checks: their own class, so one never reads as lint.
    Types,
}

const CLASSES: [CheckClass; 4] = [CheckClass::Test, CheckClass::Build, CheckClass::Lint, CheckClass::Types];

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckResult {
    Passed,
    Failed,
    TimedOut,
    /// Started in the background: its result never came back to the stage.
    Backgrounded,
    /// Refused before it ran (a denial, the sandbox's boundary).
    Refused,
    /// It ran, and the journal can't tell how it went for the final code.
    Unknown,
}

/// The last command of one class in the attempt.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub class: CheckClass,
    /// The command's short redacted label.
    pub command: String,
    pub result: CheckResult,
    /// How long it ran, when the journal has both times and they are this
    /// check's alone.
    pub ms: Option<u64>,
    /// The stage edited a file after the run started.
    pub before_edit: bool,
    /// Why an unknown result is unknown, when it is one of [`Hidden`]'s
    /// (#1920): none when it is something else (a chain whose exit doesn't
    /// single the check out, an edit since, no test in the run).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<Hidden>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ClaimState {
    /// The stage ran no command of the class.
    NotRun,
    /// Its last run passed, and the stage edited a file since.
    Stale,
    /// Its last run didn't pass.
    LastFailed,
    /// Whether it ran, or how it went, can't be told.
    Unknown,
}

/// A claim of the artifact the journal doesn't back.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Unbacked {
    pub class: CheckClass,
    pub state: ClaimState,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub checks: Vec<Check>,
    pub unbacked: Vec<Unbacked>,
}

impl Evidence {
    pub fn is_empty(&self) -> bool {
        self.checks.is_empty() && self.unbacked.is_empty()
    }

    /// Whether a check passed with no edit after it: the one thing a later
    /// edit would change here.
    pub fn holds_a_pass(&self) -> bool {
        self.checks.iter().any(|c| c.result == CheckResult::Passed && !c.before_edit)
    }
}

// ─── Journaling a call ───────────────────────────────────────────────────

/// How a stage's calls are read: against its worktree, with the credentials
/// Octopush holds kept out of every label.
pub fn stage_scope(worktree: &std::path::Path) -> Scope {
    let settings = crate::settings::load_settings().unwrap_or_default();
    Scope::new(worktree, crate::secret_scan::known_secrets_from(&settings))
}

fn is_shell(tool: &str) -> bool {
    matches!(tool, "Bash" | "run_command")
}

fn is_edit(tool: &str) -> bool {
    matches!(tool, "Edit" | "Write" | "MultiEdit" | "NotebookEdit" | "edit_file" | "write_file" | "apply_patch")
}

/// Adds to a shell call's `tool` entry its hint, redacted, and what the whole
/// command can prove (`shell`).
pub fn note_command(entry: &mut Value, command: &str, scope: &Scope) {
    let claude = entry["tool"] == "Bash";
    entry["hint"] = json!(scope.hint(command));
    entry["shell"] = json!(shell::read(command, claude, scope));
}

/// Adds to a call's `tool` entry what its input says: [`note_command`] for a
/// command, and whether it runs in the background; [`note_files`] for a file
/// edit.
pub fn note_call(entry: &mut Value, input: Option<&Value>, scope: &Scope) {
    let get = |key: &str| input.and_then(|i| i.get(key));
    let tool = entry["tool"].as_str().unwrap_or("");
    if is_shell(tool) {
        note_command(entry, get("command").and_then(Value::as_str).unwrap_or(""), scope);
        if get("run_in_background").and_then(Value::as_bool) == Some(true) {
            entry["background"] = json!(true);
        }
    } else if is_edit(tool) {
        let path = ["file_path", "notebook_path", "path"].iter().find_map(|k| get(k)).and_then(Value::as_str);
        note_files(entry, path.as_slice(), scope);
    }
}

/// The most files an edit's entry keeps: one patch can change thousands.
pub const FILES_KEPT: usize = 200;

/// Adds to a file edit's entry the `files` of the worktree it changes, by
/// their paths from its root (the hint is cut), and `filesCut` when there
/// are more than [`FILES_KEPT`]; or that it is `outside` it.
pub fn note_files(entry: &mut Value, paths: &[&str], scope: &Scope) {
    if !paths.is_empty() && paths.iter().all(|p| scope.outside(p)) {
        entry["outside"] = json!(true);
    } else if let Some(mut files) = scope.files(paths).filter(|_| !paths.is_empty()) {
        if files.len() > FILES_KEPT {
            files.truncate(FILES_KEPT);
            entry["filesCut"] = json!(true);
        }
        entry["files"] = json!(files);
    }
}

/// A command given as a string, or as its words (Codex renders both), of
/// which any that isn't plain is quoted, so that none reads as syntax.
pub fn command_text(command: Option<&Value>) -> String {
    let quoted = |w: &str| {
        let plain = !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric() || "@%+=:,./_-".contains(c));
        if plain { w.to_string() } else { format!("'{}'", w.replace('\'', "'\\''")) }
    };
    match command {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(words)) => words.iter().filter_map(Value::as_str).map(quoted).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

/// Adds to a call's `tool_result` entry what only its whole output says, as
/// the entry keeps the first line: the shell itself stopped (a `cd` failed,
/// a pattern matched nothing), so the check may never have run, or `tee`
/// couldn't write its file; or the run passed with no test in it.
pub fn note_output(entry: &mut Value, ok: bool, output: &str) {
    // bash 3.2, macOS's own, names no line when a file can't be opened.
    static SHELL_ERROR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?m)^(?:(?:\(eval\)|(?:/\S*/)?(?:zsh|bash|sh)):(?:\w+:)? ?(?:line )?\d+:|(?:/\S*/)?tee: \S",
            r"|(?:/\S*/)?(?:bash|sh): .+: (?:No such file or directory|Permission denied|Is a directory|Not a directory|Read-only file system|ambiguous redirect)$)",
        ))
        .expect("shell error pattern")
    });
    if ok && ran_no_test(output) {
        entry["noTests"] = json!(true);
    }
    if !ok && SHELL_ERROR.is_match(output) {
        entry["shellError"] = json!(true);
    }
}

/// The test runners' own words in `output` say that none ran: a filter that
/// matched nothing (`cargo test no_such_name` exits 0), or all skipped.
fn ran_no_test(output: &str) -> bool {
    fn regex(pattern: &str) -> Regex {
        Regex::new(pattern).expect("test output pattern")
    }
    // How many passed. The line that counts files or suites isn't read.
    // Swift Testing counts its suites too; Jest's and Vitest's JSON reporters
    // name the count.
    static PASSED: LazyLock<Regex> = LazyLock::new(|| {
        regex(concat!(
            r"(?im)^\W*test (?:suites|files)\b.*$|\b(\d+) (?:tests? )?(?:passed|passing)\b|\bpass +(\d+)$|^\s*(\d+) pass$",
            r#"|\btest run with (\d+) tests? in \d+ suites? passed\b|"numPassedTests":\s*(\d+)"#,
        ))
    });
    // A TAP line of a test, and its directive (`# SKIP`) if any.
    static TAP_OK: LazyLock<Regex> = LazyLock::new(|| regex(r"(?m)^\s*ok \d+\b(.*)$"));
    // How many ran, the skipped ones too, and how many of those were skipped.
    static RAN: LazyLock<Regex> =
        LazyLock::new(|| regex(r"(?im)\b(\d+) examples?\b|^[\Wℹ]*(?:running|executed|ran|tests) (\d+)(?: tests?\b|$)"));
    static SKIPPED: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)\bskipped=(\d+)|\b(\d+) (?:pending|tests? skipped)\b"));
    static GO_RAN: LazyLock<Regex> = LazyLock::new(|| regex(r"(?m)^ok\s+\S+\s+(?:\(cached\)|\d[\d.]*s)[^\[\n]*$"));
    static NONE: LazyLock<Regex> = LazyLock::new(|| {
        regex(r"(?i)\b\d+ (?:tests? )?(?:skipped|ignored|todo|pending|deselected)\b|\bno tests? (?:files?|found|ran|to run|executed)\b|\bno projects matched\b|--- skip: ")
    });
    let counts = |of: &Regex| -> Vec<u64> {
        let first = |c: regex::Captures| c.iter().skip(1).flatten().next().map(|n| n.as_str().parse::<u32>().unwrap_or(u32::MAX).into());
        of.captures_iter(output).filter_map(first).collect()
    };
    // `go test -v` names what it skipped.
    let go = GO_RAN.is_match(output) && (output.contains("--- PASS: ") || !output.contains("--- SKIP: "));
    let (passed, ran) = (counts(&PASSED), counts(&RAN));
    if go || passed.iter().any(|n| *n > 0) {
        return false;
    }
    // TAP with no count of its own (Vitest's): a test that ran says `ok`
    // with no directive.
    if passed.is_empty() && output.contains("TAP version") {
        let skipped = |rest: &str| ["# skip", "# todo"].iter().any(|d| rest.to_ascii_lowercase().contains(d));
        return !TAP_OK.captures_iter(output).any(|c| !skipped(&c[1]));
    }
    match (&passed[..], &ran[..]) {
        ([], []) => NONE.is_match(output),
        ([], ran) => ran.iter().sum::<u64>() <= counts(&SKIPPED).iter().sum(),
        _ => true,
    }
}

/// An API stage's `run_command` result: its text-based `ok` stays the
/// journal's; `exit` is the exit code of a command that ended by itself, when
/// it is the command's own, and `refused` says it never started.
pub fn api_result(ok: bool, output: &str, exit: Option<i32>, refused: bool) -> Value {
    // What `run_command` puts before each line of the errors.
    static MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\[stderr\] ").expect("error line pattern"));
    let mut entry = json!({ "kind": "tool_result", "ok": ok, "detail": crate::orchestrator::live::summarize(output) });
    let never_ran = ["Not run:", "Sandbox unavailable", "Failed to execute command:"].iter().any(|s| output.starts_with(s));
    match exit {
        _ if refused => entry["refused"] = json!(true),
        Some(code) => note_exit(&mut entry, code.into()),
        None if never_ran => entry["refused"] = json!(true),
        None => {}
    }
    note_output(&mut entry, exit == Some(0), &MARK.replace_all(output, ""));
    entry
}

/// Adds to a Codex or API command's `tool_result` entry how it ended:
/// `exitOk`, and the code of any other exit, as not each one is a failure
/// (#1921). An entry from before the code was kept has only `exitOk`.
pub fn note_exit(entry: &mut Value, code: i64) {
    entry["exitOk"] = json!(code == 0);
    if code != 0 {
        entry["exitCode"] = json!(code);
    }
}

// ─── Reading the journal ─────────────────────────────────────────────────

/// The entries of a stage's current conversation, parsed (an unreadable row
/// is skipped): the persisted rows after its last fresh start. A start that
/// resumed the session (a park, an answered question) is no fresh one: its
/// marker says `resumed`, and stays in the list. A resume that didn't take
/// starts fresh where its notice says so.
pub fn current_attempt(rows: &[String]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for row in rows {
        let Ok(v) = serde_json::from_str::<Value>(row) else { continue };
        if (v["kind"] == "reset" && v["resumed"] != true) || v["fresh"] == true {
            out.clear();
        } else {
            out.push(v);
        }
    }
    out
}

/// Tools that run no check and change no file. Any other (an MCP server's, a
/// new one of a CLI's) may do either.
const HARMLESS: &[&str] = &[
    "Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TaskOutput",
    "BashOutput", "KillShell", "TaskStop", "ToolSearch", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "read_file", "list_files", "grep", "glob",
    "ask_director", "ask_stage", "submit_verdict", "web_search",
];

/// Calls Codex journals once they're done, with no result after them.
fn has_no_result(tool: &str) -> bool {
    matches!(tool, "edit_file" | "mcp_tool_call" | "web_search")
}

/// How a call ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    Exit(i64),
    TimedOut,
    Backgrounded,
    /// Claude Code moved it to the background while it ran: what came back
    /// says nothing of how it went.
    Detached,
    /// An exit that is no failure: a 1 that Claude Code doesn't call an error
    /// (a last `grep` that matched nothing), or pytest's 5, no test collected.
    NoError,
    Refused,
    /// No result came, or it doesn't say.
    Unknown,
}

/// A call of the journal.
struct Call {
    at: usize,
    claude: bool,
    background: bool,
    started: Option<u64>,
    ended: Ended,
    ms: Option<u64>,
    facts: Facts,
    /// A file edit, which a failed result undoes.
    edit: bool,
    /// The files it changes, when the entry says ([`note_files`]), and
    /// whether that list was cut.
    files: Option<(Vec<String>, bool)>,
    /// Its output counts no test that ran.
    no_tests: bool,
}

/// How Claude Code words a call it never ran.
const NEVER_RAN: &[&str] = &["Permission to use ", "<tool_use_error>", "The user doesn't want to proceed with this tool use"];

/// What a command's exit code says of how it ended.
fn exited(call: &Call, code: i64) -> Ended {
    let pytest = |r: &shell::Ran| r.class == CheckClass::Test && shell::names_pytest(&r.label);
    match code {
        5 if call.facts.checks.iter().any(pytest) => Ended::NoError,
        // `timeout`'s own.
        124 => Ended::TimedOut,
        // Not found, not executable, or killed.
        126 | 127 | 130 | 137 | 143 | i64::MIN..0 => Ended::Unknown,
        code => Ended::Exit(code),
    }
}

fn ended(call: &Call, entry: &Value) -> Ended {
    let is = |key: &str| entry.get(key).and_then(Value::as_bool);
    let detail = entry.get("detail").and_then(Value::as_str).unwrap_or("");
    let lower = detail.to_ascii_lowercase();
    if is("refused") == Some(true) {
        return Ended::Refused;
    }
    // Claude Code says how a call ended in the result's first line; Codex
    // and API stages carry the exit status itself.
    let exit = if call.claude {
        match is("ok") {
            Some(true) if call.background => return Ended::Backgrounded,
            // Moved to the background by Claude Code itself.
            Some(true) if lower.starts_with("command ") && lower.contains("background") => return Ended::Detached,
            Some(true) if is("exitHidden") == Some(true) => None,
            Some(true) => Some(0),
            _ if NEVER_RAN.iter().any(|s| detail.starts_with(s)) => return Ended::Refused,
            _ => detail.strip_prefix("Exit code ").map(|code| code.trim().parse().unwrap_or(1)),
        }
    } else {
        is("exitOk").map(|ok| if ok { 0 } else { entry["exitCode"].as_i64().unwrap_or(1) })
    };
    match exit.map(|code| exited(call, code)) {
        // From 128 on a signal ended it: the shell's line is about that.
        Some(Ended::Exit(1..128)) if is("shellError") == Some(true) => Ended::Unknown,
        Some(ended) => ended,
        None if lower.starts_with("command timed out after") => Ended::TimedOut,
        None if is("exitHidden") == Some(true) => Ended::NoError,
        None => Ended::Unknown,
    }
}

/// The journal's calls, each with how it ended, and the changes to the
/// worktree that no call of the stage made. A result pairs with its call by
/// id; without ids, only when a single call waits for one.
fn calls(entries: &[Value]) -> (Vec<Call>, Vec<(usize, Edits)>) {
    let mut calls: Vec<Call> = Vec::new();
    let mut others: Vec<(usize, Edits)> = Vec::new();
    // The sub-agents whose own calls are journaled.
    let agents: HashSet<&str> = entries.iter().filter_map(|e| e.get("parent").and_then(Value::as_str)).collect();
    // The open calls, by id, or by the sub-agent that made them.
    let mut open: HashMap<(bool, String), Vec<usize>> = HashMap::new();
    for (at, e) in entries.iter().enumerate() {
        let text = |key: &str| e.get(key).and_then(Value::as_str);
        let key = || match text("callId").or_else(|| text("agentId")) {
            Some(id) => (true, id.to_string()),
            None => (false, text("parent").unwrap_or("").to_string()),
        };
        let time = e.get("at").and_then(Value::as_u64);
        match text("kind") {
            // The director discarded the stage's changes.
            Some("notice") if e["reverted"] == true => others.push((at, Edits::Yes)),
            // A resumed session: the calls it was stopped in never answer. A
            // file changed while it waited (#1921), or may have.
            Some("reset") => {
                open.clear();
                if e["edited"] == true {
                    others.push((at, Edits::Yes));
                } else if e["touched"] == true {
                    others.push((at, Edits::Maybe));
                }
            }
            Some("tool") => {
                let tool = text("tool").unwrap_or("");
                let facts = if is_shell(tool) {
                    // An entry from before the facts were kept has only a
                    // cut first line.
                    e.get("shell").and_then(|f| serde_json::from_value(f.clone()).ok()).unwrap_or_else(|| shell::read_cut(text("hint").unwrap_or("")))
                } else if is_edit(tool) {
                    Facts { edits: if e["outside"] == true { Edits::No } else { Edits::Yes }, ..Facts::default() }
                } else if HARMLESS.contains(&tool) || text("agentId").is_some_and(|id| agents.contains(id)) {
                    Facts::default()
                } else {
                    Facts { maybe: CLASSES.to_vec(), edits: Edits::Maybe, ..Facts::default() }
                };
                if text("callId").is_some() || !has_no_result(tool) {
                    open.entry(key()).or_default().push(calls.len());
                }
                calls.push(Call {
                    at,
                    claude: tool != "run_command",
                    background: e["background"] == true,
                    started: time,
                    ended: Ended::Unknown,
                    ms: None,
                    facts,
                    edit: is_edit(tool),
                    files: e.get("files").and_then(|f| serde_json::from_value(f.clone()).ok()).map(|f| (f, e["filesCut"] == true)),
                    no_tests: false,
                });
            }
            Some("tool_result") => {
                // More than one call waits: whose result it is can't be told.
                let waiting = open.remove(&key()).unwrap_or_default();
                let [call] = waiting[..] else { continue };
                let call = &mut calls[call];
                call.ended = if call.edit && e["ok"] == false { Ended::Refused } else { ended(call, e) };
                call.no_tests = e["noTests"] == true;
                call.ms = call.started.zip(time).map(|(s, t)| t.saturating_sub(s));
            }
            _ => {}
        }
    }
    (calls, others)
}

/// The files of the worktree that a conversation's edit tools report having
/// changed, since its changes were last discarded, and whether a list was
/// cut. `None` when one doesn't say which (a journal from before that was
/// kept). What a command or an MCP tool changed is in nobody's report.
pub fn files_changed(entries: &[Value]) -> Option<(Vec<String>, bool)> {
    let since = entries.iter().rposition(|e| e["reverted"] == true).map_or(0, |at| at + 1);
    let edits = calls(&entries[since..]).0.into_iter().filter(|c| c.edit && c.ended != Ended::Refused && c.facts.edits == Edits::Yes);
    let (files, cut): (Vec<Vec<String>>, Vec<bool>) = edits.map(|c| c.files).collect::<Option<Vec<_>>>()?.into_iter().unzip();
    Some((files.concat(), cut.contains(&true)))
}

/// Read one conversation's journal and its artifact. Only an artifact that
/// hands off work (a diff, tests) claims anything: a plan's "acceptance:
/// tests pass" or a review's "CI says tests pass" is no claim of the stage.
pub fn from_journal(entries: &[Value], kind: &ArtifactKind, artifact: &str) -> Evidence {
    let (calls, mut edits) = calls(entries);
    // What never ran changed nothing and checked nothing.
    let ran = || calls.iter().filter(|c| c.ended != Ended::Refused);
    edits.extend(ran().map(|c| (c.at, c.facts.edits)));
    let claimed = if matches!(kind, ArtifactKind::Diff | ArtifactKind::Tests) { claims(artifact) } else { Vec::new() };
    let mut out = Evidence::default();
    for class in CLASSES {
        let of = |c: &Call| c.facts.checks.iter().find(|r| r.class == class).cloned();
        // The last run counts, whatever its result; a refused call is none.
        let last = ran().rev().find_map(|c| of(c).map(|r| (c, r)));
        let check = match last {
            Some((call, run)) => {
                // From when it started: an edit made while it ran counts.
                let since = edits.iter().filter(|(at, _)| *at > call.at).map(|(_, e)| *e).max().unwrap_or_default().max(run.then_edits);
                let result = match call.ended {
                    Ended::Exit(0) if class == CheckClass::Test && call.no_tests => CheckResult::Unknown,
                    // Something that may have changed the code ran since.
                    Ended::Exit(0) if run.pass && since == Edits::Maybe => CheckResult::Unknown,
                    Ended::Exit(0) if run.pass => CheckResult::Passed,
                    Ended::Exit(0) => CheckResult::Unknown,
                    Ended::Exit(1) if run.unopened => CheckResult::Unknown,
                    Ended::Exit(_) if run.fail => CheckResult::Failed,
                    Ended::TimedOut if run.fail => CheckResult::TimedOut,
                    Ended::Backgrounded => CheckResult::Backgrounded,
                    _ => CheckResult::Unknown,
                };
                let why = match call.ended {
                    _ if result != CheckResult::Unknown => None,
                    Ended::Detached => Some(Hidden::Background),
                    Ended::Unknown => Some(Hidden::Unread),
                    // The exit was read: what hid the check is in the command.
                    _ => run.hidden,
                };
                Some(Check { class, command: run.label, result, ms: call.ms.filter(|_| run.alone), before_edit: since == Edits::Yes, why })
            }
            None => calls.iter().rev().find_map(of).map(|run| Check {
                class,
                command: run.label,
                result: CheckResult::Refused,
                ms: None,
                before_edit: false,
                why: None,
            }),
        };
        if claimed.contains(&class) {
            let hidden = ran().any(|c| c.facts.maybe.contains(&class));
            let state = match check.as_ref().map(|c| (c.result, c.before_edit)) {
                Some((CheckResult::Passed, false)) => None,
                Some((CheckResult::Passed, true)) => Some(ClaimState::Stale),
                Some((CheckResult::Failed | CheckResult::TimedOut, _)) => Some(ClaimState::LastFailed),
                Some((CheckResult::Unknown | CheckResult::Backgrounded, _)) => Some(ClaimState::Unknown),
                Some((CheckResult::Refused, _)) | None => Some(if hidden { ClaimState::Unknown } else { ClaimState::NotRun }),
            };
            out.unbacked.extend(state.map(|state| Unbacked { class, state }));
        }
        out.checks.extend(check);
    }
    out
}

// ─── The artifact's claims ───────────────────────────────────────────────

/// The fixed claims an artifact can make, per class.
const CLAIMS: &[(CheckClass, &[&str])] = &[
    (
        CheckClass::Test,
        &[
            "tests pass", "tests passed", "tests still pass", "tests all pass", "tests now pass", "tests are passing", "tests are green", "tests green",
            "test suite passes", "test suite is green", "tests succeed", "tests: pass", "tests: passed", "tests: passing", "tests: green",
        ],
    ),
    (
        CheckClass::Build,
        &[
            "build succeeds", "build succeeded", "build passes", "build passed", "build is green", "builds cleanly", "builds successfully", "compiles cleanly",
            "build: passes", "build: passed", "build: succeeds", "build: green", "build: clean",
        ],
    ),
    (
        CheckClass::Lint,
        &[
            "lint clean", "lint is clean", "lint passes", "lint passed", "no lint errors", "linter passes", "linter is clean", "lint: clean", "lint: passes",
            "lint: passed", "lint: green",
        ],
    ),
    (
        CheckClass::Types,
        &[
            "it type-checks", "it typechecks", "code type-checks", "code typechecks", "everything type-checks", "everything typechecks", "type-checks cleanly",
            "type-checks pass", "typecheck passes", "typecheck passed", "typecheck is clean", "type check passes", "type checks pass", "no type errors",
        ],
    ),
];

/// Ways to say that nothing failed, which must not read as a failure.
const NOTHING_FAILED: &[&str] = &[
    "0 failed", "0 failures", "0 failing", "0 errors", "zero failures", "zero failed", "no failures", "no failed", "no failing", "none failed", "no errors",
    "without failures", "without errors", "without any failures", "without a failure",
];
/// Words that make a sentence no report of a pass.
const DENIES: &[&str] = &["not ", "n't", "fail", "unable", "cannot", "never", "except", "apart from", "aside from", "other than"];
/// Words that make a sentence an instruction or an intention ("make sure
/// tests pass", "once the build succeeds"), not a report of what happened.
const INTENT: &[&[&str]] = &[
    &["make", "sure"], &["ensure"], &["should"], &["will"], &["would"], &["must"], &["may"], &["might"], &["need"], &["needs"], &["once"], &["until"],
    &["if"], &["when"], &["whether"], &["verify"], &["confirm"], &["so", "that"], &["expect"], &["expected"], &["todo"],
];
/// Words before a claim that make it less than all of them.
const PARTIAL: &[&str] = &["0", "zero", "no", "none", "some", "most", "few", "only", "half", "many", "nearly", "almost", "neither"];

/// The words of `text`: letters, digits and `'`, with `/` kept in `40/41`.
fn words(text: &str) -> impl DoubleEndedIterator<Item = &str> + '_ {
    text.split(|c: char| !c.is_alphanumeric() && c != '\'' && c != '/').filter(|w| !w.is_empty())
}

/// What comes before a claim in its sentence leaves some of them out: "0
/// tests passed", "40 of 41 tests pass", "most tests pass".
fn is_partial(before: &str) -> bool {
    let mut near: Vec<&str> = words(before).rev().take(4).collect();
    near.reverse();
    let count = |w: &str| w.parse::<u64>().ok();
    let of = near.windows(3).any(|w| w[1] == "of" && count(w[2]).is_some_and(|m| w[0] == "out" || count(w[0]).is_some_and(|n| n != m)));
    let slash = near.iter().filter_map(|w| w.split_once('/')).any(|(n, m)| count(n).is_some() && n != m);
    of || slash || near.iter().any(|w| PARTIAL.contains(w))
}

/// Words that may follow "tests pass" when that is the claim. Any other makes
/// it something they do ("the new tests pass a fake clock", "pass in a clock").
const FOLLOWS: &[&str] = &[
    "and", "with", "without", "now", "again", "locally", "after", "for", "too", "as", "at", "under", "both", "here", "cleanly", "successfully",
];

/// What follows a "pass" is something it passes ("pass a fake clock"), not
/// how ("pass locally") or how long ("pass in 12s").
fn passes_something(after: &str) -> bool {
    let Some(a) = after.strip_prefix(' ') else { return false };
    let Some(word) = words(a).next().filter(|w| a.starts_with(w)) else { return false };
    let timed = word == "in" && a[word.len()..].trim_start().starts_with(|c: char| c.is_ascii_digit());
    !FOLLOWS.contains(&word) && !timed
}

/// `phrase` is said in `sentence` of all of them, and with nothing it is done to.
fn says(sentence: &str, phrase: &str) -> bool {
    sentence.match_indices(phrase).any(|(at, _)| {
        let after = &sentence[at + phrase.len()..];
        let object = ["pass", "passes", "passed"].iter().any(|v| phrase.ends_with(v)) && passes_something(after);
        !after.starts_with(|c: char| c.is_alphanumeric()) && !object && (phrase.starts_with("no ") || !is_partial(&sentence[..at]))
    })
}

/// A command, or a script's bare name, said to pass (`` `npm test` passes ``,
/// `` `lint` is clean ``).
static COMMAND_PASSES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"`([^`\n]{1,120})` (?:passes|passed|is passing|succeeds|succeeded|is green|is clean|runs clean)\b").expect("command claim pattern")
});
/// A count of what passed (`41 passed`).
static COUNT_PASSED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b(\d+) (?:passed|passing)\b").expect("count claim pattern"));

/// Whether a count of what passed, after `before` in its sentence, counts
/// tests: nothing comes before it, or a word that says so ("Tests 41 passed",
/// "`npm test`: 41 passed", "2 skipped, 41 passed"). After another it may
/// number something else: "Step 3 passed", "Lint: 2 passed", "Test 3 passed".
fn counts_tests(before: &str) -> bool {
    const TESTS: &[&str] = &["test", "tests", "suite", "vitest", "jest", "pytest", "skipped"];
    // The first half of `41/41 passed`.
    let before = before.trim_end_matches(|c: char| c.is_ascii_digit() || c == '/').trim_end();
    match words(before).next_back() {
        None | Some("tests") => true,
        Some(word) => TESTS.contains(&word) && !before.ends_with(char::is_alphanumeric),
    }
}

/// The checks a command in backticks names, as far as its exit status proves
/// them: a file (`` `src/build/index.ts` is clean ``) names none.
fn named_checks(command: &str) -> Vec<CheckClass> {
    let command = command.trim();
    let line = if command.contains(char::is_whitespace) { command.to_string() } else { format!("npm run {command}") };
    let checks = shell::read(&line, true, &Scope::default()).checks;
    checks.iter().filter(|r| r.pass || r.fail).map(|r| r.class).collect()
}

/// The claims of `sentence` that a command or a count makes, of all of them
/// and with nothing they are done to (#1921).
fn named_claims(sentence: &str) -> Vec<CheckClass> {
    let mut out = Vec::new();
    for c in COMMAND_PASSES.captures_iter(sentence) {
        let (whole, command) = (c.get(0).expect("the match"), c.get(1).expect("the command"));
        let verb = &sentence[command.end() + 2..whole.end()];
        let object = verb.starts_with("pass") && passes_something(&sentence[whole.end()..]);
        if !object && !is_partial(&sentence[..whole.start()]) {
            out.extend(named_checks(command.as_str()));
        }
    }
    let counted = COUNT_PASSED.captures_iter(sentence).any(|c| {
        let (whole, count) = (c.get(0).expect("the match"), c.get(1).expect("the count"));
        counts_tests(&sentence[..count.start()]) && !is_partial(&sentence[..count.end()]) && !passes_something(&sentence[whole.end()..])
    });
    if counted {
        out.push(CheckClass::Test);
    }
    out
}

/// The sentences of `text`. A `.` before a letter, a digit or a `/` ends none
/// (`1.3`, `a.test.ts`, `./run.sh`).
fn sentences(text: &str) -> impl Iterator<Item = &str> + '_ {
    let ends = text.char_indices().filter(move |(at, c)| match c {
        '\n' | '!' | ';' | '?' => true,
        '.' => !text[at + 1..].starts_with(|next: char| next.is_alphanumeric() || next == '/'),
        _ => false,
    });
    let mut start = 0;
    ends.map(|(at, _)| at).chain([text.len()]).map(move |end| {
        let sentence = &text[start..end];
        start = (end + 1).min(text.len());
        sentence
    })
}

/// `sentence` without the words that look like paths: a file's name denies
/// nothing ("Fixed fail.test.ts"). `pass/fail` is no path.
fn without_paths(sentence: &str) -> String {
    let path = |word: &str| {
        let joins = |c: char| {
            word.match_indices(c).any(|(at, _)| word[..at].ends_with(char::is_alphanumeric) && word[at + 1..].starts_with(char::is_alphanumeric))
        };
        joins('.') || (joins('/') && !word.contains("pass"))
    };
    sentence.split_whitespace().filter(|w| !path(w)).collect::<Vec<_>>().join(" ")
}

/// The classes whose passing the artifact claims, one sentence at a time. A
/// sentence that also says something failed, that asks or intends, or that
/// is an unticked box, is no claim.
pub fn claims(artifact: &str) -> Vec<CheckClass> {
    // Bold marks no word: "**Lint:** clean".
    let lower = artifact.to_lowercase().replace('’', "'").replace("**", "");
    let mut out = Vec::new();
    for sentence in sentences(&lower) {
        let fixed = CLAIMS.iter().any(|(_, phrases)| phrases.iter().any(|p| sentence.contains(p)));
        let named = sentence.contains('`') || COUNT_PASSED.is_match(sentence);
        if !(fixed || named) || sentence.contains("[ ]") {
            continue;
        }
        let mut said = sentence.to_string();
        for nothing in NOTHING_FAILED {
            // "10 failed" holds "0 failed".
            let whole = |at: usize| !said[..at].ends_with(|c: char| c.is_alphanumeric());
            if let Some(at) = said.find(nothing).filter(|at| whole(*at)) {
                said.replace_range(at..at + nothing.len(), "");
            }
        }
        let plain = without_paths(&said);
        let spoken: Vec<&str> = words(&plain).collect();
        let intends = INTENT.iter().any(|m| spoken.windows(m.len()).any(|w| w == *m));
        if intends || DENIES.iter().any(|n| plain.contains(n)) {
            continue;
        }
        for (class, phrases) in CLAIMS {
            if phrases.iter().any(|p| says(sentence, p)) && !out.contains(class) {
                out.push(*class);
            }
        }
        if named {
            // "0 failed, 41 passed" isn't part of them.
            for class in named_claims(&said) {
                if !out.contains(&class) {
                    out.push(class);
                }
            }
        }
    }
    CLASSES.into_iter().filter(|c| out.contains(c)).collect()
}

#[cfg(test)]
mod tests;
