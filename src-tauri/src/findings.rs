//! A mission's findings (#1238, slice 3b). A mission that doesn't deliver
//! code (Test a ticket, a review, a spike, a perf audit) ends in a report, not
//! only a transcript: Talk's director calls `submit_findings` with a verdict, its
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
use std::borrow::Cow;
use std::ops::Deref;
use std::sync::LazyLock;

pub const SUBMIT_FINDINGS_TOOL: &str = "submit_findings";
/// Fired when a report is stored ([`FindingsEvent`]).
pub const FINDINGS_EVENT: &str = "chat://findings";
pub const VERDICTS: &[&str] = &["works", "broken", "partly", "couldnt_test"];
pub const MAX_SUMMARY_CHARS: usize = 2_000;
/// The most `steps`, `not_checked` and `evidence` items one call may carry.
pub const MAX_ITEMS: usize = 20;
/// The longest one `steps` or `not_checked` item may be, in characters.
pub const MAX_ITEM_CHARS: usize = 500;
/// What a piece of evidence keeps of its command: its first characters.
pub const MAX_COMMAND_CHARS: usize = 1_000;
/// What a piece of evidence keeps of its result: the last lines, at most.
pub const TAIL_LINES: usize = 40;
/// … and at most this many bytes of them.
pub const TAIL_BYTES: usize = 4 * 1024;

/// The mission a thread's director may report on: the workspace's active
/// mission, when it ends in a report ([`crate::mission::reports_findings`]).
/// A mission that can't be read gets no tool: there is nothing to file under.
pub fn offered(read: &AppResult<Option<MissionRow>>) -> Option<&MissionRow> {
    match read {
        Ok(Some(m)) if crate::mission::reports_findings(&m.intent, &m.git_isolation) => Some(m),
        _ => None,
    }
}

