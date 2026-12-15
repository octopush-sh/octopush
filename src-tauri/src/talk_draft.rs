//! Talk: a tool call the model is still writing (#1680).
//!
//! While the director's answer streams, a long tool call (a `write_file` with
//! a whole report, a long `run_command`) can take minutes to arrive. The
//! Player names it as it grows instead of sitting on "Thinking…": the tool,
//! its target once the input says it (a `path`, the start of a `command`) and
//! the input's running size. Never its content.

use crate::providers::StreamEvent;
use serde::Serialize;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// The event the frontend's Player reads (`chatStore`, `toolDraftByThread`).
pub const TOOL_DRAFT_EVENT: &str = "chat://tool-draft";

/// At most one progress event per this long while a call's input grows. Its
/// start and its end are always sent.
pub const DRAFT_EVERY: Duration = Duration::from_millis(250);

/// How much of a call's input is kept to find its target. A target the model
/// writes after this much input is never named; the size still grows.
const SCAN_CAP: usize = 64 * 1024;

/// How much of a command the Player may show.
const COMMAND_SHOWN: usize = 80;

/// One call as the Player shows it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolDraftEvent {
    pub workspace_id: String,
    pub thread_id: String,
    /// The call's place in the answer: ties its updates and its end together.
    pub index: usize,
    pub tool_name: String,
    /// The file it writes or the start of the command, once the input has it.
    pub target: Option<String>,
    /// The input's size so far, in bytes of JSON as sent.
    pub bytes: usize,
    /// The input is complete (or the attempt was dropped): the draft is over.
    pub done: bool,
}

/// What a call's progress says, before it is addressed to a thread.
#[derive(Clone, Debug, PartialEq)]
pub struct Draft {
    pub index: usize,
    pub tool_name: String,
    pub target: Option<String>,
    pub bytes: usize,
    pub done: bool,
}

impl Draft {
    pub fn event(self, workspace_id: &str, thread_id: &str) -> ToolDraftEvent {
        ToolDraftEvent {
            workspace_id: workspace_id.to_string(),
            thread_id: thread_id.to_string(),
            index: self.index,
            tool_name: self.tool_name,
            target: self.target,
            bytes: self.bytes,
            done: self.done,
        }
    }
}

#[derive(Default)]
struct Call {
    name: String,
    /// The input's start, up to `SCAN_CAP`, read for the target.
    input: String,
    bytes: usize,
    target: Option<String>,
    /// The target can't change any more: found whole, or the scan gave up.
    settled: bool,
}

impl Call {
    fn draft(&self, index: usize, done: bool) -> Draft {
        Draft { index, tool_name: self.name.clone(), target: self.target.clone(), bytes: self.bytes, done }
    }

    fn rescan(&mut self) {
        if self.settled {
            return;
        }
        let (target, settled) = target_of(&self.name, &self.input);
        self.target = target;
        self.settled = settled || self.input.len() >= SCAN_CAP;
    }
}

/// The streamed calls of one director request, folded into what the Player
/// shows. Text is left alone: the answer's text reaches Talk as before.
#[derive(Default)]
pub struct ToolDrafts {
    calls: BTreeMap<usize, Call>,
    last_sent: Option<Instant>,
}

impl ToolDrafts {
    /// Fold one stream event at `now`; returns the drafts to send now.
    pub fn apply(&mut self, event: &StreamEvent, now: Instant) -> Vec<Draft> {
        match event {
            StreamEvent::Text(_) => Vec::new(),
            StreamEvent::ToolStart { index, name, .. } => {
                let call = Call { name: name.clone(), ..Call::default() };
                let draft = call.draft(*index, false);
                self.calls.insert(*index, call);
                self.last_sent = Some(now);
                vec![draft]
            }
            StreamEvent::ToolInput { index, partial } => {
                let Some(call) = self.calls.get_mut(index) else { return Vec::new() };
                call.bytes += partial.len();
                if !call.settled && call.input.len() < SCAN_CAP {
                    call.input.push_str(partial);
                }
                if self.last_sent.is_some_and(|at| now.duration_since(at) < DRAFT_EVERY) {
                    return Vec::new();
                }
                call.rescan();
                self.last_sent = Some(now);
                vec![call.draft(*index, false)]
            }
            StreamEvent::ToolEnd { index } => {
                let Some(mut call) = self.calls.remove(index) else { return Vec::new() };
                call.rescan();
                vec![call.draft(*index, true)]
            }
            // The attempt is sent again: what it streamed is gone.
            StreamEvent::Reset => {
                let calls = std::mem::take(&mut self.calls);
                calls.iter().map(|(index, call)| call.draft(*index, true)).collect()
            }
        }
    }
}

