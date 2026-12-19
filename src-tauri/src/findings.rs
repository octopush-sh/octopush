//! Ship-nothing findings (#1238, slice 3b). A mission that ships nothing
//! (Test a ticket, a local review, a spike) ends in a report, not only a
//! transcript: Talk's director calls `submit_findings` with a verdict, its
//! steps, what it didn't check and the ids of the tool calls that prove it.
//! The tool runs nothing. The engine resolves each id against this thread's
//! own `role="tool"` rows and records what it captured (the tool, the
//! command, how it ended, the tail of its output), every text through the
//! secret scanner, with the mission's spend from the ledger. The model picks
//! the evidence; it never writes it.

use crate::db::{Db, MissionFindingsRow, MissionRow};
use crate::error::AppResult;
use crate::providers::LlmTool;
use crate::secret_scan::{self, KnownSecret, TextBlock};
use serde::{Deserialize, Serialize};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub const SUBMIT_FINDINGS_TOOL: &str = "submit_findings";
/// Fired when a report is stored ([`FindingsEvent`]).
pub const FINDINGS_EVENT: &str = "chat://findings";
pub const VERDICTS: &[&str] = &["works", "broken", "partly", "couldnt_test"];
pub const MAX_SUMMARY_CHARS: usize = 2_000;
/// The most `steps`, `not_checked` and `evidence` items one call may carry.
pub const MAX_ITEMS: usize = 20;
/// What a piece of evidence keeps of its result: the last lines, at most.
pub const TAIL_LINES: usize = 40;
/// … and at most this many bytes of them.
pub const TAIL_BYTES: usize = 4 * 1024;

/// The mission a thread's director may report on: the workspace's active
/// mission, when it ships nothing ([`crate::mission::ships_nothing`]). A
/// mission that can't be read gets no tool: there is nothing to file under.
pub fn offered(read: &AppResult<Option<MissionRow>>) -> Option<&MissionRow> {
    match read {
        Ok(Some(m)) if crate::mission::ships_nothing(&m.intent, &m.git_isolation) => Some(m),
        _ => None,
    }
}

pub fn tool_definition() -> LlmTool {
    LlmTool {
        name: SUBMIT_FINDINGS_TOOL.to_string(),
        description: "Report what this mission found. It ships nothing, so this report is its result. \
            Call it once you have tested what you were asked to: give a verdict, a short summary, the \
            steps you took, what you did not check, and the ids of the tool calls in this conversation \
            that prove the verdict (a command's run, a file you read). Octopush records each of those \
            calls as it captured them, so pick the ones that show it; don't restate their output. \
            Calling it again replaces the report."
            .to_string(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "verdict": {
                    "type": "string",
                    "enum": VERDICTS,
                    "description": "works, broken, partly (some of it works), or couldnt_test"
                },
                "summary": {
                    "type": "string",
                    "maxLength": MAX_SUMMARY_CHARS,
                    "description": "What you found, in a few sentences"
                },
                "steps": {
                    "type": "array",
                    "items": { "type": "string" },
                    "maxItems": MAX_ITEMS,
                    "description": "The steps you took, in order"
                },
                "not_checked": {
                    "type": "array",
                    "items": { "type": "string" },
                    "maxItems": MAX_ITEMS,
                    "description": "What you did not check, and why"
                },
                "evidence": {
                    "type": "array",
                    "items": { "type": "string" },
                    "maxItems": MAX_ITEMS,
                    "description": "Ids of tool calls in this conversation that prove the verdict"
                }
            },
            "required": ["verdict", "summary"]
        }),
    }
}

/// A `submit_findings` call's input, checked.
#[derive(Debug, Clone, PartialEq)]
pub struct FindingsInput {
    pub verdict: String,
    pub summary: String,
    pub steps: Vec<String>,
    pub not_checked: Vec<String>,
    pub evidence: Vec<String>,
}

