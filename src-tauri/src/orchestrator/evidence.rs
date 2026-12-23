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

pub use shell::{Edits, Facts, Scope, MAX_COMMAND};

use crate::orchestrator::types::ArtifactKind;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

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
}

// ─── Journaling a call ───────────────────────────────────────────────────

/// How a stage's calls are read: against its worktree, with the credentials
/// Octopush holds kept out of every label.
pub fn stage_scope(worktree: &std::path::Path) -> Scope {
    let settings = crate::settings::load_settings().unwrap_or_default();
    Scope::new(worktree, crate::secret_scan::known_secrets_from(&settings))
}

/// The most of a command the journal's own hint shows.
const HINT_CHARS: usize = 120;

pub fn is_shell(tool: &str) -> bool {
    matches!(tool, "Bash" | "run_command")
}

/// A command's first line as the journal shows it, redacted, then cut.
pub fn hint(command: &str, scope: &Scope) -> String {
    scope.label(command.trim().lines().next().unwrap_or(""), HINT_CHARS)
}

/// Adds to a shell call's `tool` entry its hint, and what the whole command
/// can prove (`shell`).
pub fn note_command(entry: &mut Value, command: &str, scope: &Scope) {
    entry["hint"] = json!(hint(command, scope));
    entry["shell"] = json!(shell::read(command, scope));
}

/// [`note_command`] for a tool input: its `command`, and whether the call
/// asks to run in the background.
pub fn note_call(entry: &mut Value, input: Option<&Value>, scope: &Scope) {
    let get = |key: &str| input.and_then(|i| i.get(key));
    note_command(entry, get("command").and_then(Value::as_str).unwrap_or(""), scope);
    if get("run_in_background").and_then(Value::as_bool) == Some(true) {
        entry["background"] = json!(true);
    }
}

/// A command given as a string, or as its words (Codex renders both), which
/// are quoted again so that none of them reads as syntax.
pub fn command_text(command: Option<&Value>) -> String {
    match command {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(words)) => {
            let quoted = words.iter().filter_map(Value::as_str).map(|w| format!("'{}'", w.replace('\'', "'\\''")));
            quoted.collect::<Vec<_>>().join(" ")
        }
        _ => String::new(),
    }
}

/// Adds to a call's `tool_result` entry what only its whole output says, as
/// the entry keeps the first line: a `cd` failed, so what came after may
/// never have run; or the run passed with no test in it.
pub fn note_output(entry: &mut Value, ok: bool, output: &str) {
    let lower = output.to_ascii_lowercase();
    if ok && ran_no_test(&lower) {
        entry["noTests"] = json!(true);
    }
    if !ok && lower.contains("cd:") && (lower.contains("no such file or directory") || lower.contains("not a directory")) {
        entry["cdFailed"] = json!(true);
    }
}

/// The test runners' own counts in `output` (lowercase) add up to none:
/// `cargo test no_such_name` exits 0.
fn ran_no_test(output: &str) -> bool {
    let (mut none, mut some) = (false, false);
    for line in output.lines().map(str::trim) {
        let words: Vec<&str> = line.split_whitespace().take(3).collect();
        let count = match words[..] {
            // cargo, Node's runner, XCTest, Mocha.
            ["running", n, "test" | "tests"] | ["#" | "ℹ", "tests", n] | ["executed", n, "test" | "tests"] | [n, "passing", ..] => n.parse::<u64>().ok(),
            // Go, one line per package.
            ["ok", ..] => Some(u64::from(!line.contains("[no tests to run]"))),
            _ if ["no projects matched", "no test files found", "no tests found", "no tests ran"].iter().any(|s| line.starts_with(s)) => Some(0),
            _ => None,
        };
        none |= count == Some(0);
        some |= count.is_some_and(|n| n > 0);
    }
    none && !some
}