/// What `name`'s input so far says it works on, and whether that is final:
/// a whole `path`, or the first line of a `run_command`'s command (shown
/// while it streams, cut at `COMMAND_SHOWN` characters).
fn target_of(name: &str, input: &str) -> (Option<String>, bool) {
    if name == "run_command" {
        let Some((command, whole)) = streamed_field(input, "command") else { return (None, false) };
        let command = command.trim_start();
        let first = command.lines().next().unwrap_or("").trim_end();
        let cut = first.chars().count() > COMMAND_SHOWN;
        let mut shown: String = first.chars().take(COMMAND_SHOWN).collect();
        let more = cut || first.len() < command.trim_end().len();
        if more {
            shown.push('…');
        }
        let shown = (!shown.is_empty()).then_some(shown);
        return (shown, whole || more);
    }
    match streamed_field(input, "path") {
        // Half a path would name the wrong file.
        Some((path, true)) if !path.is_empty() => (Some(path), true),
        _ => (None, false),
    }
}

/// The top-level string field `key` of a JSON object that may still be cut
/// off: its value so far, and whether its closing quote arrived. Strings are
/// read whole, so a key named inside another field's value never matches.
pub(crate) fn streamed_field(json: &str, key: &str) -> Option<(String, bool)> {
    let mut chars = json.chars();
    let mut depth = 0usize;
    let mut want_key = false;
    let mut last_key: Option<String> = None;
    while let Some(c) = chars.next() {
        match c {
            '{' | '[' => {
                depth += 1;
                want_key = c == '{' && depth == 1;
            }
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 1 => want_key = true,
            '"' => {
                let (text, closed) = read_string(&mut chars);
                if depth == 1 && want_key {
                    want_key = false;
                    last_key = Some(text);
                } else if depth == 1 && last_key.as_deref() == Some(key) {
                    return Some((text, closed));
                }
                if !closed {
                    return None;
                }
            }
            _ => {}
        }
    }
    None
}