fn string_list(input: &Value, key: &str) -> Result<Vec<String>, String> {
    let items = match input.get(key) {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(format!("`{key}` must be a list of strings")),
    };
    if items.len() > MAX_ITEMS {
        return Err(format!("`{key}` has {} items; at most {MAX_ITEMS}", items.len()));
    }
    items
        .iter()
        .map(|v| v.as_str().map(|s| s.trim().to_string()).ok_or_else(|| format!("`{key}` must be a list of strings")))
        .filter(|s| !matches!(s, Ok(s) if s.is_empty()))
        .collect()
}

/// Check a call's input. The error is the tool's result; nothing is stored.
pub fn parse_input(input: &Value) -> Result<FindingsInput, String> {
    let verdict = input.get("verdict").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if !VERDICTS.contains(&verdict) {
        return Err(format!("`verdict` must be one of {}", VERDICTS.join(", ")));
    }
    let summary = input.get("summary").and_then(Value::as_str).map(str::trim).unwrap_or("");
    if summary.is_empty() {
        return Err("`summary` is required".into());
    }
    let chars = summary.chars().count();
    if chars > MAX_SUMMARY_CHARS {
        return Err(format!("`summary` is {chars} characters; at most {MAX_SUMMARY_CHARS}"));
    }
    let mut evidence: Vec<String> = Vec::new();
    for id in string_list(input, "evidence")? {
        if !evidence.contains(&id) {
            evidence.push(id);
        }
    }
    Ok(FindingsInput {
        verdict: verdict.to_string(),
        summary: summary.to_string(),
        steps: string_list(input, "steps")?,
        not_checked: string_list(input, "not_checked")?,
        evidence,
    })
}

/// One tool call, as the engine captured it on its row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub call_id: String,
    pub tool: String,
    /// The command, for `run_command`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// `ok` · `failed` · `denied`, when the row recorded it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    /// The last [`TAIL_LINES`] lines or [`TAIL_BYTES`] of its result.
    pub output: String,
}

/// The end of a result: its last [`TAIL_LINES`] lines, cut to its last
/// [`TAIL_BYTES`] on a character boundary.
pub fn tail(text: &str) -> String {
    let text = text.trim_end_matches('\n');
    let lines: Vec<&str> = text.split('\n').collect();
    let kept = lines[lines.len().saturating_sub(TAIL_LINES)..].join("\n");
    if kept.len() <= TAIL_BYTES {
        return kept;
    }
    let mut at = kept.len() - TAIL_BYTES;
    while !kept.is_char_boundary(at) {
        at += 1;
    }
    kept[at..].to_string()
}

/// Resolve evidence ids against a thread's stored tool rows (JSON, as
/// written by `chat_engine::tool_row`). An id that isn't one of them fails
/// the whole call: the error lists every such id. Each `output` is the whole
/// result: [`submit`] scrubs it before it [`tail`]s it, so a key whose header
/// is above the cut is still found.
pub fn resolve_evidence(ids: &[String], rows: &[String]) -> Result<Vec<Evidence>, Vec<String>> {
    let parsed: Vec<Value> = rows.iter().filter_map(|r| serde_json::from_str::<Value>(r).ok()).collect();
    let mut found = Vec::new();
    let mut unknown = Vec::new();
    for id in ids {
        // A call's last row wins (a sub-agent's report is rewritten in place).
        match parsed.iter().rev().find(|v| v.get("callId").and_then(Value::as_str) == Some(id.as_str())) {
            Some(row) => {
                let tool = row.get("toolName").and_then(Value::as_str).unwrap_or("unknown").to_string();
                let command = match tool.as_str() {
                    "run_command" => row.pointer("/toolInput/command").and_then(Value::as_str).map(str::to_string),
                    _ => None,
                };
                found.push(Evidence {
                    call_id: id.clone(),
                    command,
                    outcome: row.get("outcome").and_then(Value::as_str).map(str::to_string),
                    exit_code: row.get("exitCode").and_then(Value::as_i64),
                    output: row.get("result").and_then(Value::as_str).unwrap_or("").to_string(),
                    tool,
                });
            }
            None => unknown.push(id.clone()),
        }
    }
    if unknown.is_empty() {
        Ok(found)
    } else {
        Err(unknown)
    }
}

