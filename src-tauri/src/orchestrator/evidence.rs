//! The evidence behind a stage's hand-off (#1483): which checks the stage
//! actually ran, read from its own journal, and which of its artifact's
//! claims ("tests pass", "build succeeds") that journal doesn't back.
//!
//! Pure: it reads the persisted journal entries of one attempt
//! (`{"kind":"tool"}` then `{"kind":"tool_result"}`, the same shape for
//! Claude Code, Codex and API stages) and the artifact text. Nothing here
//! blocks a stage or runs anything.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::orchestrator::types::ArtifactKind;

/// A kind of check, from the command that ran it.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckClass {
    Test,
    Build,
    /// Lint and type checks.
    Lint,
    Install,
}

const CLASSES: [CheckClass; 4] = [CheckClass::Test, CheckClass::Build, CheckClass::Lint, CheckClass::Install];

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckResult {
    Passed,
    Failed,
    TimedOut,
    /// Started in the background: its result never came back to the stage.
    Backgrounded,
    /// Refused before it ran (a gate's denial, the sandbox's boundary).
    Refused,
}

/// The last command of one class in the attempt.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub class: CheckClass,
    pub command: String,
    pub result: CheckResult,
    /// How long it ran, when the journal kept both times.
    pub ms: Option<u64>,
    /// The stage edited a file after it ran.
    pub before_edit: bool,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ClaimState {
    /// No passing command of the class after the stage's last edit.
    NotRun,
    /// The last command of the class didn't pass.
    LastFailed,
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

/// The entries of a stage's latest attempt: the persisted journal rows after
/// its last `{"kind":"reset"}` marker, parsed (an unreadable row is skipped).
pub fn current_attempt(rows: &[String]) -> Vec<Value> {
    let start = rows
        .iter()
        .rposition(|r| serde_json::from_str::<Value>(r).is_ok_and(|v| v["kind"] == "reset"))
        .map_or(0, |i| i + 1);
    rows[start..].iter().filter_map(|r| serde_json::from_str(r).ok()).collect()
}

fn is_shell(tool: &str) -> bool {
    matches!(tool, "Bash" | "run_command")
}

fn is_edit(tool: &str) -> bool {
    matches!(tool, "Edit" | "Write" | "MultiEdit" | "NotebookEdit" | "edit_file" | "write_file" | "apply_patch")
}

/// Calls the journal writes once they're done, with no result after them:
/// Codex's file changes, MCP calls and web searches. An API stage's
/// `edit_file` result has no call waiting for it, so it is skipped.
fn has_no_result(tool: &str) -> bool {
    matches!(tool, "edit_file" | "mcp_tool_call" | "web_search")
}

/// One finished command of a class, in journal order.
struct Ran {
    class: CheckClass,
    command: String,
    result: CheckResult,
    ms: Option<u64>,
    at: usize,
}

fn result_of(entry: &Value) -> CheckResult {
    // An API stage's `run_command` says when it was refused, and carries the
    // exit status as `exitOk`; its `ok` reads the output's text.
    if entry.get("refused").and_then(Value::as_bool) == Some(true) {
        return CheckResult::Refused;
    }
    let ok = entry.get("exitOk").or_else(|| entry.get("ok")).and_then(Value::as_bool).unwrap_or(true);
    let detail = entry.get("detail").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    if detail.starts_with("command timed out") || (!ok && detail.contains("timed out")) {
        CheckResult::TimedOut
    } else if detail.contains("running in background") {
        CheckResult::Backgrounded
    } else if ok {
        CheckResult::Passed
    } else {
        CheckResult::Failed
    }
}

/// A shell call that ran a check: its chain, command and start time.
type CheckCall = (Vec<Part>, String, Option<u64>);

/// Read one attempt's journal and its artifact. Only an artifact that
/// hands off work (a diff, tests) claims anything: a plan's "acceptance:
/// tests pass" or a review's "CI says tests pass" is no claim of the stage.
pub fn from_journal(entries: &[Value], kind: &ArtifactKind, artifact: &str) -> Evidence {
    // Calls wait for their result in order, per (sub-)agent; a call that
    // ran no check waits too, so the next result pairs with the right call.
    let mut pending: Vec<(Option<&str>, Option<CheckCall>)> = Vec::new();
    let mut ran: Vec<Ran> = Vec::new();
    let mut last_edit: Option<usize> = None;
    for (i, e) in entries.iter().enumerate() {
        let parent = e.get("parent").and_then(Value::as_str);
        let at = e.get("at").and_then(Value::as_u64);
        match e.get("kind").and_then(Value::as_str) {
            Some("tool") => {
                let tool = e.get("tool").and_then(Value::as_str).unwrap_or("");
                if is_edit(tool) {
                    last_edit = Some(i);
                }
                if has_no_result(tool) {
                    continue;
                }
                let hint = e.get("hint").and_then(Value::as_str).unwrap_or("");
                let parts = if is_shell(tool) { chain(hint) } else { Vec::new() };
                let call = parts.iter().any(|p| p.class.is_some()).then(|| (parts, hint.to_string(), at));
                pending.push((parent, call));
            }
            Some("tool_result") => {
                let Some(pos) = pending.iter().position(|(p, _)| *p == parent) else { continue };
                if let (_, Some((parts, command, started))) = pending.remove(pos) {
                    let ms = started.zip(at).map(|(s, t)| t.saturating_sub(s));
                    for (class, result) in chain_results(&parts, result_of(e)) {
                        ran.push(Ran { class, command: command.clone(), result, ms, at: i });
                    }
                }
            }
            _ => {}
        }
    }
    let claimed = if matches!(kind, ArtifactKind::Diff | ArtifactKind::Tests) { claims(artifact) } else { Vec::new() };
    let mut out = Evidence::default();
    for class in CLASSES {
        let of: Vec<&Ran> = ran.iter().filter(|r| r.class == class).collect();
        if let Some(last) = of.last() {
            out.checks.push(Check {
                class,
                command: last.command.clone(),
                result: last.result,
                ms: last.ms,
                before_edit: last_edit.is_some_and(|e| e > last.at),
            });
        }
        if !claimed.contains(&class) {
            continue;
        }
        let state = match of.last() {
            Some(last) if matches!(last.result, CheckResult::Failed | CheckResult::TimedOut) => Some(ClaimState::LastFailed),
            _ if !of.iter().any(|r| r.result == CheckResult::Passed && last_edit.is_none_or(|e| r.at > e)) => {
                Some(ClaimState::NotRun)
            }
            _ => None,
        };
        if let Some(state) = state {
            out.unbacked.push(Unbacked { class, state });
        }
    }
    out
}

/// The fixed claims an artifact can make, per class.
const CLAIMS: &[(CheckClass, &[&str])] = &[
    (
        CheckClass::Test,
        &["tests pass", "tests passed", "tests still pass", "tests are passing", "tests are green", "tests green", "test suite passes", "tests succeed"],
    ),
    (
        CheckClass::Build,
        &["build succeeds", "build succeeded", "build passes", "build passed", "build is green", "builds cleanly", "builds successfully", "compiles cleanly"],
    ),
    (
        CheckClass::Lint,
        &["lint clean", "lint is clean", "lint passes", "lint passed", "no lint errors", "type-checks", "typechecks", "typecheck passes", "type checks pass", "no type errors"],
    ),
];

/// Words that make a sentence an instruction or an intention ("make sure
/// tests pass", "once the build succeeds"), not a report of what happened.
const INTENT: &[&[&str]] = &[&["make", "sure"], &["ensure"], &["should"], &["will"], &["once"], &["until"], &["if"], &["so", "that"]];

/// The sentence says one of `INTENT`, as whole words.
fn is_intent(sentence: &str) -> bool {
    let words: Vec<&str> = sentence.split(|c: char| !c.is_alphanumeric() && c != '\'').filter(|w| !w.is_empty()).collect();
    INTENT.iter().any(|m| words.windows(m.len()).any(|w| w == *m))
}

/// The classes whose passing the artifact claims. A sentence that also says
/// "not", "fail" or "couldn't", or that asks or intends ("ensure", "once",
/// "should"), is no claim.
pub fn claims(artifact: &str) -> Vec<CheckClass> {
    let lower = artifact.to_lowercase();
    let mut out = Vec::new();
    for sentence in lower.split(['.', '\n', '!', ';', '?']) {
        let negated = ["not ", "n't", "fail", "unable", "cannot"].iter().any(|n| sentence.contains(n));
        if negated || is_intent(sentence) {
            continue;
        }
        for (class, phrases) in CLAIMS {
            if !out.contains(class) && phrases.iter().any(|p| sentence.contains(p)) {
                out.push(*class);
            }
        }
    }
    out
}

/// Runners whose meaning is in what they run.
const DELEGATORS: &[&str] = &["npx", "bunx", "pnpx", "dlx", "exec", "sudo", "time", "env", "nohup", "timeout", "xvfb-run"];

/// How a part of a chain follows the one before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    /// `;` (and the first part): it always runs.
    Then,
    /// `&&`: it runs when the one before passed.
    And,
    /// `||`: it runs when the one before failed.
    Or,
}