pub fn tool_definition() -> LlmTool {
    LlmTool {
        name: SUBMIT_FINDINGS_TOOL.to_string(),
        description: "Report what this mission found: the report is its result. \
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
                    "items": { "type": "string", "maxLength": MAX_ITEM_CHARS },
                    "maxItems": MAX_ITEMS,
                    "description": "The steps you took, in order"
                },
                "not_checked": {
                    "type": "array",
                    "items": { "type": "string", "maxLength": MAX_ITEM_CHARS },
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

/// `input[key]` as a list of non-empty strings, each at most `max_chars`
/// characters when given.
fn string_list(input: &Value, key: &str, max_chars: Option<usize>) -> Result<Vec<String>, String> {
    let items = match input.get(key) {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(format!("`{key}` must be a list of strings")),
    };
    if items.len() > MAX_ITEMS {
        return Err(format!("`{key}` has {} items; at most {MAX_ITEMS}", items.len()));
    }
    let mut out = Vec::with_capacity(items.len());
    for (i, v) in items.iter().enumerate() {
        let s = v.as_str().map(str::trim).ok_or_else(|| format!("`{key}` must be a list of strings"))?;
        let chars = s.chars().count();
        if let Some(max) = max_chars.filter(|max| chars > *max) {
            return Err(format!("`{key}` item {} is {chars} characters; at most {max}", i + 1));
        }
        if !s.is_empty() {
            out.push(s.to_string());
        }
    }
    Ok(out)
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
    for id in string_list(input, "evidence", None)? {
        if !evidence.contains(&id) {
            evidence.push(id);
        }
    }
    Ok(FindingsInput {
        verdict: verdict.to_string(),
        summary: summary.to_string(),
        steps: string_list(input, "steps", Some(MAX_ITEM_CHARS))?,
        not_checked: string_list(input, "not_checked", Some(MAX_ITEM_CHARS))?,
        evidence,
    })
}

/// One tool call, as the engine captured it on its row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub call_id: String,
    pub tool: String,
    /// The command, for `run_command`: its first [`MAX_COMMAND_CHARS`]
    /// characters ([`head`]).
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

/// The start of `text`: its first `max` characters, and `…` when it was cut.
pub fn head(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text.to_string(),
    }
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

/// A private key's header ([`secret_scan::PEM_HEADER`]), its spaces written
/// as `+` too (form encoding).
pub(crate) static KEY_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-----BEGIN[ +](?:[A-Z0-9]+[ +])*PRIVATE[ +]KEY(?:[ +]BLOCK)?-----").unwrap());
/// A private key's closing line (`-----END RSA PRIVATE KEY-----`), anywhere
/// on its line, its spaces written as `+` too.
static KEY_END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-----END[ +](?:[A-Z0-9]+[ +])*PRIVATE[ +]KEY(?:[ +]BLOCK)?-----").unwrap());

/// One layer of what a tool or a quote puts before a line's content:
/// `read_file`'s and `cat -n`'s number and tab, `grep -n`'s `path:N:` and
/// `N:` (and its context lines' `path-N-` and `N-`), the `>` of a quote, a
/// diff's `+`, `-` or space, indentation (a YAML block's too), and the quote
/// or `+` of a string split across lines, that quote escaped too (`\"` in
/// JSON inside JSON). Base64 holds no tab, `:`, `-`, `>`, space, backslash or
/// quote, so a line of key material loses at most a leading `+`, itself
/// base64.
static LINE_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^(?:\s*\d+\t|[^:\n]*:\d+:|\d+[:-]|[^:\n]*?-\d+-|>+|\\+["']|[-+"']|\s+)"#).unwrap()
});
/// An armor header (`Version: GnuPG v2`, `Comment: …`; `Version:+GnuPG` in
/// form encoding).
static ARMOR_HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9-]*:[ +]").unwrap());
/// The most [`LINE_PREFIX`] layers read off one line (`a.diff:12:+> …`).
const PREFIX_LAYERS: usize = 16;
/// A full line of key material: at least this many base64 characters.
pub(crate) const KEY_LINE_MIN: usize = 40;
/// How many lines below a header its key material may start, past blank
/// lines and armor headers (a PGP key's blank line and `Version:` line).
const KEY_LOOKAHEAD: usize = 4;

/// `line` without the prefixes [`LINE_PREFIX`] knows, layer by layer, and
/// without its trailing space.
fn line_content(line: &str) -> &str {
    let mut rest = line;
    for _ in 0..PREFIX_LAYERS {
        match LINE_PREFIX.find(rest) {
            Some(m) if !m.is_empty() => rest = &rest[m.end()..],
            _ => break,
        }
    }
    rest.trim_end()
}

fn is_base64(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=')
}

/// A full line of key material, or an encrypted key's `Proc-Type:` header:
/// past its prefix, the line starts or ends with [`KEY_LINE_MIN`] or more
/// base64 characters. The run at its end also finds a key behind a prefix
/// [`LINE_PREFIX`] doesn't know (`web-1  | MIIEv…`).
fn is_key_line(line: &str) -> bool {
    let c = line_content(line);
    let lead = c.chars().take_while(|c| is_base64(*c)).count();
    let end = c.trim_end_matches(['"', '\'', ',', ';']).chars().rev().take_while(|c| is_base64(*c)).count();
    c.starts_with("Proc-Type:") || lead >= KEY_LINE_MIN || end >= KEY_LINE_MIN
}

/// A key's last line, which may be short: past its prefix, base64 alone.
fn is_key_tail(line: &str) -> bool {
    let c = line_content(line);
    !c.is_empty() && c.chars().all(is_base64)
}

/// Whether the header that is `own[..end]` opens a key rather than naming
/// one (code, prose). `own` runs on from the header to the end of its line
/// or to the next header there; `below` holds the lines after its line, and
/// is empty when another header follows it on that line. Key material
/// follows the header in `own` (`…-----\nMIIEv…` in JSON or YAML, or after
/// a space), or on the first line of `below` that isn't blank or an armor
/// header, within [`KEY_LOOKAHEAD`]. All of them are read through
/// [`header_view`], so a line break or a character escaped in a string
/// counts as itself. The `\n` rule ([`secret_scan::PEM_INLINE_BODY`]) still
/// reads a `\n` that reader leaves as written once its passes run out (a
/// JSON string URL-encoded three times, `%25255Cn`).
fn opens_key(own: &str, end: usize, below: &[&str]) -> bool {
    if secret_scan::PEM_INLINE_BODY.is_match(own) || is_key_line(&own[end..]) {
        return true;
    }
    for line in below.iter().take(KEY_LOOKAHEAD) {
        if is_key_line(line) {
            return true;
        }
        let c = line_content(line);
        if !(c.is_empty() || ARMOR_HEADER.is_match(c)) {
            return false;
        }
    }
    false
}

/// Whether a header on `line` opens a key ([`opens_key`]), `below` the lines
/// after it: from the first one that does, `Some(true)` when every header
/// on `line` has its own END after it there, `Some(false)` when one doesn't.
/// Paired so, a key that ends on `line` doesn't hide one after it that runs
/// on below, and a key cut on `line` doesn't take the END of a key after it
/// (an example key, or a whole one) as its own. A bare header after a whole
/// key on `line` withholds the lines below to the next END too. Every header
/// on the line is read, so one that only names a key (an example value
/// before a real key, as `docker inspect` prints every variable on one line)
/// doesn't hide the key after it. The line and the lines below are read
/// through [`secret_scan::unescaped`], so a key whose line breaks a string
/// escaped (`\n`, `\\n`, `\r\n`, `\u000a`, `%0A`, `&#10;`) reads as lines, and
/// its escaped `+`, `/` and `=` as base64; a line below that is key material
/// as written is read as written. A value folded inside its first line of
/// key material leaves a short base64 fragment at the end of `line`: the
/// next line's start continues it. Each header reads its line only up to
/// the next header there, and only the line's last header reads the lines
/// below, so a line full of headers is still read in linear time.
fn header_view(line: &str, below: &[&str]) -> Option<bool> {
    if !line.contains("BEGIN") {
        return None;
    }
    let view = secret_scan::unescaped(line);
    let headers: Vec<regex::Match> = KEY_HEADER.find_iter(&view).collect();
    if headers.is_empty() {
        return None;
    }
    let below_view: Vec<Cow<str>> = below
        .iter()
        .take(KEY_LOOKAHEAD)
        .map(|&l| if is_key_line(l) { Cow::Borrowed(l) } else { secret_scan::unescaped(l) })
        .collect();
    let mut rest = below_view.iter().flat_map(|l| l.split('\n')).peekable();
    let folded: String;
    let mut run: Vec<&str> = view.split('\n').collect();
    let last = run.len() - 1;
    if last > 0 && !run[last].is_empty() && run[last].chars().all(is_base64) {
        if let Some(next) = rest.next_if(|n| n.starts_with(is_base64)) {
            folded = [run[last], next].concat();
            run[last] = &folded;
        }
    }
    run.extend(rest);
    // `k`: the line of `run` the header is on, counted on from the last
    // header, so the line is walked once.
    let (mut k, mut seen) = (0, 0);
    let mut first = None;
    for (n, h) in headers.iter().enumerate() {
        k += view[seen..h.start()].bytes().filter(|b| *b == b'\n').count();
        seen = h.start();
        let next = headers.get(n + 1).map(|m| m.start()).filter(|&s| !view[h.end()..s].contains('\n'));
        let own_end = next.unwrap_or_else(|| view[h.end()..].find('\n').map_or(view.len(), |p| h.end() + p));
        let below_own: &[&str] = if next.is_some() { &[] } else { &run[k + 1..] };
        if opens_key(&view[h.start()..own_end], h.len(), below_own) {
            first = Some(h.start());
            break;
        }
    }
    let first = first?;
    let mut ends = KEY_END.find_iter(&view[first..]).map(|m| first + m.start()).peekable();
    let mut open = 0usize;
    for h in headers.iter().filter(|h| h.start() >= first) {
        while ends.next_if(|&e| e < h.start()).is_some() {
            open = open.saturating_sub(1);
        }
        open += 1;
    }
    Some(open.saturating_sub(ends.count()) == 0)
}

/// A line holding a key's END, read through [`secret_scan::unescaped`].
fn is_key_end(line: &str) -> bool {
    line.contains("END") && KEY_END.is_match(&secret_scan::unescaped(line))
}

/// A line with a key's header, read as [`is_key_end`] reads an END.
fn is_key_header(line: &str) -> bool {
    line.contains("BEGIN") && KEY_HEADER.is_match(&secret_scan::unescaped(line))
}

/// `text` with every private key withheld as one [`secret_scan::REDACTED`]
/// line. The scanner flags a key by its header alone, and only with nothing
/// but space or a quote before its key material, so this doesn't lean on it.
/// Lines are read past the prefixes tools and quotes put on them
/// ([`line_content`]: `read_file`'s numbers, `grep -n`, a diff's markers, a
/// quote's `>`, a YAML block's indentation), and past the escapes a string
/// puts in them ([`header_view`]). A header that opens a key, anywhere on its
/// line, is withheld through its END line, or to the end of the text when
/// there is none. A key whose header isn't in the text (output that starts
/// mid-key) loses the key material above its END line.
fn withhold_key_blocks(text: &str) -> String {
    withhold_keys(text, Unfinished::TakesTheRest, &mut |_| {})
}

/// How much of a text a key with no END line takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Unfinished {
    /// All below its header: a report's evidence, where a key can be spelled
    /// out in ways no reader knows.
    TakesTheRest,
    /// Its key material alone: a plan that quotes the first lines of an
    /// example key goes on below it.
    StopsAtOtherText,
}