/// An API stage's `run_command` result: its text-based `ok` stays the
/// journal's; `exitOk` is the exit status (`exit`, when it is the command's
/// own) of a command that ended by itself, and `refused` says it never
/// started.
pub fn api_result(ok: bool, output: &str, exit: Option<bool>, refused: bool) -> Value {
    let says = |starts: &[&str]| exit != Some(true) && starts.iter().any(|s| output.starts_with(s));
    let cut = says(&["Command timed out after", "Command stopped by the director", "Failed waiting for command", "tool execution task failed"]);
    let mut entry = json!({ "kind": "tool_result", "ok": ok, "detail": crate::orchestrator::live::summarize(output) });
    if refused || says(&["Not run:", "Sandbox unavailable", "Failed to execute command:"]) {
        entry["refused"] = json!(true);
    } else if let Some(exit) = exit.filter(|_| !cut) {
        entry["exitOk"] = json!(exit);
    }
    note_output(&mut entry, exit == Some(true), output);
    entry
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

fn is_edit(tool: &str) -> bool {
    matches!(tool, "Edit" | "Write" | "MultiEdit" | "NotebookEdit" | "edit_file" | "write_file" | "apply_patch")
}

/// Another program's tool that may run a check or change a file, going by
/// its name (Codex journals its MCP calls without one).
fn may_do_anything(tool: &str) -> bool {
    let name = tool.to_ascii_lowercase();
    name == "mcp_tool_call"
        || name == "powershell"
        || (name.starts_with("mcp__")
            && ["run", "exec", "shell", "command", "terminal", "edit", "write", "patch", "replace", "rename", "create_file", "delete_file", "move"]
                .iter()
                .any(|w| name.contains(w)))
}

/// Calls Codex journals once they're done, with no result after them.
fn has_no_result(tool: &str) -> bool {
    matches!(tool, "edit_file" | "mcp_tool_call" | "web_search")
}

/// How a call ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    Exit(bool),
    TimedOut,
    Backgrounded,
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
}

/// How Claude Code words a call it never ran.
const NEVER_RAN: &[&str] = &["Permission to use ", "<tool_use_error>", "The user doesn't want to proceed with this tool use"];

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
            Some(true) if lower.starts_with("command ") && lower.contains("background") => None,
            Some(true) => Some(true),
            _ if NEVER_RAN.iter().any(|s| detail.starts_with(s)) => return Ended::Refused,
            _ => match detail.strip_prefix("Exit code ").map(|code| code.trim()) {
                Some("124") => return Ended::TimedOut,
                // Not found, not executable, or killed.
                Some("126" | "127" | "130" | "137" | "143") => None,
                Some(_) => Some(false),
                None => None,
            },
        }
    } else {
        is("exitOk")
    };
    match exit {
        Some(true) if is("noTests") == Some(true) => Ended::Unknown,
        Some(false) if is("cdFailed") == Some(true) => Ended::Unknown,
        Some(ok) => Ended::Exit(ok),
        None if lower.starts_with("command timed out after") => Ended::TimedOut,
        None => Ended::Unknown,
    }
}