/// A private key's closing line (`-----END RSA PRIVATE KEY-----`).
static KEY_END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----").unwrap());

/// A line of base64 key material, alone on its line.
fn is_key_material(line: &str) -> bool {
    let t = line.trim();
    !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
}

/// `text` with every private key withheld as one [`secret_scan::REDACTED`]
/// line. The scanner flags a key by its header alone, so redacting only that
/// line would keep the body: a header the scanner would flag (its key
/// material inline or on the next line) is withheld through its END line, or
/// to the end of the text when there is none. A key whose header isn't in the
/// text (output that starts mid-key) loses the material above its END line.
fn withhold_key_blocks(text: &str) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(h) = secret_scan::PEM_HEADER.find(line) {
            let inline = secret_scan::PEM_INLINE_BODY.is_match(line);
            let next = lines.get(i + 1).is_some_and(|l| secret_scan::PEM_BODY_LINE.is_match(l));
            if inline || next {
                i = if KEY_END.is_match(&line[h.end()..]) {
                    i + 1
                } else {
                    lines[i + 1..].iter().position(|l| KEY_END.is_match(l)).map_or(lines.len(), |p| i + p + 2)
                };
                out.push(secret_scan::REDACTED);
                continue;
            }
        }
        if KEY_END.is_match(line) && !secret_scan::PEM_HEADER.is_match(line) {
            // The line right above END may be short (a key's last line);
            // the lines above it are full width.
            let mut popped = 0;
            while out.last().is_some_and(|l| is_key_material(l) && (popped == 0 || l.trim().len() >= 40)) {
                out.pop();
                popped += 1;
            }
            if popped > 0 {
                out.push(secret_scan::REDACTED);
                i += 1;
                continue;
            }
        }
        out.push(line);
        i += 1;
    }
    out.join("\n")
}

/// Remove secrets from `texts` before they are stored. Every line goes
/// through `redact_line`; then the guard's scanner (`text_files`,
/// `scan_collected`) reads them all, and a line it still flags is redacted
/// again or, when the redactor finds nothing on it, withheld whole. A private
/// key is withheld whole, header to END ([`withhold_key_blocks`]). Repeats
/// until the scanner finds nothing (its report is capped per scan).
pub fn scrub(texts: &mut [String], known: &[KnownSecret]) {
    // Each pass replaces at least one flagged line with a bare marker the
    // scanner can't flag again, so this ends; the bound is a backstop.
    let max_passes = texts.iter().map(|t| t.split('\n').count()).sum::<usize>() + 1;
    scrub_within(texts, known, max_passes);
}

fn scan_texts(texts: &[String], known: &[KnownSecret]) -> secret_scan::ScanReport {
    let blocks = texts
        .iter()
        .enumerate()
        .map(|(i, t)| TextBlock { label: i.to_string(), text: t.clone(), first_line: None, whole_file: false })
        .collect();
    secret_scan::scan_collected(&secret_scan::text_files(blocks), known)
}

/// [`scrub`] with at most `max_passes` passes. It fails closed: if the
/// scanner still flags a text when the passes run out, that text is withheld
/// whole, and every text is when a finding can't be placed or the report
/// was capped.
fn scrub_within(texts: &mut [String], known: &[KnownSecret], max_passes: usize) {
    for t in texts.iter_mut() {
        *t = t.split('\n').map(|l| secret_scan::redact_line(l, known)).collect::<Vec<_>>().join("\n");
    }
    for _ in 0..max_passes {
        texts.iter_mut().for_each(|t| *t = withhold_key_blocks(t));
        let report = scan_texts(texts, known);
        if report.findings.is_empty() {
            return;
        }
        for f in report.findings {
            let Some(text) = f.file.parse::<usize>().ok().and_then(|i| texts.get_mut(i)) else { continue };
            let Some(line) = f.line.map(|l| l as usize) else {
                *text = secret_scan::REDACTED.to_string();
                continue;
            };
            let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
            if let Some(l) = lines.get_mut(line.saturating_sub(1)) {
                let redacted = secret_scan::redact_line(l, known);
                *l = if redacted == *l { secret_scan::REDACTED.to_string() } else { redacted };
            }
            *text = lines.join("\n");
        }
    }
    // Out of passes: nothing the scanner still flags reaches the table.
    let report = scan_texts(texts, known);
    if report.total > report.findings.len() {
        texts.iter_mut().for_each(|t| *t = secret_scan::REDACTED.to_string());
        return;
    }
    for f in report.findings {
        match f.file.parse::<usize>().ok().filter(|i| *i < texts.len()) {
            Some(i) => texts[i] = secret_scan::REDACTED.to_string(),
            None => texts.iter_mut().for_each(|t| *t = secret_scan::REDACTED.to_string()),
        }
    }
}