/// How many of `below`, the lines under an unfinished key's header, are its
/// own: lines of key material, the blank lines and armor headers over one,
/// and a last, shorter line of base64 that is no word.
fn own_lines(below: &[&str]) -> usize {
    let material = |l: &str| is_key_line(l) || secret_scan::unescaped(l).split('\n').any(is_key_line);
    let blank = |l: &str| {
        let c = line_content(l);
        c.is_empty() || ARMOR_HEADER.is_match(c)
    };
    let mut own = 0;
    loop {
        let ahead = below[own..].iter().take(KEY_LOOKAHEAD).take_while(|l| blank(l) && !material(l)).count();
        match below.get(own + ahead) {
            Some(l) if material(l) => own += ahead + 1,
            _ => break,
        }
    }
    let word = |c: &str| c.chars().skip(1).all(|c| c.is_ascii_lowercase()) || c.chars().all(|c| c.is_ascii_uppercase());
    match below.get(own) {
        Some(l) if own > 0 && is_key_tail(l) && !word(line_content(l)) => own + 1,
        _ => own,
    }
}

/// [`withhold_key_blocks`], with how far a key that has no END line reaches,
/// telling `withheld` the key material of each key it withholds (its lines
/// past their prefixes, joined), so a caller can tell one key from another.
pub(crate) fn withhold_keys(text: &str, unfinished: Unfinished, withheld: &mut dyn FnMut(&str)) -> String {
    let mut tell = |lines: &[&str]| withheld(&lines.iter().map(|l| line_content(l)).collect::<String>());
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<&str> = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(end_on_line) = header_view(line, &lines[i + 1..]) {
            let below = &lines[i + 1..];
            let after = i + 1 + match unfinished {
                _ if end_on_line => 0,
                Unfinished::TakesTheRest => below.iter().position(|l| is_key_end(l)).map_or(below.len(), |p| p + 1),
                // An END under another key's header is that key's.
                Unfinished::StopsAtOtherText => match below.iter().position(|l| is_key_end(l) || is_key_header(l)) {
                    Some(p) if is_key_end(below[p]) => p + 1,
                    _ => own_lines(below),
                },
            };
            tell(&lines[i..after]);
            i = after;
            out.push(secret_scan::REDACTED);
            continue;
        }
        if KEY_END.is_match(line) && !KEY_HEADER.is_match(line) {
            // The line right above END may be short (a key's last line): it
            // goes when it is base64 or the line above it is key material,
            // whatever its prefix. The lines above it are full width.
            let mut start = out.len();
            if let Some(last) = start.checked_sub(1) {
                let above = last.checked_sub(1).is_some_and(|k| is_key_line(out[k]));
                if above || is_key_line(out[last]) || is_key_tail(out[last]) {
                    start = last;
                }
            }
            while start > 0 && is_key_line(out[start - 1]) {
                start -= 1;
            }
            if start < out.len() {
                tell(&out[start..]);
                out.truncate(start);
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

/// Remove secrets from `texts` before they are stored, as far as the guard's
/// rules recognise them: a private key is withheld whole, header to END
/// ([`withhold_key_blocks`]); then every line goes through `redact_line`,
/// the guard's scanner (`text_files`, `scan_collected`) reads them all, and
/// a line it still flags is redacted again or, when the redactor finds
/// nothing on it, withheld whole. Repeats until the scanner finds nothing
/// (its report is capped per scan). Both read one line at a time, so a
/// secret spread over lines (an unquoted YAML value on the next line, a
/// base64-encoded Kubernetes secret) can pass.
pub fn scrub(texts: &mut [String], known: &[KnownSecret]) {
    // Keys go first, before `redact_line` reads their lines: a redaction
    // inside a key's last line would hide it from the END-line cleanup.
    texts.iter_mut().for_each(|t| *t = withhold_key_blocks(t));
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
/// thread, scrub every text, price the mission and store the report. `lock`
/// gives the database, locked; it is held to read the thread's tool rows and
/// again to store the report, never while the texts are scrubbed. `Ok` is
/// the stored row and how many reports came before it; `Err` is the tool's
/// failure result, with nothing stored.
pub fn submit<G: Deref<Target = Db>>(
    lock: impl Fn() -> G,
    known: &[KnownSecret],
    mission_id: &str,
    workspace_id: &str,
    thread_id: &str,
    input: &Value,
) -> Result<(MissionFindingsRow, i64), String> {
    let input = parse_input(input)?;
    let rows = lock().list_chat_tool_rows(thread_id).map_err(|e| format!("Couldn't read this conversation's tool calls: {e}"))?;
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
        // Cut only once scrubbed: the scanner read the whole text.
        let command = texts.next().unwrap_or_default();
        e.command = e.command.as_ref().map(|_| head(&command, MAX_COMMAND_CHARS));
        e.output = tail(&texts.next().unwrap_or_default());
    }

    let db = lock();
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
    let earlier = db.latest_mission_findings(mission_id).ok().flatten().map(|(_, n)| n).unwrap_or(0);
    Ok((row, earlier))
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
        for intent in ["review", "probe", "perf"] {
            let own_checkout = MissionRow { intent: intent.into(), ..test.clone() };
            assert!(offered(&Ok(Some(own_checkout))).is_some(), "{intent}");
        }
        let build = MissionRow { intent: "build".into(), git_isolation: "worktree".into(), ..test.clone() };
        assert!(offered(&Ok(Some(build))).is_none());
        let readonly = MissionRow { intent: "review".into(), git_isolation: "readonly".into(), ..test };
        assert!(offered(&Ok(Some(readonly))).is_none(), "one made as read-only isn't offered it, as before");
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
        // Each step and not-checked line is at most 500 characters.
        let at_cap = "é".repeat(MAX_ITEM_CHARS);
        let over = format!("{at_cap}x");
        for key in ["steps", "not_checked"] {
            let err = parse_input(&json!({ "verdict": "works", "summary": "x", key: ["ok", over] })).unwrap_err();
            assert!(err.contains(key) && err.contains("item 2") && err.contains("at most 500"), "{err}");
            assert!(parse_input(&json!({ "verdict": "works", "summary": "x", key: [at_cap] })).is_ok());
        }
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
        let row = submit(|| &d, &[], &m.id, "w1", &thread, &input).unwrap().0;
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
        let err = submit(|| &d, &[], &m.id, "w1", &thread, &bad).unwrap_err();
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
        let row = submit(|| &d, &known, &m.id, "w1", &thread, &input).unwrap().0;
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
        let row = submit(|| &d, &[], &m.id, "w1", &thread, &input).unwrap().0;
        for line in &body {
            assert!(!row.evidence_json.contains(line.as_str()), "{}", row.evidence_json);
        }
        let e = &latest(&d, &m.id).unwrap().unwrap().report.evidence[0];
        assert_eq!(e.output, format!("$ cat id_rsa\n{}\nexit 0", secret_scan::REDACTED));
    }

    /// A synthetic private key's lines, built here so no key-shaped text
    /// sits in the repo: `kind`'s header, `n` full body lines, a short last
    /// line and the END line.
    fn fake_key(kind: &str, n: usize) -> Vec<String> {
        let label = if kind.is_empty() { String::new() } else { format!("{kind} ") };
        let mut key = vec![format!("-----BEGIN {label}{}", "PRIVATE KEY-----")];
        key.extend((0..n).map(|i| format!("{i:02}{}", "U3ludGhldGljS2V5Qm9keQ".repeat(3))[..64].to_string()));
        key.push("Qm9keQ==".to_string());
        key.push(format!("-----END {label}PRIVATE KEY-----"));
        key
    }

    /// The body lines of a [`fake_key`].
    fn body(key: &[String]) -> &[String] {
        &key[1..key.len() - 1]
    }

    /// `read_file`'s view of `lines` from line `first` on.
    fn numbered(lines: &[String], first: usize) -> String {
        crate::chat_engine::number_lines(lines.iter().map(String::as_str), first)
    }

    /// `text` scrubbed as [`submit`] scrubs it; none of `key`'s body is left.
    fn scrubbed(text: &str, key: &[String]) -> String {
        let mut texts = vec![text.to_string()];
        scrub(&mut texts, &[]);
        for line in body(key).iter().filter(|l| !l.is_empty()) {
            assert!(!texts[0].contains(line.as_str()), "{line} reached the table:\n{}", texts[0]);
        }
        texts.remove(0)
    }

    #[test]
    fn a_numbered_key_from_read_file_is_withheld() {
        let r = secret_scan::REDACTED;
        let key = fake_key("RSA", 25);
        let file: Vec<String> = [vec!["# deploy key".to_string()], key.clone(), vec!["# end".to_string()]].concat();
        let last = numbered(&file[file.len() - 1..], file.len());
        assert_eq!(scrubbed(&numbered(&file, 1), &key), format!("     1\t# deploy key\n{r}\n{last}"));

        // A window that starts mid-key: the material above END goes.
        assert_eq!(scrubbed(&numbered(&file[10..], 11), &key), format!("{r}\n{last}"));

        // An encrypted key: its `Proc-Type:` and `DEK-Info:` lines first.
        let mut enc = fake_key("RSA", 20);
        let dek = ["DEK-Info: AES-128-CBC,", "0123456789ABCDEF0123456789ABCDEF"].concat();
        enc.splice(1..1, ["Proc-Type: 4,ENCRYPTED".to_string(), dek, String::new()]);
        assert_eq!(scrubbed(&numbered(&enc, 1), &enc[3..]), r);

        // A PGP key: a blank line between its header and its body.
        let mut pgp = fake_key("PGP", 20);
        pgp[0] = format!("-----BEGIN PGP {}", "PRIVATE KEY BLOCK-----");
        let end = pgp.len() - 1;
        pgp[end] = "-----END PGP PRIVATE KEY BLOCK-----".to_string();
        pgp.splice(1..1, [String::new()]);
        pgp.insert(end + 1, "=SyNt".to_string());
        assert_eq!(scrubbed(&format!("gpg ok\n{}", numbered(&pgp, 1)), &pgp), format!("gpg ok\n{r}"));
    }

    #[test]
    fn a_yaml_block_key_read_with_read_file_is_withheld() {
        let key = fake_key("EC", 25);
        let mut file = vec!["app:".to_string(), "  tls_key: |".to_string()];
        file.extend(key.iter().map(|l| format!("    {l}")));
        file.push("  port: 8080".to_string());
        let shown = numbered(&file, 1);
        let last = numbered(&file[file.len() - 1..], file.len());
        let r = secret_scan::REDACTED;
        assert_eq!(scrubbed(&shown, &key), format!("     1\tapp:\n     2\t  tls_key: |\n{r}\n{last}"));
    }

    #[test]
    fn a_key_on_diff_lines_is_withheld() {
        let old = fake_key("OPENSSH", 25);
        let new = fake_key("RSA", 25);
        let mut diff = vec!["diff --git a/deploy/id b/deploy/id".to_string(), "@@ -1,27 +1,27 @@".to_string()];
        diff.extend(old.iter().map(|l| format!("-{l}")));
        diff.extend(new.iter().map(|l| format!("+{l}")));
        diff.push(" trailing context".to_string());
        let shown = diff.join("\n");
        let r = secret_scan::REDACTED;
        let want = format!("diff --git a/deploy/id b/deploy/id\n@@ -1,27 +1,27 @@\n{r}\n{r}\n trailing context");
        assert_eq!(scrubbed(&shown, &[old.clone(), new].concat()), want);
        // `git show` of only the removed key, from mid-key.
        let tail: Vec<String> = old[5..].iter().map(|l| format!("-{l}")).collect();
        assert_eq!(scrubbed(&format!("{}\n done", tail.join("\n")), &old), format!("{r}\n done"));
    }

    #[test]
    fn a_key_in_grep_output_is_withheld() {
        let key = fake_key("", 25);
        let r = secret_scan::REDACTED;
        let after = "deploy/notes.txt:3:ok";
        // `grep -rn . deploy/`: `path:N:` on every line.
        let lines: Vec<String> = key.iter().enumerate().map(|(i, l)| format!("deploy/key.pem:{}:{l}", i + 1)).collect();
        assert_eq!(scrubbed(&format!("{}\n{after}", lines.join("\n")), &key), format!("{r}\n{after}"));
        // `grep -n . key.pem`: `N:`.
        let lines: Vec<String> = key.iter().enumerate().map(|(i, l)| format!("{}:{l}", i + 1)).collect();
        assert_eq!(scrubbed(&format!("{}\n{after}", lines.join("\n")), &key), format!("{r}\n{after}"));
        // `grep -rn -A 30 BEGIN deploy/`: the match `path:N:`, its context `path-N-`.
        let lines: Vec<String> = key
            .iter()
            .enumerate()
            .map(|(i, l)| if i == 0 { format!("deploy/key-2.pem:1:{l}") } else { format!("deploy/key-2.pem-{}-{l}", i + 1) })
            .collect();
        assert_eq!(scrubbed(&format!("{}\n--\n{after}", lines.join("\n")), &key), format!("{r}\n--\n{after}"));
        // `grep -n -B 5 END key.pem`: context from mid-key, no header.
        let n = key.len();
        let lines: Vec<String> =
            (n - 6..n).map(|i| if i == n - 1 { format!("{}:{}", i + 1, key[i]) } else { format!("{}-{}", i + 1, key[i]) }).collect();
        assert_eq!(scrubbed(&format!("{after}\n{}", lines.join("\n")), &key), format!("{after}\n{r}"));
    }

    #[test]
    fn a_key_behind_a_prefix_nothing_strips_is_withheld() {
        // `docker compose logs`: a prefix the strip doesn't know. The key's
        // lines still end in 40 or more base64 characters.
        let key = fake_key("RSA", 25);
        let lines: Vec<String> = key.iter().map(|l| format!("web-1  | {l}")).collect();
        let r = secret_scan::REDACTED;
        let text = format!("web-1  | booting\n{}\nweb-1  | ready", lines.join("\n"));
        assert_eq!(scrubbed(&text, &key), format!("web-1  | booting\n{r}\nweb-1  | ready"));
        // From mid-key, its short last line included.
        let text = format!("{}\nweb-1  | ready", lines[8..].join("\n"));
        assert_eq!(scrubbed(&text, &key), format!("{r}\nweb-1  | ready"));
    }

    /// `s` as a JSON string, quotes included.
    fn json_string(s: &str) -> String {
        serde_json::to_string(s).unwrap()
    }

    #[test]
    fn a_key_in_json_escaped_twice_or_more_on_one_line_is_withheld() {
        let key = fake_key("", 25);
        let r = secret_scan::REDACTED;
        // A service-account JSON breaks its key's lines with `\n`; stored as a
        // string in another JSON document (an AWS `SecretString`) they read
        // `\\n`, and `\\\\n` one level further down.
        let inner = format!("{{\"type\":\"service_account\",\"private_key\":{}}}", json_string(&(key.join("\n") + "\n")));
        let twice = json_string(&inner);
        let thrice = json_string(&twice);
        assert!(twice.contains("-----\\\\n") && thrice.contains("-----\\\\\\\\n"), "{twice}");
        for value in [&twice, &thrice] {
            let text = format!("{{\n    \"Name\": \"deploy/sa\",\n    \"SecretString\": {value},\n    \"VersionId\": \"v1\"\n}}");
            let want = format!("{{\n    \"Name\": \"deploy/sa\",\n{r}\n    \"VersionId\": \"v1\"\n}}");
            assert_eq!(scrubbed(&text, &key), want);
        }
        // `\r\n` breaks, escaped twice.
        let crlf = json_string(&json_string(&key.join("\r\n")));
        assert_eq!(scrubbed(&format!("before\nSA_KEY={crlf}\nafter"), &key), format!("before\n{r}\nafter"));
        // Cut before its END: withheld to the end of the text.
        let cut = json_string(&json_string(&key[..12].join("\n")));
        assert_eq!(scrubbed(&format!("before\n\"value\": {cut}\nmore output"), &key), format!("before\n{r}"));
    }

    /// `s` percent-encoded but for `A-Za-z0-9-_.~`, a space as `+` when `form`.
    fn url_encoded(s: &str, form: bool) -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
                b' ' if form => "+".to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect()
    }

    #[test]
    fn a_key_with_its_line_breaks_escaped_other_ways_is_withheld() {
        // A `+` and a `/` within each body line's first 40 characters, as
        // in about half of real keys.
        let mut key = fake_key("RSA", 25);
        let short = key.len() - 2;
        for l in &mut key[1..short] {
            l.replace_range(8..9, "+");
            l.replace_range(20..21, "/");
        }
        let pem = key.join("\n") + "\n";
        let r = secret_scan::REDACTED;
        let encodings = [
            ("JSON \\u000a", json_string(&pem).replace("\\n", "\\u000a")),
            ("JSON in JSON \\\\u000a", json_string(&json_string(&pem).replace("\\n", "\\u000a"))),
            ("URL %0A", url_encoded(&pem, false)),
            ("URL %0D%0A", url_encoded(&key.join("\r\n"), false)),
            ("form", url_encoded(&pem, true)),
            ("HTML &#10;", pem.replace('\n', "&#10;")),
            ("HTML &#13;&#x0A;", key.join("\r\n").replace('\r', "&#13;").replace('\n', "&#x0A;")),
            (".NET \\u002B", json_string(&pem).replace('+', "\\u002B")),
        ];
        for (name, value) in &encodings {
            // The mutation check: the `\n` rule alone misses each of them.
            assert!(!secret_scan::PEM_INLINE_BODY.is_match(value), "{name}");
            let text = format!("before\nkey={value}\nafter");
            assert!(scan_texts(&[text.clone()], &[]).findings.iter().any(|f| f.rule == "private-key"), "{name}");
            assert_eq!(scrubbed(&text, &key), format!("before\n{r}\nafter"), "{name}");
        }
        // Cut before its END: withheld to the end of the text.
        let cut = url_encoded(&key[..12].join("\n"), true);
        assert_eq!(withhold_key_blocks(&format!("before\nkey={cut}\nmore output")), format!("before\n{r}"));
        // A header that names a key, encoded alike, is left alone.
        let named = format!("{}\nsee docs/keys.md\n", key[0]);
        for value in [json_string(&named).replace("\\n", "\\u000a"), url_encoded(&named, true), named.replace('\n', "&#10;")] {
            let text = format!("before\nkey={value}\nafter");
            assert_eq!(withhold_key_blocks(&text), text);
        }
    }

    #[test]
    fn a_key_after_a_header_that_only_names_one_on_its_line_is_withheld() {
        // `docker inspect -f '{{.Config.Env}}'` prints every variable on one
        // line: an example key that opens nothing comes before a real one.
        let key = fake_key("RSA", 25);
        let example = [key[0].as_str(), "...", key[key.len() - 1].as_str()].join("\n");
        let pem = key.join("\n");
        let r = secret_scan::REDACTED;
        for esc in ["\\n", "\\u000a"] {
            let env = format!(
                "[PATH=/usr/local/bin:/usr/bin EXAMPLE_KEY={} SSH_PRIVATE_KEY={} HOME=/root]",
                example.replace('\n', esc),
                pem.replace('\n', esc)
            );
            let cmd = "$ docker inspect -f '{{.Config.Env}}' web";
            assert_eq!(scrubbed(&format!("{cmd}\n{env}\nexit 0"), &key), format!("{cmd}\n{r}\nexit 0"), "{esc}");
            // The key cut before its END: withheld to the end of the text,
            // though the example's END is on the line.
            let cut = format!("EXAMPLE_KEY={} SSH_PRIVATE_KEY={}", example.replace('\n', esc), key[..12].join(esc));
            assert_eq!(withhold_key_blocks(&format!("before\n{cut}\nmore output")), format!("before\n{r}"), "{esc}");
        }
        // Example keys alone, however many on the line, are left alone.
        let examples = format!("A={} B={}", example.replace('\n', "\\n"), example.replace('\n', "\\n"));
        assert_eq!(withhold_key_blocks(&examples), examples);
    }

    #[test]
    fn a_second_key_that_wraps_after_a_complete_key_on_its_line_is_withheld() {
        // A whole key, then a second one on the same line whose text runs
        // on to the next line: its END is there, and so are 15 of its lines.
        let first = fake_key("RSA", 25);
        let second = fake_key("EC", 25);
        let r = secret_scan::REDACTED;
        for esc in ["\\n", "\\u000a"] {
            let line = format!("A={} B={}{esc}", first.join(esc), second[..12].join(esc));
            let wrapped = second[12..].join(esc);
            let text = format!("before\n{line}\n{wrapped}\nafter");
            assert_eq!(scrubbed(&text, &second), format!("before\n{r}\nafter"), "{esc}");
        }
    }

    #[test]
    fn a_key_cut_before_another_key_on_its_line_is_withheld_through_its_own_end() {
        // Key A cut on its line, then an example key or a whole key B on the
        // same line, then the rest of A below: B's END isn't A's.
        let a = fake_key("RSA", 25);
        let b = fake_key("EC", 25);
        let example = [b[0].as_str(), "...", b[b.len() - 1].as_str()].join("\n");
        let whole = b.join("\n");
        let r = secret_scan::REDACTED;
        for esc in ["\\n", "\\u000a", "%0A", "&#10;"] {
            for other in [&example, &whole] {
                let line = format!("A={}{esc} B={}", a[..12].join(esc), other.replace('\n', esc));
                let text = format!("before\n{line}\n{}\nafter", a[12..].join(esc));
                assert_eq!(scrubbed(&text, &a), format!("before\n{r}\nafter"), "{esc}");
            }
        }
        // Paired so, a bare header after a whole key on its line withholds
        // the lines below to the next END, here the end of the text.
        let line = format!("A={} B={}", a.join("\\n"), b[0]);
        assert_eq!(withhold_key_blocks(&format!("before\n{line}\nmore output")), format!("before\n{r}"));
    }

    #[test]
    fn a_key_folded_inside_its_first_line_of_key_material_is_withheld() {
        // A value folded at a fixed width: its first line ends with the
        // header, an escaped break and fewer than 40 characters of key
        // material, which the next line continues.
        let key = fake_key("RSA", 25);
        let r = secret_scan::REDACTED;
        let cmd = "$ cat out/config.txt";
        for esc in ["\\n", "%0A"] {
            let flat = format!("value={}", key.join(esc));
            for fragment in [1, 20, 39] {
                let at = "value=".len() + key[0].len() + esc.len() + fragment;
                let text = format!("{cmd}\n{}\n{}\nafter", &flat[..at], &flat[at..]);
                assert_eq!(scrubbed(&text, &key), format!("{cmd}\n{r}\nafter"), "{esc} {fragment}");
            }
        }
    }

    #[test]
    fn a_key_whose_line_below_its_header_starts_with_an_escape_is_withheld() {
        let key = fake_key("RSA", 25);
        let pem = key.join("\n") + "\n";
        let r = secret_scan::REDACTED;
        // Split right after the header: the line below starts with `\n`,
        // `\\n` (JSON inside JSON) or `%0A`.
        let once = json_string(&pem);
        for value in [once.clone(), json_string(&once), url_encoded(&pem, false)] {
            let at = value.find("KEY-----").unwrap() + "KEY-----".len();
            let text = format!("before\n\"key\": {}\n{}\nafter", &value[..at], &value[at..]);
            assert_eq!(scrubbed(&text, &key), format!("before\n{r}\nafter"), "{value}");
        }
        // Each of its lines an item of an array in a JSON string, one per
        // line: the lines below start with `\"`.
        let items: Vec<String> = key.iter().map(|l| format!("\\\"{l}\\\",")).collect();
        let text = format!("before\n\"key\": \"[{}\n]\"\nafter", items.join("\n"));
        assert_eq!(scrubbed(&text, &key), format!("before\n{r}\n]\"\nafter"));
    }

    #[test]
    fn a_key_whose_breaks_a_long_character_reference_or_php_writes_is_withheld() {
        // A `+` and two `/`, one in each body line's first and last 40
        // characters: `\/` breaks both runs.
        let mut key = fake_key("RSA", 25);
        let short = key.len() - 2;
        for l in &mut key[1..short] {
            l.replace_range(8..9, "+");
            l.replace_range(20..21, "/");
            l.replace_range(50..51, "/");
        }
        let pem = key.join("\n") + "\n";
        let r = secret_scan::REDACTED;
        let encodings = [
            ("&#0010;", pem.replace('\n', "&#0010;")),
            ("&#x00A;", pem.replace('\n', "&#x00A;")),
            ("&#x0000000A;", pem.replace('\n', "&#x0000000A;")),
            ("PHP \\/", json_string(&pem).replace('/', "\\/")),
            ("PHP \\/ in JSON", json_string(&json_string(&pem).replace('/', "\\/"))),
        ];
        let cmd = "$ cat out/config.txt";
        for (name, value) in &encodings {
            let text = format!("{cmd}\nvalue={value}\nafter");
            assert_eq!(scrubbed(&text, &key), format!("{cmd}\n{r}\nafter"), "{name}");
        }
        // Past the digits a code point takes, a reference is left as written.
        assert_eq!(secret_scan::unescaped("&#00000065;&#x00041;&#12345678;&#x1234567;"), "AA&#12345678;&#x1234567;");
    }

    #[test]
    fn a_key_cut_over_lines_ends_at_an_end_line_read_through_its_escapes() {
        // URL-encoded over two lines: the END, `%20` for its spaces, is on
        // the second, and what follows it stays.
        let key = fake_key("RSA", 25);
        let half = key.len() / 2;
        let first = url_encoded(&(key[..half].join("\n") + "\n"), false);
        let second = url_encoded(&key[half..].join("\n"), false);
        assert!(!KEY_END.is_match(&second), "the END is spelled only by its escapes");
        let r = secret_scan::REDACTED;
        let cmd = "$ cat out/config.txt";
        assert_eq!(scrubbed(&format!("{cmd}\nvalue={first}\n{second}\nafter"), &key), format!("{cmd}\n{r}\nafter"));
    }

    #[test]
    fn a_backslash_n_the_reader_leaves_as_written_still_opens_a_key() {
        // A JSON string URL-encoded three times: the reader's three passes
        // leave its `\n` as written, and the `\n` rule reads it.
        let key = fake_key("RSA", 25);
        let deep = url_encoded(&url_encoded(&url_encoded(&json_string(&key.join("\n")), false), false), false);
        assert!(secret_scan::unescaped(&deep).contains("-----\\n"), "{}", secret_scan::unescaped(&deep));
        let r = secret_scan::REDACTED;
        let cmd = "$ cat out/config.txt";
        assert_eq!(scrubbed(&format!("{cmd}\nvalue={deep}\nafter"), &key), format!("{cmd}\n{r}\nafter"));
    }

    #[test]
    fn a_quoted_key_in_the_summary_is_not_stored() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        let key = fake_key("RSA", 20);
        let quoted: Vec<String> = key.iter().map(|l| format!("> {l}")).collect();
        let nested: Vec<String> = key.iter().map(|l| format!("> > {l}")).collect();
        let summary = format!("The deploy key is committed:\n{}\nRotate it.", quoted.join("\n"));
        let input = json!({ "verdict": "broken", "summary": summary, "steps": [nested.join("\n")[..400].to_string()] });
        let row = submit(|| &d, &[], &m.id, "w1", &thread, &input).unwrap().0;
        let r = secret_scan::REDACTED;
        assert_eq!(row.summary, format!("The deploy key is committed:\n{r}\nRotate it."));
        assert_eq!(list(&row.steps_json), vec![r.to_string()], "a key cut short is withheld to its end");
        for line in body(&key) {
            assert!(!row.summary.contains(line.as_str()), "{line}");
        }
    }

    #[test]
    fn a_numbered_key_above_the_tail_is_cut_only_once_scrubbed() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        // 50 body lines: the header falls outside the kept 40 lines.
        let key = fake_key("RSA", 50);
        let file: Vec<String> = [vec!["# id_rsa".to_string()], key.clone(), vec!["# end".to_string()]].concat();
        tool(&d, &thread, json!({ "callId": "c1", "toolName": "read_file", "toolInput": { "path": "id_rsa" },
            "result": numbered(&file, 1) }));
        let row = submit(|| &d, &[], &m.id, "w1", &thread, &json!({ "verdict": "broken", "summary": "x", "evidence": ["c1"] }))
            .unwrap()
            .0;
        let e = &Report::from(row).evidence[0];
        // Scrubbed whole, then cut: the line above the key survives the cut,
        // which it couldn't if the cut came first.
        let last = numbered(&file[file.len() - 1..], file.len());
        assert_eq!(e.output, format!("     1\t# id_rsa\n{}\n{last}", secret_scan::REDACTED));
    }

    #[test]
    fn a_long_command_keeps_its_first_1000_characters() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        let command = format!("echo {}", "é".repeat(1_500));
        tool(&d, &thread, json!({ "callId": "c1", "toolName": "run_command", "toolInput": { "command": command },
            "result": "ok", "outcome": "ok", "exitCode": 0 }));
        let row = submit(|| &d, &[], &m.id, "w1", &thread, &json!({ "verdict": "works", "summary": "x", "evidence": ["c1"] }))
            .unwrap()
            .0;
        let stored = Report::from(row).evidence[0].command.clone().unwrap();
        assert_eq!(stored.chars().count(), MAX_COMMAND_CHARS + 1);
        assert!(stored.starts_with("echo é") && stored.ends_with("é…"), "{stored}");
        assert_eq!(head("short", MAX_COMMAND_CHARS), "short");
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
        let only = submit(|| &d, &[], &m.id, "w1", &thread, &input).unwrap().0;
        assert_eq!(only.cost_usd, None, "never shown as $0");
        assert_eq!(list(&only.unpriced_json), vec!["mystery-model-9".to_string()]);
        // With priced spend too: its cost, and the unpriced model still named.
        d.record_token_spend_with_basis(&ev("claude-opus-5-5", 0.25), "talk", None, None, "computed", None).unwrap();
        let mixed = Report::from(submit(|| &d, &[], &m.id, "w1", &thread, &input).unwrap().0);
        assert!((mixed.cost_usd.unwrap() - 0.25).abs() < 1e-9);
        assert_eq!(mixed.unpriced, vec!["mystery-model-9".to_string()]);
    }

    #[test]
    fn the_newest_report_wins() {
        let (_f, d) = db();
        let (m, thread) = seed(&d, "test", "ephemeral");
        assert!(latest(&d, &m.id).unwrap().is_none());
        submit(|| &d, &[], &m.id, "w1", &thread, &json!({ "verdict": "broken", "summary": "first" })).unwrap();
        let (second, earlier) =
            submit(|| &d, &[], &m.id, "w1", &thread, &json!({ "verdict": "works", "summary": "second" })).unwrap();
        assert_eq!(earlier, 1);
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
        let row = submit(|| d.lock(), &[], &m.id, "w1", &thread, &json!({ "verdict": "partly", "summary": "x" })).unwrap().0;
        let procs = std::sync::Arc::new(crate::talk_procs::TalkProcs::new());
        crate::commands::archive_workspace_with(&d, &procs, "w1").unwrap();
        let db = d.lock();
        assert_eq!(db.get_workspace("w1").unwrap().unwrap().status, "archived");
        assert_eq!(latest(&db, &m.id).unwrap().unwrap().report.id, row.id);
    }
}