/// One command of a chain, and the check it runs.
#[derive(Clone, Debug)]
struct Part {
    class: Option<CheckClass>,
    op: Op,
}

/// The commands of a shell chain (`&&`, `||`, `;`) in order; a pipeline is
/// its first command.
fn chain(command: &str) -> Vec<Part> {
    let mut out = Vec::new();
    let mut rest = command;
    let mut op = Op::Then;
    loop {
        let next = [("&&", Op::And), ("||", Op::Or), (";", Op::Then)]
            .into_iter()
            .filter_map(|(sep, o)| rest.find(sep).map(|i| (i, sep.len(), o)))
            .min_by_key(|(i, _, _)| *i);
        let part = next.map_or(rest, |(i, _, _)| &rest[..i]);
        let head = part.split('|').next().unwrap_or("").to_ascii_lowercase();
        let tokens: Vec<&str> = head.split_whitespace().collect();
        if !tokens.is_empty() {
            out.push(Part { class: classify_tokens(&tokens, 0), op });
        }
        let Some((i, n, o)) = next else { break };
        rest = &rest[i + n..];
        op = o;
    }
    out
}

/// The check classes of a shell command, each once. Each command of a
/// chain (`&&`, `||`, `;`) counts; a pipeline is its first command.
pub fn classify(command: &str) -> Vec<CheckClass> {
    let mut out = Vec::new();
    for class in chain(command).into_iter().filter_map(|p| p.class) {
        if !out.contains(&class) {
            out.push(class);
        }
    }
    out
}