/// A stored report, as the frontend reads it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub id: String,
    pub mission_id: String,
    pub workspace_id: String,
    pub thread_id: String,
    pub verdict: String,
    pub summary: String,
    pub steps: Vec<String>,
    pub not_checked: Vec<String>,
    pub evidence: Vec<Evidence>,
    /// The mission's priced spend; `None` when all of it was unpriced.
    pub cost_usd: Option<f64>,
    /// The models the ledger couldn't price, by name.
    pub unpriced: Vec<String>,
    pub created_at: String,
}

/// `get_mission_findings`: the newest report and how many came before it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionFindings {
    pub report: Report,
    pub earlier: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingsEvent {
    pub mission_id: String,
    pub workspace_id: String,
    pub thread_id: String,
    pub findings_id: String,
    pub verdict: String,
}

fn list(json: &str) -> Vec<String> {
    serde_json::from_str(json).unwrap_or_default()
}

impl From<MissionFindingsRow> for Report {
    fn from(r: MissionFindingsRow) -> Self {
        Report {
            steps: list(&r.steps_json),
            not_checked: list(&r.not_checked_json),
            evidence: serde_json::from_str(&r.evidence_json).unwrap_or_default(),
            unpriced: list(&r.unpriced_json),
            id: r.id,
            mission_id: r.mission_id,
            workspace_id: r.workspace_id,
            thread_id: r.thread_id,
            verdict: r.verdict,
            summary: r.summary,
            cost_usd: r.cost_usd,
            created_at: r.created_at,
        }
    }
}

/// The newest report for a mission, if it has one.
pub fn latest(db: &Db, mission_id: &str) -> AppResult<Option<MissionFindings>> {
    Ok(db.latest_mission_findings(mission_id)?.map(|(row, earlier)| MissionFindings { report: row.into(), earlier }))
}

/// Run a `submit_findings` call: check it, resolve its evidence in this
/// thread, scrub every text, price the mission and store the report. `Err`
/// is the tool's failure result, with nothing stored.
pub fn submit(
    db: &Db,
    known: &[KnownSecret],
    mission_id: &str,
    workspace_id: &str,
    thread_id: &str,
    input: &Value,
) -> Result<MissionFindingsRow, String> {
    let input = parse_input(input)?;
    let rows = db.list_chat_tool_rows(thread_id).map_err(|e| format!("Couldn't read this conversation's tool calls: {e}"))?;
    let mut evidence = resolve_evidence(&input.evidence, &rows).map_err(|bad| {
        format!(
            "Nothing was stored. {}: {}. Use the ids of tool calls made in this conversation.",
            if bad.len() == 1 { "Not a tool call in this conversation" } else { "Not tool calls in this conversation" },
            bad.join(", ")
        )
    })?;

    // Every text the report keeps, in one list, scrubbed together.
    let mut texts: Vec<String> = vec![input.summary];
    texts.extend(input.steps.iter().cloned());
    texts.extend(input.not_checked.iter().cloned());
    for e in &evidence {
        texts.push(e.command.clone().unwrap_or_default());
        texts.push(e.output.clone());
    }
    scrub(&mut texts, known);
    let mut texts = texts.into_iter();
    let summary = texts.next().unwrap_or_default();
    let steps: Vec<String> = texts.by_ref().take(input.steps.len()).collect();
    let not_checked: Vec<String> = texts.by_ref().take(input.not_checked.len()).collect();
    for e in evidence.iter_mut() {
        let command = texts.next().unwrap_or_default();
        e.command = e.command.as_ref().map(|_| command);
        // Cut only once scrubbed: the scanner read the whole result.
        e.output = tail(&texts.next().unwrap_or_default());
    }

    let (cost, priced, unpriced) =
        db.mission_spend_so_far(mission_id).map_err(|e| format!("Couldn't read the mission's spend: {e}"))?;
    let cost_usd = (priced > 0 || unpriced.is_empty()).then_some(cost);

    let row = MissionFindingsRow {
        id: uuid::Uuid::new_v4().to_string(),
        mission_id: mission_id.to_string(),
        workspace_id: workspace_id.to_string(),
        thread_id: thread_id.to_string(),
        verdict: input.verdict,
        summary,
        steps_json: to_json(&steps),
        not_checked_json: to_json(&not_checked),
        evidence_json: to_json(&evidence),
        cost_usd,
        unpriced_json: to_json(&unpriced),
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    db.insert_mission_findings(&row).map_err(|e| format!("Couldn't store the findings: {e}"))?;
    Ok(row)
}

/// A report's list as stored (lists of strings and plain structs always serialize).
fn to_json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "[]".into())
}