/// The journal's calls, each with how it ended, and the changes to the
/// worktree that no call of the stage made. A result pairs with its call by
/// id; without ids, only when a single call waits for one.
fn calls(entries: &[Value]) -> (Vec<Call>, Vec<(usize, Edits)>) {
    let mut calls: Vec<Call> = Vec::new();
    let mut others: Vec<(usize, Edits)> = Vec::new();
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
            // A resumed session: the calls it was stopped in never answer.
            Some("reset") => {
                open.clear();
                if e["touched"] == true {
                    others.push((at, Edits::Maybe));
                }
            }
            Some("tool") => {
                let tool = text("tool").unwrap_or("");
                let hint = text("hint").unwrap_or("");
                let facts = if is_shell(tool) {
                    // An entry from before the facts were kept has only a
                    // cut first line.
                    e.get("shell").and_then(|f| serde_json::from_value(f.clone()).ok()).unwrap_or_else(|| shell::read_cut(hint))
                } else if may_do_anything(tool) {
                    Facts { maybe: CLASSES.to_vec(), edits: Edits::Maybe, ..Facts::default() }
                } else if is_edit(tool) && !shell::temporary(hint) {
                    Facts { edits: Edits::Yes, ..Facts::default() }
                } else {
                    Facts::default()
                };
                if text("callId").is_some() || !has_no_result(tool) {
                    open.entry(key()).or_default().push(calls.len());
                }
                calls.push(Call {
                    at,
                    claude: tool == "Bash",
                    background: e["background"] == true,
                    started: time,
                    ended: Ended::Unknown,
                    ms: None,
                    facts,
                    edit: is_edit(tool),
                });
            }
            Some("tool_result") => {
                // More than one call waits: whose result it is can't be told.
                let waiting = open.remove(&key()).unwrap_or_default();
                let [call] = waiting[..] else { continue };
                let call = &mut calls[call];
                call.ended = if call.edit && e["ok"] == false { Ended::Refused } else { ended(call, e) };
                call.ms = call.started.zip(time).map(|(s, t)| t.saturating_sub(s));
            }
            _ => {}
        }
    }
    (calls, others)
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
                    // Something that may have changed the code ran since.
                    Ended::Exit(true) if run.pass && since == Edits::Maybe => CheckResult::Unknown,
                    Ended::Exit(true) if run.pass => CheckResult::Passed,
                    Ended::Exit(false) if run.fail => CheckResult::Failed,
                    Ended::TimedOut if run.fail => CheckResult::TimedOut,
                    Ended::Backgrounded => CheckResult::Backgrounded,
                    _ => CheckResult::Unknown,
                };
                Some(Check { class, command: run.label, result, ms: call.ms.filter(|_| run.alone), before_edit: since == Edits::Yes })
            }
            None => calls.iter().rev().find_map(of).map(|run| Check {
                class,
                command: run.label,
                result: CheckResult::Refused,
                ms: None,
                before_edit: false,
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
            "test suite passes", "test suite is green", "tests succeed",
        ],
    ),
    (
        CheckClass::Build,
        &["build succeeds", "build succeeded", "build passes", "build passed", "build is green", "builds cleanly", "builds successfully", "compiles cleanly"],
    ),
    (CheckClass::Lint, &["lint clean", "lint is clean", "lint passes", "lint passed", "no lint errors", "linter passes", "linter is clean"]),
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
fn words(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_alphanumeric() && c != '\'' && c != '/').filter(|w| !w.is_empty()).collect()
}

/// What comes before a claim in its sentence leaves some of them out: "0
/// tests passed", "40 of 41 tests pass", "most tests pass".
fn is_partial(before: &str) -> bool {
    let words = words(before);
    let near = &words[words.len().saturating_sub(4)..];
    let count = |w: &str| w.parse::<u64>().ok();
    let of = near.windows(3).any(|w| w[1] == "of" && count(w[2]).is_some_and(|m| w[0] == "out" || count(w[0]).is_some_and(|n| n != m)));
    let slash = near.iter().filter_map(|w| w.split_once('/')).any(|(n, m)| count(n).is_some() && n != m);
    of || slash || near.iter().any(|w| PARTIAL.contains(w))
}

/// The classes whose passing the artifact claims, one sentence at a time. A
/// sentence that also says something failed, that asks or intends, or that
/// is an unticked box, is no claim.
pub fn claims(artifact: &str) -> Vec<CheckClass> {
    let lower = artifact.to_lowercase().replace('’', "'");
    let mut out = Vec::new();
    for sentence in lower.split(['.', '\n', '!', ';', '?']) {
        if !CLAIMS.iter().any(|(_, phrases)| phrases.iter().any(|p| sentence.contains(p))) || sentence.contains("[ ]") {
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
        let spoken = words(&said);
        let intends = INTENT.iter().any(|m| spoken.windows(m.len()).any(|w| w == *m));
        if intends || DENIES.iter().any(|n| said.contains(n)) {
            continue;
        }
        for (class, phrases) in CLAIMS {
            let claimed = phrases.iter().any(|p| sentence.find(p).is_some_and(|at| p.starts_with("no ") || !is_partial(&sentence[..at])));
            if claimed && !out.contains(class) {
                out.push(*class);
            }
        }
    }
    CLASSES.into_iter().filter(|c| out.contains(c)).collect()
}

#[cfg(test)]
mod tests;