/// The most checks of one chain read part by part.
const MAX_CHAIN_CHECKS: usize = 10;

/// What each check of a chain did, from the chain's exit status alone:
/// `Some(true)` passed and `Some(false)` failed in every way the chain could
/// have ended so; `None` when it may not have run, or could have gone either
/// way. A part that runs no check (`cd app`, `echo done`) is taken to pass.
fn part_outcomes(parts: &[Part], ok: bool) -> Vec<Option<bool>> {
    let checks: Vec<usize> = (0..parts.len()).filter(|&i| parts[i].class.is_some()).collect();
    if checks.len() > MAX_CHAIN_CHECKS {
        return vec![None; parts.len()];
    }
    // Per part, the bits of what it did across the endings: 1 passed,
    // 2 failed, 4 didn't run.
    let mut seen = vec![0u8; parts.len()];
    for world in 0u32..1 << checks.len() {
        let mut status = true;
        let mut did = vec![4u8; parts.len()];
        for (i, part) in parts.iter().enumerate() {
            let runs = match part.op {
                Op::Then => true,
                Op::And => status,
                Op::Or => !status,
            };
            if runs {
                status = checks.iter().position(|&c| c == i).is_none_or(|bit| (world >> bit) & 1 == 0);
                did[i] = if status { 1 } else { 2 };
            }
        }
        if status == ok {
            for (s, d) in seen.iter_mut().zip(&did) {
                *s |= d;
            }
        }
    }
    seen.into_iter().map(|s| match s { 1 => Some(true), 2 => Some(false), _ => None }).collect()
}

/// The result of each class a chain ran. A pass or a failure goes only to
/// the classes the exit status proves it for (the last such command of the
/// class): in a failed `npm run lint && npm test`, either may have failed,
/// so neither reads as run. A timeout, a background start or a refusal
/// stopped the whole chain, so it is every class's.
fn chain_results(parts: &[Part], result: CheckResult) -> Vec<(CheckClass, CheckResult)> {
    let mut out: Vec<(CheckClass, CheckResult)> = Vec::new();
    let outcomes = match result {
        CheckResult::Passed => part_outcomes(parts, true),
        CheckResult::Failed => part_outcomes(parts, false),
        _ => vec![None; parts.len()],
    };
    let mixed = matches!(result, CheckResult::Passed | CheckResult::Failed);
    for (part, outcome) in parts.iter().zip(outcomes) {
        let Some(class) = part.class else { continue };
        let said = match (mixed, outcome) {
            (false, _) => result,
            (true, Some(true)) => CheckResult::Passed,
            (true, Some(false)) => CheckResult::Failed,
            (true, None) => continue,
        };
        match out.iter_mut().find(|(c, _)| *c == class) {
            Some(slot) => slot.1 = said,
            None => out.push((class, said)),
        }
    }
    out
}