/// The tool's result once stored: what the director reads back.
pub fn stored_message(row: &MissionFindingsRow, earlier: i64) -> String {
    let n = serde_json::from_str::<Vec<Value>>(&row.evidence_json).map(|v| v.len()).unwrap_or(0);
    let pieces = if n == 1 { "1 piece of evidence".to_string() } else { format!("{n} pieces of evidence") };
    let kept = match earlier {
        0 => String::new(),
        1 => " The earlier report is kept.".to_string(),
        k => format!(" The {k} earlier reports are kept."),
    };
    format!("Stored the findings ({}, {pieces}). This is the mission's report now.{kept}", row.verdict)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::NamedTempFile;

    fn db() -> (NamedTempFile, Db) {
        let tmp = NamedTempFile::new().unwrap();
        let db = Db::open(tmp.path()).unwrap();
        (tmp, db)
    }

    /// A project, a workspace with a mission of `intent`, and a thread.
    fn seed(db: &Db, intent: &str, git: &str) -> (MissionRow, String) {
        db.insert_project("p1", "P", "/tmp/octo-findings-p1").unwrap();
        db.insert_workspace("w1", "p1", "ws", "", "b1", None, "", None).unwrap();
        let ws = db.get_workspace("w1").unwrap().unwrap();
        let m = crate::mission::ensure_for_workspace(db, &ws, intent, git).unwrap();
        let thread = db.create_chat_thread("w1", "t").unwrap();
        (m, thread.id)
    }

    fn tool(db: &Db, thread: &str, row: Value) {
        db.insert_chat_message("w1", thread, "tool", &row.to_string(), None, None, None, None).unwrap();
    }

    #[test]
    fn the_tool_is_offered_for_a_test_mission_and_not_for_a_build_mission() {
        let (_f, d) = db();
        let (test, _) = seed(&d, "test", "ephemeral");
        assert_eq!(offered(&Ok(Some(test.clone()))).map(|m| m.id.as_str()), Some(test.id.as_str()));
        let build = MissionRow { intent: "build".into(), git_isolation: "worktree".into(), ..test.clone() };
        assert!(offered(&Ok(Some(build))).is_none());
        let readonly = MissionRow { intent: "review".into(), git_isolation: "readonly".into(), ..test };
        assert!(offered(&Ok(Some(readonly))).is_none(), "a read-only mission is Plan only, not ship-nothing");
        assert!(offered(&Ok(None)).is_none());
        assert!(offered(&Err(crate::error::AppError::Other("locked".into()))).is_none());
        assert_eq!(tool_definition().name, SUBMIT_FINDINGS_TOOL);
        // Every mode runs it: it runs nothing.
        assert_eq!(crate::permissions::classify(SUBMIT_FINDINGS_TOOL), crate::permissions::Class::Meta);
    }

    #[test]
    fn the_input_is_checked_against_its_limits() {
        assert!(parse_input(&json!({ "verdict": "fine", "summary": "x" })).unwrap_err().contains("verdict"));
        assert!(parse_input(&json!({ "verdict": "works" })).unwrap_err().contains("summary"));
        let long = "a".repeat(MAX_SUMMARY_CHARS + 1);
        assert!(parse_input(&json!({ "verdict": "works", "summary": long })).unwrap_err().contains("2000"));
        let many: Vec<String> = (0..=MAX_ITEMS).map(|i| format!("s{i}")).collect();
        for key in ["steps", "not_checked", "evidence"] {
            let err = parse_input(&json!({ "verdict": "works", "summary": "x", key: many })).unwrap_err();
            assert!(err.contains(key) && err.contains("at most 20"), "{err}");
        }
        assert!(parse_input(&json!({ "verdict": "works", "summary": "x", "steps": [1] })).is_err());
        let ok = parse_input(&json!({ "verdict": "couldnt_test", "summary": " x ", "evidence": ["a", "a", "b"] })).unwrap();
        assert_eq!((ok.summary.as_str(), ok.evidence), ("x", vec!["a".to_string(), "b".to_string()]));
    }

    #[test]
    fn evidence_resolves_and_an_unknown_id_is_refused_with_nothing_stored() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        let output: String = (1..=60).map(|i| format!("line {i}\n")).collect();
        tool(&d, &thread, json!({ "callId": "c1", "toolName": "run_command", "toolInput": { "command": "cargo test" },
            "result": output, "ok": false, "outcome": "failed", "exitCode": 101 }));
        tool(&d, &thread, json!({ "callId": "c2", "toolName": "read_file", "toolInput": { "path": "a.rs" }, "result": "fn main() {}" }));
        // Another thread's call is not this thread's evidence.
        let other = d.create_chat_thread("w1", "other").unwrap();
        tool(&d, &other.id, json!({ "callId": "c9", "toolName": "read_file", "result": "elsewhere" }));

        let input = json!({ "verdict": "broken", "summary": "Tests fail.", "evidence": ["c1", "c2"] });
        let row = submit(&d, &[], &m.id, "w1", &thread, &input).unwrap();
        let report = latest(&d, &m.id).unwrap().unwrap().report;
        assert_eq!(report.id, row.id);
        let c1 = &report.evidence[0];
        assert_eq!((c1.tool.as_str(), c1.command.as_deref()), ("run_command", Some("cargo test")));
        assert_eq!((c1.outcome.as_deref(), c1.exit_code), (Some("failed"), Some(101)));
        assert_eq!(c1.output.lines().count(), TAIL_LINES);
        assert!(c1.output.starts_with("line 21") && c1.output.ends_with("line 60"), "{}", c1.output);
        let c2 = &report.evidence[1];
        assert_eq!((c2.tool.as_str(), c2.command.as_deref(), c2.output.as_str()), ("read_file", None, "fn main() {}"));

        let bad = json!({ "verdict": "works", "summary": "x", "evidence": ["c1", "nope", "c9"] });
        let err = submit(&d, &[], &m.id, "w1", &thread, &bad).unwrap_err();
        assert!(err.contains("nope, c9") && !err.contains("c1,"), "{err}");
        let kept = latest(&d, &m.id).unwrap().unwrap();
        assert_eq!((kept.report.id, kept.earlier), (row.id, 0), "nothing was stored");
    }

    #[test]
    fn a_long_line_keeps_its_last_4_kb() {
        let out = tail(&format!("{}é", "x".repeat(10_000)));
        assert!(out.len() <= TAIL_BYTES && out.ends_with('é'));
    }

    #[test]
    fn a_fake_token_in_a_commands_output_is_stored_redacted() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        let token = ["gh", "p_"].concat() + "q7Rk2LmX9vTz4NcWb8YpHd3FsJ6gUe1Ao5Ki";
        let mine = ["sk-", "ant-", "api03-"].concat() + "Zx8Qw3Er7Ty2Ui6Op1As5Df9Gh4Jk0LmNbVcXz";
        tool(&d, &thread, json!({ "callId": "c1", "toolName": "run_command",
            "toolInput": { "command": format!("curl -H 'Authorization: Bearer {token}' api") },
            "result": format!("ok\nGITHUB_TOKEN={token}\nusing {mine}\ndone"), "outcome": "ok", "exitCode": 0 }));
        let known = [KnownSecret::new("your Anthropic API key", mine.clone())];
        let input = json!({ "verdict": "works", "summary": format!("It works with {token}"), "evidence": ["c1"] });
        let row = submit(&d, &known, &m.id, "w1", &thread, &input).unwrap();
        for stored in [&row.summary, &row.evidence_json] {
            assert!(!stored.contains(&token) && !stored.contains(&mine), "{stored}");
            assert!(stored.contains(secret_scan::REDACTED), "{stored}");
        }
        let e = &latest(&d, &m.id).unwrap().unwrap().report.evidence[0];
        assert!(e.output.starts_with("ok\n") && e.output.ends_with("\ndone"), "the other lines stay: {}", e.output);
    }

    #[test]
    fn scrub_withholds_what_the_scanner_still_flags_when_its_passes_run_out() {
        // A key block: `redact_line` leaves its header, the scanner flags it.
        let header = ["-----BEGIN RSA ", "PRIVATE KEY-----"].concat();
        let body = "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun";
        let key = format!("found\n{header}\n{body}\n-----END RSA PRIVATE KEY-----");
        let fresh = || vec!["clean summary".to_string(), key.clone()];
        assert!(!scan_texts(&fresh(), &[]).findings.is_empty(), "the scanner flags the key block");

        // No passes at all: the flagged text is withheld whole, the clean one stays.
        let mut texts = fresh();
        scrub_within(&mut texts, &[], 0);
        assert_eq!(texts, vec!["clean summary".to_string(), secret_scan::REDACTED.to_string()]);

        // The full bound withholds the whole key block and keeps the rest.
        let mut texts = fresh();
        scrub(&mut texts, &[]);
        assert!(!texts[1].contains(&header) && !texts[1].contains(body), "{}", texts[1]);
        assert_eq!(texts[1], format!("found\n{}", secret_scan::REDACTED));
        assert!(scan_texts(&texts, &[]).findings.is_empty());
    }

    #[test]
    fn a_key_block_is_withheld_from_its_header_to_its_end() {
        let header = ["-----BEGIN ", "PRIVATE KEY-----"].concat();
        let end = "-----END PRIVATE KEY-----";
        let body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
        let r = secret_scan::REDACTED;
        // Header, body and END become one marker; the lines around stay.
        let text = format!("before\n{header}\n{body}\n{body}\nKw==\n{end}\nafter");
        assert_eq!(withhold_key_blocks(&text), format!("before\n{r}\nafter"));
        // No END line: withheld to the end of the text.
        assert_eq!(withhold_key_blocks(&format!("before\n{header}\n{body}\n{body}")), format!("before\n{r}"));
        // Output that starts mid-key: the material above END goes.
        assert_eq!(withhold_key_blocks(&format!("ok\n{body}\n{body}\nKw==\n{end}\ndone")), format!("ok\n{r}\ndone"));
        // A header with no key material (code that names it) is left alone.
        let code = format!("if line.contains(\"{header}\") {{\n    return true;\n}}");
        assert_eq!(withhold_key_blocks(&code), code);
    }

    #[test]
    fn a_key_whose_header_is_above_the_tail_is_not_stored() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        let header = ["-----BEGIN RSA ", "PRIVATE KEY-----"].concat();
        // 50 body lines: the header falls outside the kept 40.
        let body: Vec<String> = (0..50).map(|i| format!("{i:02}{}", "QmFzZTY0S2V5TWF0ZXJpYWw".repeat(3))).collect();
        let output = format!("$ cat id_rsa\n{header}\n{}\n-----END RSA PRIVATE KEY-----\nexit 0", body.join("\n"));
        tool(&d, &thread, json!({ "callId": "c1", "toolName": "run_command", "toolInput": { "command": "cat id_rsa" },
            "result": output, "outcome": "ok", "exitCode": 0 }));
        let input = json!({ "verdict": "works", "summary": "x", "evidence": ["c1"] });
        let row = submit(&d, &[], &m.id, "w1", &thread, &input).unwrap();
        for line in &body {
            assert!(!row.evidence_json.contains(line.as_str()), "{}", row.evidence_json);
        }
        let e = &latest(&d, &m.id).unwrap().unwrap().report.evidence[0];
        assert_eq!(e.output, format!("$ cat id_rsa\n{}\nexit 0", secret_scan::REDACTED));
    }

    #[test]
    fn the_cost_names_an_unpriced_model() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        let ev = |model: &str, cost: f64| crate::token_engine::TokenEvent {
            id: None,
            session_id: "w1".into(),
            timestamp: "2026-12-19T10:00:00+00:00".into(),
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            model: model.into(),
            cost_usd: cost,
        };
        let input = json!({ "verdict": "works", "summary": "x" });
        // Only unpriced spend: no dollar figure, the model named.
        d.record_token_spend_with_basis(&ev("mystery-model-9", 0.0), "talk", None, None, "unpriced", None).unwrap();
        let only = submit(&d, &[], &m.id, "w1", &thread, &input).unwrap();
        assert_eq!(only.cost_usd, None, "never shown as $0");
        assert_eq!(list(&only.unpriced_json), vec!["mystery-model-9".to_string()]);
        // With priced spend too: its cost, and the unpriced model still named.
        d.record_token_spend_with_basis(&ev("claude-opus-5-5", 0.25), "talk", None, None, "computed", None).unwrap();
        let mixed = Report::from(submit(&d, &[], &m.id, "w1", &thread, &input).unwrap());
        assert!((mixed.cost_usd.unwrap() - 0.25).abs() < 1e-9);
        assert_eq!(mixed.unpriced, vec!["mystery-model-9".to_string()]);
    }

    #[test]
    fn the_newest_report_wins() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        assert!(latest(&d, &m.id).unwrap().is_none());
        submit(&d, &[], &m.id, "w1", &thread, &json!({ "verdict": "broken", "summary": "first" })).unwrap();
        let second = submit(&d, &[], &m.id, "w1", &thread, &json!({ "verdict": "works", "summary": "second" })).unwrap();
        let now = latest(&d, &m.id).unwrap().unwrap();
        assert_eq!((now.report.id.as_str(), now.report.verdict.as_str(), now.earlier), (second.id.as_str(), "works", 1));
        assert!(stored_message(&second, 1).contains("The earlier report is kept."));
    }

    #[test]
    fn reports_survive_archiving_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let tmp = NamedTempFile::new().unwrap();
        let d = parking_lot::Mutex::new(Db::open(tmp.path()).unwrap());
        let (m, thread) = {
            let db = d.lock();
            db.insert_project("p1", "P", &dir.path().to_string_lossy()).unwrap();
            db.insert_workspace("w1", "p1", "ws", "", "b1", None, "", None).unwrap();
            let ws = db.get_workspace("w1").unwrap().unwrap();
            let m = crate::mission::ensure_for_workspace(&db, &ws, "test", "ephemeral").unwrap();
            (m, db.create_chat_thread("w1", "t").unwrap().id)
        };
        let row = submit(&d.lock(), &[], &m.id, "w1", &thread, &json!({ "verdict": "partly", "summary": "x" })).unwrap();
        let procs = std::sync::Arc::new(crate::talk_procs::TalkProcs::new());
        crate::commands::archive_workspace_with(&d, &procs, "w1").unwrap();
        let db = d.lock();
        assert_eq!(db.get_workspace("w1").unwrap().unwrap().status, "archived");
        assert_eq!(latest(&db, &m.id).unwrap().unwrap().report.id, row.id);
    }
}