/// A JSON string's text after its opening quote, and whether it closed.
fn read_string(chars: &mut std::str::Chars<'_>) -> (String, bool) {
    let mut out = String::new();
    while let Some(c) = chars.next() {
        match c {
            '"' => return (out, true),
            '\\' => match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('r') => out.push('\r'),
                Some('b') | Some('f') => {}
                Some('u') => {
                    let hex: String = chars.by_ref().take(4).collect();
                    if hex.chars().count() < 4 {
                        return (out, false);
                    }
                    out.push(u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32).unwrap_or('\u{FFFD}'));
                }
                Some(other) => out.push(other),
                None => return (out, false),
            },
            c => out.push(c),
        }
    }
    (out, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(index: usize, name: &str) -> StreamEvent {
        StreamEvent::ToolStart { index, id: format!("toolu_{index}"), name: name.into() }
    }
    fn input(index: usize, partial: &str) -> StreamEvent {
        StreamEvent::ToolInput { index, partial: partial.into() }
    }

    #[test]
    fn streamed_field_reads_top_level_strings_only() {
        assert_eq!(streamed_field(r#"{"path": "docs/a.md", "content": "x"#, "path"), Some(("docs/a.md".into(), true)));
        assert_eq!(streamed_field(r#"{"path": "docs/rep"#, "path"), Some(("docs/rep".into(), false)));
        assert_eq!(streamed_field(r#"{"pa"#, "path"), None);
        // A key written inside another field's value, or in a nested object, is no field.
        let inside = r#"{"content": "{\"path\": \"evil\"}", "meta": {"path": "nested"}, "path": "real.md"}"#;
        assert_eq!(streamed_field(inside, "path"), Some(("real.md".into(), true)));
        assert_eq!(streamed_field(r#"{"content": "say \"path\": \"no\" and"#, "path"), None);
        // Escapes are decoded; a cut escape ends the value so far.
        assert_eq!(streamed_field(r#"{"command": "echo \"hi\"\né"}"#, "command"), Some(("echo \"hi\"\n\u{e9}".into(), true)));
        assert_eq!(streamed_field(r#"{"command": "a\u00"#, "command"), Some(("a".into(), false)));
    }

    #[test]
    fn a_long_write_file_shows_its_path_and_growing_size_before_it_ends() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut drafts = ToolDrafts::default();

        // The name as soon as the block starts.
        let sent = drafts.apply(&start(1, "write_file"), at(0));
        assert_eq!(sent, vec![Draft { index: 1, tool_name: "write_file".into(), target: None, bytes: 0, done: false }]);

        // Pieces inside the throttle window send nothing.
        assert!(drafts.apply(&input(1, r#"{"path": "docs/rep"#), at(100)).is_empty());
        // The path whole: named once the window passed.
        let sent = drafts.apply(&input(1, r##"ort.md", "content": "# Report\n"##), at(300));
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].target.as_deref(), Some("docs/report.md"));
        let first = sent[0].bytes;

        // The content grows: the size grows with it, the content is never sent.
        let line = "A line of the report that keeps going.\\n".repeat(400);
        let mut sizes = vec![first];
        for step in 1..=4u64 {
            for d in drafts.apply(&input(1, &line), at(300 + step * 260)) {
                assert!(!d.done);
                assert_eq!(d.target.as_deref(), Some("docs/report.md"));
                sizes.push(d.bytes);
            }
        }
        assert_eq!(sizes.len(), 5, "one update per window: {sizes:?}");
        assert!(sizes.windows(2).all(|w| w[0] < w[1]), "{sizes:?}");
        assert!(*sizes.last().unwrap() > 14 * 1024 / 2);

        // Its end is always sent, even inside the window.
        let end = drafts.apply(&StreamEvent::ToolEnd { index: 1 }, at(1341));
        assert_eq!(end.len(), 1);
        assert!(end[0].done);
        assert_eq!(end[0].target.as_deref(), Some("docs/report.md"));
    }

    #[test]
    fn text_is_left_alone_and_a_reset_ends_every_open_draft() {
        let t0 = Instant::now();
        let mut drafts = ToolDrafts::default();
        assert!(drafts.apply(&StreamEvent::Text("Writing the report now.".into()), t0).is_empty());
        drafts.apply(&start(0, "run_command"), t0);
        drafts.apply(&start(2, "edit_file"), t0);
        let reset = drafts.apply(&StreamEvent::Reset, t0);
        assert_eq!(reset.iter().map(|d| (d.index, d.done)).collect::<Vec<_>>(), vec![(0, true), (2, true)]);
        // Input for a call the reset dropped is ignored.
        assert!(drafts.apply(&input(0, "{}"), t0 + Duration::from_secs(1)).is_empty());
    }

    #[test]
    fn a_command_shows_its_first_line_cut_short() {
        assert_eq!(target_of("run_command", r#"{"command": "npm run bu"#), (Some("npm run bu".into()), false));
        assert_eq!(target_of("run_command", r#"{"command": "npm test"}"#), (Some("npm test".into()), true));
        assert_eq!(
            target_of("run_command", r#"{"command": "cat <<'EOF' > notes.md\nsecret body"#),
            (Some("cat <<'EOF' > notes.md…".into()), true),
        );
        let long = format!(r#"{{"command": "{}"#, "x".repeat(200));
        let (shown, settled) = target_of("run_command", &long);
        assert_eq!(shown.unwrap().chars().count(), COMMAND_SHOWN + 1);
        assert!(settled);
        // A path is named only whole; other tools and fields name nothing.
        assert_eq!(target_of("edit_file", r#"{"path": "src/li"#), (None, false));
        assert_eq!(target_of("mcp__docs__search", r#"{"query": "x"}"#), (None, false));
    }
}