fn script_class(name: &str) -> Option<CheckClass> {
    const TEST: &[&str] = &["test", "tests", "spec", "e2e", "vitest", "jest", "coverage"];
    const LINT: &[&str] = &["lint", "typecheck", "type-check", "types", "tsc", "check", "check-types", "clippy"];
    const BUILD: &[&str] = &["build", "compile", "bundle"];
    let has = |set: &[&str]| name.split(':').any(|w| set.contains(&w));
    if has(TEST) {
        Some(CheckClass::Test)
    } else if has(LINT) {
        Some(CheckClass::Lint)
    } else if has(BUILD) {
        Some(CheckClass::Build)
    } else {
        None
    }
}

fn classify_tokens(tokens: &[&str], depth: usize) -> Option<CheckClass> {
    use CheckClass::*;
    let raw = *tokens.first()?;
    let bin = raw.rsplit('/').next().unwrap_or(raw);
    let rest = &tokens[1..];
    let args: Vec<&str> = rest.iter().copied().filter(|a| !a.starts_with('-')).collect();
    let first = args.first().copied().unwrap_or("");
    let has_flag = |f: &str| rest.contains(&f);
    // `FOO=1 npm test`, `timeout 300 cargo test`, `npx vitest`.
    if (bin.contains('=') || DELEGATORS.contains(&bin)) && depth < 4 {
        // Its own flags, assignments and durations (`timeout 300`, `30s`).
        let n = rest
            .iter()
            .take_while(|a| {
                a.starts_with('-')
                    || a.contains('=')
                    || a.trim_end_matches(|c: char| c == 's' || c == 'm').parse::<f64>().is_ok()
            })
            .count();
        let inner: Vec<&str> = if bin.contains('=') { tokens[1..].to_vec() } else { rest[n..].to_vec() };
        return classify_tokens(&inner, depth + 1);
    }
    match bin {
        "vitest" | "jest" | "mocha" | "ava" | "pytest" | "phpunit" | "rspec" | "playwright" | "cypress" | "gotestsum" | "bats" => Some(Test),
        "eslint" | "biome" | "ruff" | "flake8" | "pylint" | "mypy" | "pyright" | "stylelint" | "shellcheck" | "golangci-lint" | "rubocop"
        | "swiftlint" | "ktlint" | "vue-tsc" | "svelte-check" => Some(Lint),
        "prettier" => has_flag("--check").then_some(Lint),
        "tsc" => Some(if has_flag("--noemit") { Lint } else { Build }),
        "esbuild" | "rollup" | "webpack" | "parcel" | "swc" | "xcodebuild" | "cmake" | "ninja" => Some(Build),
        "vite" | "next" | "nuxt" | "nuxi" | "astro" => (first == "build").then_some(Build),
        "make" | "gmake" | "just" | "rake" | "gradle" | "gradlew" | "mvn" | "mvnw" => match script_class(first) {
            None if first.is_empty() || matches!(first, "assemble" | "package" | "compile" | "install") => Some(Build),
            None if first == "verify" => Some(Test),
            c => c,
        },
        "npm" | "pnpm" | "yarn" | "bun" => match first {
            "install" | "i" | "ci" | "add" => Some(Install),
            "test" | "t" => Some(Test),
            "run" | "run-script" => script_class(args.get(1).copied().unwrap_or("")),
            "exec" | "dlx" | "x" => classify_tokens(&args[1..], depth + 1),
            s => script_class(s),
        },
        "cargo" => match first {
            "test" | "nextest" => Some(Test),
            "build" | "b" => Some(Build),
            "check" | "c" | "clippy" => Some(Lint),
            "fmt" => has_flag("--check").then_some(Lint),
            "fetch" => Some(Install),
            _ => None,
        },
        "go" => match first {
            "test" => Some(Test),
            "build" => Some(Build),
            "vet" => Some(Lint),
            "get" | "mod" => Some(Install),
            _ => None,
        },
        "deno" | "dotnet" | "swift" | "mix" => match first {
            "test" => Some(Test),
            "build" | "compile" => Some(Build),
            "lint" | "check" => Some(Lint),
            "restore" | "install" => Some(Install),
            _ => None,
        },
        "python" | "python3" => {
            if rest.contains(&"pytest") || rest.contains(&"unittest") || args.get(1) == Some(&"test") {
                Some(Test)
            } else if rest.contains(&"mypy") {
                Some(Lint)
            } else if rest.contains(&"pip") && rest.contains(&"install") {
                Some(Install)
            } else {
                None
            }
        }
        "uv" | "poetry" | "pipenv" | "bundle" => match first {
            "run" | "exec" if depth < 4 => classify_tokens(&args[1..], depth + 1),
            "install" | "sync" | "add" => Some(Install),
            _ => None,
        },
        "pip" | "pip3" | "composer" => (first == "install").then_some(Install),
        _ => None,
    }
}
