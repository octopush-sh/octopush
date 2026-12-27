//! The copy of a run's text that history sync uploads, with its credentials
//! withheld (#1818).
//!
//! A run's task can hold a key someone pasted; a crew's journals, artifacts
//! and diffs can too: a command printed one, a stage wrote one into a file.
//! Before a run leaves this Mac, every text of it goes through here, what
//! travels with its figures and its detail alike, and what the Secret guard's
//! rules recognise as a credential is replaced by [`REDACTED`]. The rules are the
//! guard's own ([`secret_scan::credential_spots`], the credentials saved in
//! Octopush included, `sync::saved_credentials`), whatever the guard's switch
//! says, and private keys go whole, header to END, as in a findings report
//! ([`crate::findings::withhold_keys`]). What is read more widely than a
//! commit: a bearer token, a URL's password and, outside a diff, a
//! credential-named `UPPER_SNAKE` variable's value
//! ([`secret_scan::carried_credentials`]); in a journal entry or an error, a
//! credential it cut short ([`secret_scan::cut_credentials`]); and a
//! terminal's colour codes, which read as spaces.
//!
//! A diff is read file by file, so a rule that goes by a file's name (an
//! `.env` file, an MCP config, a test) judges each part as the guard would.
//! The rules want whole lines: a text is withheld before it is cut to size.
//! Nothing here writes: the run on this Mac keeps its original text.

use crate::findings::{withhold_keys, Unfinished};
use crate::orchestrator::live::{HINT_CHARS, NOTICE_CHARS};
use crate::secret_scan::{self, AddedFile, KnownSecret, REDACTED};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
use std::hash::{BuildHasher, RandomState};
use std::ops::Range;
use std::sync::LazyLock;

/// How many times a text is read, at most. The second read only checks the
/// first one's work, and withholds whole any line the rules still flag; a
/// text they flag after the last is withheld whole.
const MAX_READS: usize = 3;
/// A string shorter than this holds no credential the rules know.
const MIN_LEN: usize = 12;

/// The credentials withheld from a run's texts, each as a hash: one that is in
/// the task, the journal and every stage's diff counts once, though the run
/// and its detail are uploaded apart, and so does one the journal also holds
/// cut short.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Seen {
    values: HashSet<u64>,
    /// How each of them starts, at every length a cut could leave.
    starts: HashSet<u64>,
}

/// The most characters of a credential a cut leaves, with room to spare: the
/// journal keeps up to 200 of a line.
const MAX_CUT: usize = 256;

/// What [`Seen`] is hashed with: random at each launch, and in memory only,
/// as the hashes are.
static HASHER: LazyLock<RandomState> = LazyLock::new(RandomState::new);

impl Seen {
    fn add(&mut self, value: &str) {
        if self.values.insert(HASHER.hash_one(value)) {
            let starts = value.char_indices().skip(1).take(MAX_CUT).map(|(end, _)| HASHER.hash_one(&value[..end]));
            self.starts.extend(starts);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.values.is_empty()
    }

    /// How many different credentials `self` and `other` hold, a cut one that
    /// another starts with not counted.
    pub fn count_with(&self, other: &Seen) -> usize {
        self.values.union(&other.values).filter(|v| !self.starts.contains(v) && !other.starts.contains(v)).count()
    }
}

/// Withholds the credentials of one run's texts, and counts them.
pub struct Withholder<'a> {
    known: &'a [KnownSecret],
    seen: Seen,
}

/// What to do with one line: replace these ranges, or leave it out (the rest
/// of a file withheld whole).
enum Cut {
    Ranges(Vec<Range<usize>>),
    Line,
}

/// What a text is, for the rules that read it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Whole,
    /// The journal may have cut it short.
    Cut,
    Diff,
}

impl Cut {
    fn range(range: Range<usize>) -> Self {
        Cut::Ranges(vec![range])
    }
}

impl<'a> Withholder<'a> {
    pub fn new(known: &'a [KnownSecret]) -> Self {
        Withholder { known, seen: Seen::default() }
    }

    /// How many different credentials were withheld so far.
    pub fn count(&self) -> usize {
        self.seen.count_with(&Seen::default())
    }

    /// Which ones, to count with those of the run's other upload.
    pub fn into_seen(self) -> Seen {
        self.seen
    }

    fn saw(&mut self, value: &str) {
        let value = secret_scan::without_colours(value);
        self.seen.add(value.trim_matches(['"', '\'', '\\', ' ']));
    }

    /// `text` (a task, a name, an artifact) with its credentials withheld.
    pub fn text(&mut self, text: &str) -> String {
        self.withhold(text, Kind::Whole)
    }

    /// [`Self::text`] of what the journal may have cut (an entry's string, a
    /// stage's error), with a credential it cut short withheld too.
    pub fn cut_text(&mut self, text: &str) -> String {
        let mut text = self.withhold(text, Kind::Cut);
        // Again, now that what stood around one is gone.
        for range in merged(secret_scan::cut_credentials(&text, self.known), text.len()).into_iter().rev() {
            self.saw(&text[range.clone()]);
            text.replace_range(range, REDACTED);
        }
        text
    }

    /// `diff`, a unified diff of any number of files, with its credentials
    /// withheld.
    pub fn diff(&mut self, diff: &str) -> String {
        self.withhold(diff, Kind::Diff)
    }

    /// A journal entry with the credentials of every string in it withheld.
    /// Its keys are the app's own words, not the crew's.
    pub fn entry(&mut self, entry: &mut Value) {
        match entry {
            Value::String(s) if s.len() >= MIN_LEN => {
                // As long as the journal keeps: it may have been longer.
                let full = [HINT_CHARS, NOTICE_CHARS].contains(&s.chars().count());
                *s = self.cut_text(s);
                if full {
                    let marked = self.cut_text(&format!("{s}…"));
                    *s = marked.strip_suffix('…').unwrap_or(&marked).to_string();
                }
            }
            Value::Array(items) => items.iter_mut().for_each(|v| self.entry(v)),
            Value::Object(fields) => fields.values_mut().for_each(|v| self.entry(v)),
            _ => {}
        }
    }

    fn withhold(&mut self, text: &str, kind: Kind) -> String {
        let is_diff = kind == Kind::Diff;
        if text.len() < MIN_LEN {
            return text.to_string();
        }
        let mut text = self.without_keys(text, is_diff);
        for read in 0..MAX_READS {
            let mut cuts = self.cuts(&text, is_diff);
            if read == 0 && kind == Kind::Cut {
                // With the rest, not after it: what the rules flag may be a
                // part of one, or its name.
                for range in secret_scan::cut_credentials(&text, self.known) {
                    let start = text[..range.start].rfind('\n').map_or(0, |at| at + 1);
                    let line = text[..start].matches('\n').count();
                    if let Cut::Ranges(ranges) = cuts.entry(line).or_insert_with(|| Cut::Ranges(Vec::new())) {
                        ranges.push(range.start - start..range.end - start);
                    }
                }
            }
            if cuts.is_empty() {
                return text;
            }
            if read > 0 {
                for cut in cuts.values_mut() {
                    *cut = Cut::range(0..usize::MAX);
                }
            }
            text = self.without(&text, cuts, read == 0);
        }
        REDACTED.to_string()
    }

    /// `text` with its private keys withheld. A key with no END line goes
    /// through its last line of key material: what a plan says below an
    /// example stays. A diff's files are read apart. Where a coloured text
    /// holds a key, its colour codes go too, as spaces.
    fn without_keys(&mut self, text: &str, is_diff: bool) -> String {
        if !text.contains("KEY") {
            return text.to_string();
        }
        const NEXT_FILE: &str = "\ndiff --git ";
        let view = secret_scan::colours_as_spaces(text);
        let parts: Vec<&str> = if is_diff { view.split(NEXT_FILE).collect() } else { vec![&view] };
        let mut found = false;
        let mut saw = |key: &str| {
            found = true;
            self.saw(key);
        };
        let parts: Vec<String> =
            parts.into_iter().map(|p| withhold_keys(p, Unfinished::StopsAtOtherText, &mut saw)).collect();
        if found { parts.join(NEXT_FILE) } else { text.to_string() }
    }

    /// What the rules flag in `text`, by line.
    fn cuts(&self, text: &str, is_diff: bool) -> BTreeMap<usize, Cut> {
        let view = secret_scan::colours_as_spaces(text);
        let parts = if is_diff { diff_files(&view) } else { vec![Part::plain(&view)] };
        let mut cuts = BTreeMap::new();
        let mut add = |line: usize, range: Range<usize>| match cuts.entry(line).or_insert_with(|| Cut::Ranges(Vec::new())) {
            Cut::Ranges(ranges) => ranges.push(range),
            Cut::Line => {}
        };
        // A value right after its name and a colour code isn't one after a
        // space: the text as written is read for those too.
        let as_written = matches!(view, Cow::Owned(_)).then_some(text);
        for read in [Some(&*view), as_written].into_iter().flatten() {
            for (n, line) in read.split('\n').enumerate() {
                for range in secret_scan::carried_credentials(line, !is_diff) {
                    add(n, range);
                }
            }
        }
        let (files, places): (Vec<AddedFile>, Vec<Vec<Place>>) = parts.into_iter().map(|p| (p.file, p.places)).unzip();
        let mut whole = Vec::new();
        for spot in secret_scan::credential_spots(&files, self.known) {
            let places = &places[spot.file];
            if spot.at.is_empty() {
                whole.push(spot.file);
            }
            for (i, range) in spot.at {
                let Place { line, marker, .. } = places[i];
                add(line, range.start + marker..range.end + marker);
            }
        }
        // A file the guard flags by its name alone (a new `id_rsa`): its
        // content goes, as one line.
        for file in whole {
            let content = || files[file].lines.iter().zip(&places[file]).filter(|(_, p)| p.content);
            if content().all(|((_, l), _)| l == REDACTED) {
                continue; // withheld already
            }
            for (i, (_, place)) in content().enumerate() {
                let cut = if i == 0 { Cut::range(place.marker..usize::MAX) } else { Cut::Line };
                cuts.insert(place.line, cut);
            }
        }
        cuts
    }

    /// `text` with `cuts` replaced, each value counted when `count` is set.
    fn without(&mut self, text: &str, mut cuts: BTreeMap<usize, Cut>, count: bool) -> String {
        let mut out = String::with_capacity(text.len());
        for (n, line) in text.split('\n').enumerate() {
            let ranges = match cuts.remove(&n) {
                Some(Cut::Line) => continue,
                Some(Cut::Ranges(ranges)) => merged(ranges, line.len()),
                None => Vec::new(),
            };
            if n > 0 {
                out.push('\n');
            }
            let mut at = 0;
            for r in ranges {
                if count {
                    self.saw(&line[r.clone()]);
                }
                out.push_str(&line[at..r.start]);
                out.push_str(REDACTED);
                at = r.end;
            }
            out.push_str(&line[at..]);
        }
        out
    }
}

/// `ranges` in order, the ones that overlap or touch made one, none past `len`.
fn merged(mut ranges: Vec<Range<usize>>, len: usize) -> Vec<Range<usize>> {
    ranges.sort_unstable_by_key(|r| (r.start, r.end));
    let mut out: Vec<Range<usize>> = Vec::with_capacity(ranges.len());
    for r in ranges {
        let end = r.end.min(len);
        match out.last_mut() {
            Some(last) if r.start <= last.end => last.end = last.end.max(end),
            _ => out.push(r.start.min(end)..end),
        }
    }
    out
}

/// Where a line the rules read is in the text: its number, how many bytes of
/// a diff's marker come before what they read of it, and whether it is a
/// file's content rather than a diff's header.
struct Place {
    line: usize,
    marker: usize,
    content: bool,
}

/// One file of a text, as the scanner reads it, with where its lines are.
#[derive(Default)]
struct Part {
    file: AddedFile,
    places: Vec<Place>,
}

impl Part {
    fn plain(text: &str) -> Self {
        let mut part = Part::default();
        text.split('\n').enumerate().for_each(|(n, l)| part.push(n, l, 0, true));
        part
    }

    fn push(&mut self, line: usize, text: &str, marker: usize, content: bool) {
        self.file.lines.push((u32::try_from(line).unwrap_or(u32::MAX), text[marker..].to_string()));
        self.places.push(Place { line, marker, content });
    }
}

/// The files of a unified diff, every line of each: what it adds, removes and
/// shows around them. Lines before the first `diff --git` are a file with no
/// name.
fn diff_files(diff: &str) -> Vec<Part> {
    let mut parts = vec![Part::default()];
    let mut in_hunk = false;
    for (n, line) in diff.split('\n').enumerate() {
        if line.starts_with("diff --git ") {
            parts.push(Part::default());
            in_hunk = false;
        }
        let part = parts.last_mut().expect("starts with one part");
        if line.starts_with("@@ ") {
            in_hunk = true;
        } else if !in_hunk {
            part.file.is_new |= line.starts_with("new file mode");
            if let Some(path) = line.strip_prefix("+++ ").or_else(|| line.strip_prefix("--- ")) {
                // A deleted file's `+++` is `/dev/null`: its name is above.
                if path != "/dev/null" {
                    let path = path.trim_end().trim_matches('"');
                    part.file.path = path.strip_prefix("b/").or_else(|| path.strip_prefix("a/")).unwrap_or(path).into();
                }
            }
        }
        let content = in_hunk && line.starts_with(['+', '-', ' ']);
        part.push(n, line, usize::from(content), content);
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secret_scan::{scan_added, scan_collected, text_files, TextBlock};
    use sha2::{Digest, Sha256};

    // The shared vectors (octopush-api `test/fixtures/sync/`, #1821): texts
    // with what the sync service's check and this app's scanner answer for
    // each. Every key in them is made up and in pieces, joined here.

    /// SHA-256 of the copy from its alphabets on: the note above them is its
    /// own. When the cases change, copy octopush-api's again, byte for byte.
    const VECTORS_SHA256: &str = "8250dee062e93b6217d95174694ff5fd018e3bce89a649faa8aaf831191fe36e";

    struct Vector {
        name: String,
        text: String,
        /// Its made-up random pieces, the key material as written.
        pieces: Vec<String>,
        /// The rule the service refuses it for, and the app's scanner's.
        server: Option<String>,
        app: Option<String>,
    }

    fn vectors_bytes() -> Vec<u8> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/sync-api/detail-secret-vectors.json");
        std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
    }

    /// One piece, written as the file's `about` says.
    fn piece(p: &Value, alphabets: &Value) -> String {
        use base64::Engine;
        if let Some(s) = p.as_str() {
            return s.to_string();
        }
        if let Some(name) = p["chars"].as_str() {
            let of: Vec<char> = alphabets[name].as_str().unwrap().chars().collect();
            return (0..p["n"].as_u64().unwrap() as usize).map(|i| of[(7 * i + 3) % of.len()]).collect();
        }
        let n = p["bytes"].as_u64().unwrap() as usize;
        let mut bytes: Vec<u8> = (0..n).map(|i| ((7 * i + 3) % 256) as u8).collect();
        let head: Vec<u8> = match p["key"].as_str().unwrap() {
            "der" if n < 130 => vec![0x30, (n - 2) as u8],
            "der" if n < 259 => vec![0x30, 0x81, (n - 3) as u8],
            "der" => vec![0x30, 0x82, ((n - 4) >> 8) as u8, (n - 4) as u8],
            "openssh" => b"openssh-key-v1\0".to_vec(),
            _ => Vec::new(),
        };
        bytes[..head.len()].copy_from_slice(&head);
        let mut text = base64::engine::general_purpose::STANDARD.encode(bytes);
        text.truncate(p["cut"].as_u64().map_or(usize::MAX, |c| c as usize));
        let lines: Vec<String> = text.as_bytes().chunks(64).map(|l| String::from_utf8(l.to_vec()).unwrap()).collect();
        lines.join(p["break"].as_str().unwrap())
    }

    fn vectors() -> Vec<Vector> {
        let v: Value = serde_json::from_slice(&vectors_bytes()).unwrap();
        let rule = |r: &Value| r.as_str().map(str::to_string);
        let read = |c: &Value| {
            let pieces: Vec<(bool, String)> =
                c["text"].as_array().unwrap().iter().map(|p| (p.is_object(), piece(p, &v["alphabets"]))).collect();
            Vector {
                name: c["name"].as_str().unwrap().into(),
                text: pieces.iter().map(|(_, t)| t.as_str()).collect(),
                pieces: pieces.into_iter().filter(|(made_up, _)| *made_up).map(|(_, t)| t).collect(),
                server: rule(&c["server"]),
                app: rule(&c["app"]),
            }
        };
        v["cases"].as_array().unwrap().iter().map(read).collect()
    }

    fn vector(name: &str) -> String {
        vectors().into_iter().find(|v| v.name == name).unwrap_or_else(|| panic!("no vector {name}")).text
    }

    fn text(t: &str) -> (String, usize) {
        let mut w = Withholder::new(&[]);
        (w.text(t), w.count())
    }

    fn diff(d: &str) -> (String, usize) {
        let mut w = Withholder::new(&[]);
        (w.diff(d), w.count())
    }

    /// A unified diff that adds `path` with `content`.
    fn adds(path: &str, content: &str) -> String {
        let lines: Vec<String> = content.split('\n').map(|l| format!("+{l}")).collect();
        format!(
            "diff --git a/{path} b/{path}\nindex 1111111..2222222 100644\n--- a/{path}\n+++ b/{path}\n@@ -0,0 +1,{} @@\n{}\n",
            lines.len(),
            lines.join("\n")
        )
    }

    #[test]
    fn the_shared_vectors_are_the_services_copy() {
        let file = String::from_utf8(vectors_bytes()).unwrap();
        let cases = &file[file.find("  \"alphabets\": {").unwrap()..];
        let hash: String = Sha256::digest(cases).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hash, VECTORS_SHA256);
    }

    #[test]
    fn the_scanner_answers_each_vector_as_it_says() {
        for v in vectors() {
            // A diff's added lines, as the guard reads them.
            let t = if v.name == "key-added-in-a-diff" { v.text.replace("\n+", "\n") } else { v.text.clone() };
            let block = TextBlock { label: "sample".into(), text: t, first_line: None, whole_file: false };
            // The first: a value can match a second, wider rule too.
            let first = scan_collected(&text_files(vec![block]), &[]).findings.into_iter().map(|f| f.rule).next();
            assert_eq!(first, v.app, "{}", v.name);
        }
    }

    #[test]
    fn what_either_side_calls_a_credential_is_withheld_and_nothing_else_changes() {
        for v in vectors() {
            let as_text = text(&v.text);
            let as_diff = diff(&adds("src/sample.txt", &v.text));
            // A key-shaped body under a private key's header goes too.
            if v.server.is_none() && v.app.is_none() && v.name != "pem-other-header" {
                assert_eq!(as_text, (v.text.clone(), 0), "{}", v.name);
                assert_eq!(as_diff, (adds("src/sample.txt", &v.text), 0), "{}", v.name);
                continue;
            }
            for (out, count) in [as_text, as_diff] {
                assert!(count > 0 && out.contains(REDACTED), "{}: {count}", v.name);
                for piece in v.pieces.iter().flat_map(|p| p.split('\n')).filter(|p| p.len() >= 16) {
                    assert!(!out.contains(&piece[..16]), "{} keeps a piece of its key", v.name);
                }
            }
        }
    }

    #[test]
    fn a_credential_counts_once_however_many_texts_hold_it() {
        let token = vector("github-app").replace("GH_TOKEN=", "");
        let other = vector("anthropic-api");
        let mut w = Withholder::new(&[]);
        w.text(&format!("token {token}, and again {token}"));
        w.text(&format!("SAMPLE_TOKEN=\"{token}\"")); // the variable's value, quotes and all
        w.diff(&adds("src/a.ts", &format!("const T = \"{token}\";")));
        let mut entry = serde_json::json!({ "kind": "tool_result", "ok": true, "detail": token, "parts": [{ "n": token }] });
        w.entry(&mut entry);
        assert_eq!(w.count(), 1);
        assert_eq!(
            entry,
            serde_json::json!({ "kind": "tool_result", "ok": true, "detail": REDACTED, "parts": [{ "n": REDACTED }] })
        );
        w.text(&other);
        assert_eq!(w.count(), 2);
    }

    #[test]
    fn a_diff_is_read_file_by_file() {
        let env = "DB_PASSWORD=correct-horse-battery\nPORT=3000";
        // The guard's own rule for `.env` files, by the file's name: added,
        // removed, and not in an example or in code.
        let (out, n) = diff(&adds("app/.env", env));
        assert!(out.contains("+DB_PASSWORD=[redacted]\n+PORT=3000") && n == 1, "{out}");
        let removed = adds("app/.env", env).replace("\n+DB", "\n-DB").replace("+++ b/app/.env", "+++ /dev/null");
        assert!(diff(&removed).0.contains("-DB_PASSWORD=[redacted]\n"));
        for path in [".env.example", "deploy/run.sh"] {
            assert_eq!(diff(&adds(path, env)), (adds(path, env), 0), "{path}");
        }
        // One file's name says nothing of the next one's.
        let two = adds("app/.env", "PORT=3000") + &adds("deploy/run.sh", env);
        assert_eq!(diff(&two), (two.clone(), 0));

        // A new file that is a key by its name goes whole, as one line.
        let new = |p: &str| adds(p, "first line\nsecond line").replace("\nindex", "\nnew file mode 100600\nindex");
        let (out, n) = diff(&(new("keys/id_ed25519") + &new("src/a.ts")));
        assert!(out.contains("@@ -0,0 +1,2 @@\n+[redacted]\ndiff --git"), "{out}");
        assert!(out.contains("+first line\n+second line\n") && n == 1, "the next file stays: {out}");

        // A key cut off before its END takes the rest of its file, not the
        // files after it.
        let cut = vector("pem-two-thirds");
        let (out, n) = diff(&(adds("a.txt", &cut) + &adds("b.txt", "kept")));
        assert!(out.ends_with(&adds("b.txt", "kept")) && n == 1, "{out}");
    }

    #[test]
    fn printed_variables_bearer_tokens_and_url_passwords_are_withheld() {
        let value = &vector("github-longer")[4..28];
        for (line, kept) in [
            (format!("DB_PASSWORD={value}"), "DB_PASSWORD=[redacted]".to_string()),
            (format!("$ export API_KEY='{value}' && make"), "$ export API_KEY=[redacted] && make".into()),
            (format!("curl -H 'Authorization: Bearer {value}' /x"), "curl -H 'Authorization: Bearer [redacted]' /x".into()),
            (format!("postgres://app:{value}@db.example:5432/app"), "postgres://app:[redacted]@db.example:5432/app".into()),
        ] {
            assert_eq!(text(&line), (kept, 1), "{line}");
        }
        // Each of these is only one check away from being taken: a stand-in,
        // no digit, one pattern over and over, a password with no digit.
        let ruler = format!("Bearer {}qwrtyup1", "=-".repeat(30));
        for line in [
            "Authorization: Bearer your-token-9876wxyz, or Bearer $TOKEN_FROM_9876WXYZ",
            "Bearer token-goes-here, bearer authentication",
            ruler.as_str(),
            "postgres://postgres:postgres@localhost/app postgres://app:password@localhost/app",
        ] {
            assert_eq!(text(line), (line.to_string(), 0));
        }
        assert_eq!(text("postgres://app:correct-horse-battery@db/app").0, "postgres://app:[redacted]@db/app");
        // In code, a name is no reason: only what the guard would ask about.
        let code = adds("src/a.sh", &format!("DB_PASSWORD={value}"));
        assert_eq!(diff(&code), (code.clone(), 0));
    }

    /// `n` made-up characters: the vectors' `alnum`.
    fn made_up(n: usize) -> String {
        let v: Value = serde_json::from_slice(&vectors_bytes()).unwrap();
        piece(&serde_json::json!({ "chars": "alnum", "n": n }), &v["alphabets"])
    }

    /// Settings, names and references: a credential's word in the name or a
    /// value that looks like something, and nothing to withhold.
    #[test]
    fn ordinary_settings_leave_as_they_are() {
        let random = made_up(43);
        let hex = "3f2a9c1e7b4d4e8fa6c59d0b1e2f3a4c";
        let uuid = "3f2a9c1e-7b4d-4e8f-a6c5-9d0b1e2f3a4c";
        let public = [
            // A path, a resource's name, an id, a digest, a cached thing and
            // a request, told apart by a key that opens nothing.
            format!("S3_KEY=uploads/2026/12/{random} OBJECT_KEY=2026/12/{random}.json S3_KEY=backups/{random}.sql.gz"),
            format!("KMS_KEY_ARN=arn:aws:kms:eu-west-1:274658391027:key/{uuid} KMS_KEY_ID={uuid} AUTH_CLIENT_ID_PROD={random}"),
            format!("SECRET_ARN=arn:aws:secretsmanager:eu-west-1:274658391027:secret:crew-{random}"),
            format!("DEPLOY_KEY_FINGERPRINT=SHA256:{random} SIGNING_KEY_SHA256={hex}"),
            format!("IDEMPOTENCY_KEY={uuid} ORDER_IDEMPOTENCY_KEY={random}"),
            format!("CACHE_KEY=node-modules-{hex} TURBO_CACHE_KEY=linux_node_20.11_{hex} CACHE_KEY={uuid}"),
            format!("SAMPLE_ANON_KEY={random}"),
            format!("SAMPLE_PUBLISHABLE_KEY={random}"),
            format!("SIGNING_PUBLIC_KEY={random}="),
            format!("NEXT_PUBLIC_MAPS_KEY={random}"),
            format!("DEPLOY_KEY=\"ssh-ed25519 {random} crew@build\""),
            format!("PRIVATE_KEY_ID={random}"),
            format!("SIGNING_PUBLIC_KEY_PROD={random} SAMPLE_ANON_KEYS={random}"),
        ];
        let lines = [
            r#"GIT_AUTHOR_NAME="Crew Builder" GIT_AUTHOR_DATE="2026-12-25T10:00:00Z""#,
            "GIT_AUTHOR_EMAIL=crew-builder2026Q4x@build.test GIT_COMMITTER_NAME='Crew Builder'",
            "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/work/repo",
            "GIT_CONFIG_KEY_1=url.https://git.build2026.test/.insteadOf",
            "JIRA_KEY=OCTOPUSH-1818",
            "CACHE_KEY=node-modules-v3-linux",
            "CACHE_KEY=node-modules-v3-linux-2026-12-25",
            "BUILD_KEY=release_1.2.3_arm64_macOs15",
            "SORT_KEY=created_at_desc_2026",
            "PARTITION_KEY=2026-12-25T10:00:00Z",
            "SSH_KEY_PATH=keys/deploy_rsa",
            "DEPLOY_KEY=keys/deploy_ed25519",
            "SSH_KEY=~/.ssh/id_ed25519_q9x4Zr7k2Vn8mB5t KEY=./keys/q9x4Zr7k2Vn8mB5t",
            "KEY_FILE=/etc/ssl/q9x4Zr7k2Vn8mB5t.key SIGNING_KEY=/etc/ssl/q9x4Zr7k2Vn8mB5t.key",
            "API_KEY=process.env.OPENAI_API_KEY",
            "API_KEY=config.vendors.s3UploadKey2026;",
            "ACCESS_TOKEN=settings.oauth2AccessToken",
            "DB_PASSWORD=process.env.DB_PASSWORD",
            "DB_PASSWORD=config.db.password",
            "TOKEN=$GH_TOKEN_q9x4Zr7k2Vn8mB5t API_TOKEN=${{secrets.q9x4Zr7k2Vn8mB5t}}",
            "MAX_TOKENS=200000 TOKEN_COUNT=12739485760213 KEY=12739485760213",
            "TOKENIZER=o200k_base_2024_08_q9x4Zr7k2Vn8mB5t",
            "TOKEN_URL=https://login.build.test/q9x4Zr7k2Vn8mB5t",
            "WEBHOOK_KEY=https://build.test/q9x4Zr7k2Vn8mB5t MIRROR_KEY=git+ssh://build.test/q9x4Zr7k2Vn8mB5t",
            "AUTH_MODE=oauth2-with-pkce-2026 AUTH_ENDPOINT=https://login.build.test/q9x4Zr7k2Vn8mB5t",
            "AUTHOR=crew-q9x4Zr7k2Vn8mB5t",
            "BASIC_AUTH=enabled-for-staging2 API_KEYS=build-cache-v2,node-modules-v3 KEY_PROD=eu-west-1-orders",
            "TEST_KEY_NAME=deploy-key-2026-12 API_KEY_HEADER=X-Sample-Key-2026 SECRET_NAME=prod/db-creds-2026 PASSWORDLESS=q9x4Zr7k2Vn8mB5t",
            "KEYBOARD_LAYOUT=us-q9x4Zr7k2Vn8mB5t",
            "PASSWORD_HINT=first-school-1987 PASSWORD_MIN_LENGTH=16 PASSWORD_POLICY=strict-v2-2026 TOKEN_TTL=86400000",
            "SECRETS_FILE=config/q9x4Zr7k2Vn8mB5t.yml",
            "PRIVATE_REGISTRY=npm.build.test/q9x4Zr7k2Vn8mB5t",
            "PWD=/work/q9x4Zr7k2Vn8mB5t OLDPWD=~/q9x4Zr7k2Vn8mB5t DB_PASSWORD=./q9x4Zr7k2Vn8mB5t",
            r#"-c "DB_PASSWORD=\"/run/secrets/orders\" make""#,
            // Too short, no digit, one pattern over and over, digits alone.
            "API_KEY=q9x4-Zr7k2Vn8mB",
            "GRID_KEY=qWErTYuIOpASdFGhJ",
            "GRID_KEY=9a9a9a9a9a9a9a9a9a9a9a9aqwrtyuio",
            "ORDER_KEY=1273-9485-7602-1384-9571",
            "key=q9x4Zr7k2Vn8mB5t author=crew tokens=twelve-thousand",
        ];
        for line in lines.into_iter().chain(public.iter().map(String::as_str)) {
            assert_eq!(text(line), (line.to_string(), 0));
            // Nor inside another one's quotes.
            if !line.contains('"') {
                let inside = format!("ENV=\"{line}\" make");
                assert_eq!(text(&inside), (inside.clone(), 0));
            }
        }
    }

    #[test]
    fn a_value_that_reads_like_a_credential_is_withheld() {
        let (short, long) = (made_up(24), made_up(43));
        let uuid = "3f2a9c1e-7b4d-4e8f-a6c5-9d0b1e2f3a4c";
        let hex = "3f2a9c1e7b4d4e8fa6c59d0b1e2f3a4c";
        for (name, value) in [
            ("API_KEY", short.as_str()),
            ("API_KEY_2", short.as_str()),
            // What only says which one it is: a version, an environment.
            ("API_KEY_V2", short.as_str()),
            ("API_KEY_PROD", short.as_str()),
            ("API_KEY_CI_TEST_2", short.as_str()),
            ("STRIPE_SECRET_KEY_LIVE", short.as_str()),
            ("DB_PASSWORD_PRODUCTION", "correct-horse-battery"),
            ("DB_PASSWORD_STAGING2", "correct-horse-battery"),
            ("CLIENT_SECRET_DEV", "correct-horse-battery"),
            ("API_KEYS", short.as_str()),
            ("ACCESS_TOKENS", short.as_str()),
            ("REGISTRY_AUTH", short.as_str()),
            // The word anywhere in the name, with a value that reads made up.
            ("DB_PASSWORD_EU", "q9x4Zr7k2V"),
            ("PGPASSWORD_RO", "q9x4Zr7k2V"),
            ("API_KEY_US_EAST_1", short.as_str()),
            ("API_KEY_BACKUP", short.as_str()),
            ("API_KEY2_EU", short.as_str()),
            ("APIKEY_PRIMARY", short.as_str()),
            ("API_SECRET_DEFAULT", short.as_str()),
            ("CLIENT_SECRETS_GOOGLE", short.as_str()),
            ("TOKEN_GITHUB", short.as_str()),
            ("ENCRYPTION_KEY_B64", &format!("{short}==")),
            ("MY_AUTHTOKEN_VALUE", short.as_str()),
            ("MY_AUTH_VALUE", short.as_str()),
            ("MYSQL_PWD_REPLICA", "q9x4Zr7k2V"),
            ("VAULT_SECRET_ID", uuid),
            // Nor does a `/` make a key a path, nor `CACHE` a name.
            ("REDIS_CACHE_KEY", &format!("{short}/{short}=")),
            ("S3_KEY", &format!("{short}/{short}")),
            ("DEPLOY_KEY", &format!("Qx/{short}")),
            ("DEPLOY_KEY", &format!("folder/{short}+Zr=")),
            ("DEPLOY_KEY", &format!("folderQ9x4Z/{short}")),
            ("SSHKEY", short.as_str()),
            // The key of a service that caches, or that keeps requests apart.
            ("TURBO_REMOTE_CACHE_SIGNATURE_KEY", hex),
            ("NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN", hex),
            ("CACHE_ENCRYPTION_KEY", hex),
            ("IDEMPOTENCY_SERVICE_API_KEY", short.as_str()),
            ("PUBLIC_KEY_SERVICE_TOKEN", short.as_str()),
            // One word, a digest's name in it or not.
            ("SAMPLE_OAUTH", short.as_str()),
            ("SAMPLE_HASHKEY", short.as_str()),
            // An address, or a name, and a key: no path.
            ("DEPLOY_TOKEN", &format!("crew@build.test/token:{short}")),
            ("DEPLOY_TOKEN", &format!("agents/token:{short}")),
            ("DEPLOY_TOKEN", &format!("agents/crew@{short}")),
            ("DEPLOY_TOKEN", &format!("crewx4Zr/{short}")),
            ("SESSION_TOKEN", uuid),
            // Hex, with few of its digits in it: under 3.5 bits a character.
            ("SAMPLE_API_KEY", "a3a3f07a7f0a3f73a0f7c1b2d4a3f0a7"),
            ("SAMPLE_SECRET_KEY", "q9x4/Zr7k2+Vn8mB5t/q9x4Zr7k2+Vn8mB5t/q9"),
            ("ACCESS_TOKEN", &format!("eyJh{short}.eyJz{long}.{long}")),
            ("BOT_TOKEN", &format!("{short}.q9x4Zr.{long}")),
            ("SECRET_KEY_BASE", &uuid.replace('-', "").repeat(2)),
            // Dots, a credential's word: a reference in code has both, and
            // is words besides.
            ("DB_PASSWORD", "correct.horse.battery"),
            ("DB_PASSWORD", "our-secret-word"),
            ("DB_PASSWORD", "q9x4Zr.7secretB5t"),
            ("PGPASSWORD", "correct-horse-battery"),
            ("MYSQL_PWD", "correct-horse-battery"),
            ("DB_PASSWD", "correct-horse-battery"),
            ("SAMPLE_CREDENTIAL", "crew:correct-horse"),
            ("CLIENT_SECRET", "correct-horse-battery"),
            ("SAMPLE_CREDENTIALS", "crew:correct-horse"),
        ] {
            assert_eq!(text(&format!("$ {name}={value} make")), (format!("$ {name}=[redacted] make"), 1), "{name}");
            // Quoted, and cut before the quote that closes it.
            assert_eq!(text(&format!("export {name}='{value}'")).0, format!("export {name}=[redacted]"), "{name}");
            assert_eq!(text(&format!("export {name}=\"{value}")).0, format!("export {name}=\"[redacted]"), "{name}");
        }
    }

    /// Each kind of token as its provider's prefix, the public characters
    /// after it and the made-up ones of its own alphabet.
    fn token_kinds() -> Vec<(&'static str, String)> {
        let v: Value = serde_json::from_slice(&vectors_bytes()).unwrap();
        let of = |chars: &str, n: usize| piece(&serde_json::json!({ "chars": chars, "n": n }), &v["alphabets"]);
        let letters: String = made_up(100).chars().filter(char::is_ascii_alphabetic).take(34).collect();
        vec![
            ("sk-ant-", "api03-".to_string() + &of("urlsafe", 95)), ("sk-proj-", of("urlsafe", 90)),
            ("sk-svcacct-", of("urlsafe", 90)), ("sk-admin-", of("urlsafe", 90)), ("sk-or-v1-", of("hex", 64)),
            ("sk-", made_up(48)), ("github_pat_", of("alnum", 22) + "_" + &of("alnum", 59)), ("ghp_", made_up(36)),
            ("gho_", made_up(36)), ("ghu_", made_up(36)), ("ghr_", made_up(36)), ("ghs_", made_up(36)),
            ("ghs_", format!("27465_eyJ{}.eyJ{}.{}", made_up(33), made_up(60), of("urlsafe", 43))),
            ("sk_live_", made_up(24)), ("rk_live_", made_up(24)), ("xoxb-", "27465839102-".to_string() + &made_up(40)),
            ("xapp-", format!("1-A{}-27465839102-{}", of("base32", 10), of("lower", 64))), ("AIza", of("urlsafe", 35)),
            ("xai-", made_up(80)), ("gsk_", made_up(52)), ("hf_", letters), ("glpat-", of("urlsafe", 20)), ("npm_", made_up(36)),
        ]
    }

    #[test]
    fn a_token_the_journal_cut_short_is_withheld() {
        // Around the cut: the end of a string, a written line break before
        // it, a colour, and a stalled stage's notice with words after it.
        let places = [
            ("curl -H 'X-Token: ", ""),
            (r#"{"stdout":"done\n"#, ""),
            ("it printed \u{1b}[32m", "…"),
            ("it printed ", "..."),
            ("timed out — Bash `curl -u crew:", "…` gave no result for 11 minutes"),
        ];
        for (prefix, body) in token_kinds() {
            for (before, after) in places {
                for cut in 0..=body.len() {
                    let hint = format!("{before}{prefix}{}{after}", &body[..cut]);
                    let mut w = Withholder::new(&[]);
                    let sent = w.cut_text(&hint);
                    // A dot it ends in could be the mark's.
                    let dot = if body[..cut].ends_with('.') { "." } else { "" };
                    let kept = if cut < 8 { (hint, 0) } else { (format!("{before}{REDACTED}{dot}{after}"), 1) };
                    assert_eq!((sent, w.count()), kept, "{prefix} cut at {cut}");
                }
            }
            // Eight characters of one in the middle of a text name it.
            let named = format!("{prefix}{} is the one", &body[..8]);
            assert_eq!(Withholder::new(&[]).cut_text(&named), named);
        }

        // As the journal cuts a command, a result and a stalled stage's
        // command: an entry's strings and a stage's error.
        let body = made_up(36);
        let command = format!("curl https://api.build.test/v1/orders?page=2 -H 'Accept: application/json' -H 'X-Token: ghp_{body}'");
        let hint = crate::orchestrator::live::tool_hint(&serde_json::json!({ "command": command }));
        for cut in [hint, crate::orchestrator::live::summarize(&command)] {
            assert!(cut.contains(&body[..20]) && !cut.contains(&body), "{cut}");
            let mut entry = serde_json::json!({ "kind": "tool", "hint": cut });
            Withholder::new(&[]).entry(&mut entry);
            assert!(entry["hint"].as_str().unwrap().ends_with("-H 'X-Token: [redacted]"), "{entry}");
        }
    }

    #[test]
    fn names_that_start_like_a_token_stay_and_so_do_stand_ins() {
        for line in [
            "npm run lint && echo $npm_config_registry", "echo $npm_lifecycle_event2", "git switch npm_and_yarn-7d0b5b1f2a",
            "cat npm_README.md", "code src/sk-Slider.tsx", "pip install hf_transfer", "serve hf_Llama-3.1-8B-Instruct",
            "pip install sk-learn-contrib-1.2.3", "crews run on xai-grok-2-latest", "git switch glpat-rotation-2026",
            "GH_TOKEN=ghp_xxxxxxxxxxxxxxxx", "put it in as glpat-YOUR-TOKEN-HERE", "put it in as ghp_AAAAAAAAAAAA",
            r#"{"api_key":"your-key-here"#, r#"{"api_key":"$GH_KEY_q9x4Zr7k"#, r#"{"secret_name":"deploy-key-2026"#,
        ] {
            for line in [line.to_string(), format!("Bash `{line}…` gave no result")] {
                assert_eq!(Withholder::new(&[]).cut_text(&line), line);
            }
        }
    }

    #[test]
    fn a_value_whose_quote_was_cut_is_withheld() {
        let value = made_up(49).split_off(6); // its first six are a word's
        for before in [r#"{"api_key": ""#, "const apiKey = '", r#""client_secret":""#, r#"export SAMPLE_API_KEY=""#, r#"export DEPLOY_KEY=""#, "access_token: '"] {
            for cut in 0..=43 {
                for after in ["", "…", "…` gave no result for 11 minutes"] {
                    let hint = format!("{before}{}{after}", &value[..cut]);
                    let kept = if cut < 8 { hint.clone() } else { format!("{before}{REDACTED}{after}") };
                    assert_eq!(Withholder::new(&[]).cut_text(&hint), kept);
                }
            }
        }
        // An unquoted one before the mark of a cut, and a password.
        for (hint, kept) in [
            ("Bash `API_KEY=q9x4Zr7k2…` gave no result", "Bash `API_KEY=[redacted]…` gave no result"),
            ("Bash `DB_PASSWORD=correct-h…` gave no result", "Bash `DB_PASSWORD=[redacted]…` gave no result"),
            ("Bash `DB_PASSWORD='correct h…` gave no result", "Bash `DB_PASSWORD='[redacted]…` gave no result"),
            ("Bash `CACHE_KEY=node-modules-v3…` gave no result", "Bash `CACHE_KEY=node-modules-v3…` gave no result"),
        ] {
            assert_eq!(Withholder::new(&[]).cut_text(hint), kept);
        }
    }

    #[test]
    fn a_cut_value_that_holds_an_encoded_character_is_withheld() {
        let value = "q9x4%40Zr7k2%2FVn8mB5tQd";
        for (before, known) in [(r#"{"api_key": ""#, false), (r#"\n{"api_key":\t""#, false), ("it printed ", true)] {
            let known = if known { vec![KnownSecret::new("sample", value)] } else { Vec::new() };
            for after in ["", "…", "...", "…` gave no result for 11 minutes"] {
                for cut in 13..value.len() {
                    let hint = format!("{before}{}{after}", &value[..cut]);
                    assert_eq!(Withholder::new(&known).cut_text(&hint), format!("{before}{REDACTED}{after}"));
                }
            }
        }
    }

    #[test]
    fn a_cut_value_is_withheld_whole_whatever_stands_before_or_in_it() {
        let (value, token) = (made_up(30), ["gh", "p_", &made_up(36)].concat());
        for (hint, kept) in [
            // Its name goes with the value before it; a token inside it; and a
            // written tab, which elsewhere reads as spaces.
            (r#"{"password": "q9x4Zr\t7k2Vn8mB5t"#.into(), r#"{"password": "[redacted]"#.into()),
            (format!(r#"API_SECRET_HASH={value},\napi_key: "{value}"#), r#"API_SECRET_HASH=[redacted] "[redacted]"#.to_string()),
            (format!(r#"ok\n{{"api_key": "q9x4Zr7k2%22{token}"#), r#"ok\n{"api_key": "[redacted]"#.into()),
        ] {
            for hint in [hint.clone(), format!("first line\n{hint}…")] {
                let sent = Withholder::new(&[]).cut_text(&hint);
                let mark = if hint.ends_with('…') { ("first line\n", "…") } else { ("", "") };
                assert_eq!(sent, format!("{}{kept}{}", mark.0, mark.1));
            }
        }
    }

    #[test]
    fn a_token_cut_short_right_after_a_saved_credential_is_withheld() {
        // It starts a word only once what stands before it is gone.
        let known = [KnownSecret::new("sample", "plain-words-only-key")];
        let hint = format!("it printed plain-words-only-key{}{}", ["gh", "p_"].concat(), &made_up(36)[..12]);
        let mut w = Withholder::new(&known);
        assert_eq!((w.cut_text(&hint), w.count()), (format!("it printed {REDACTED}{REDACTED}"), 2));
    }

    #[test]
    fn an_assignment_inside_another_ones_quotes_is_read() {
        let v = made_up(24);
        for (line, kept) in [
            (format!(r#"ENV="API_KEY={v} make""#), r#"ENV="API_KEY=[redacted] make""#),
            (format!("export OPTS='-e API_KEY=\"{v}\" -e PORT=3000'"), "export OPTS='-e API_KEY=[redacted] -e PORT=3000'"),
            (format!(r#"RUN="sh -c 'DB_PASSWORD=our-secret-word make'" OPTS="API_KEY={v}""#), r#"RUN="sh -c 'DB_PASSWORD=[redacted] make'" OPTS="API_KEY=[redacted]""#),
            // What follows a value whose quotes cross another's.
            (format!(r#"A='B="c' API_KEY={v} D="e""#), r#"A='B="c' API_KEY=[redacted] D="e""#),
        ] {
            assert_eq!(text(&line).0, kept);
        }
        for line in [r#"ENV="API_KEY=$SAMPLE_API_KEY make""#, r#"ENV="API_KEY=your-key-here CACHE_KEY=node-modules-v3 make""#, r#"DOCS="set API_KEY=process.env.API_KEY""#] {
            assert_eq!(text(line).0, line);
        }
        // A long line of them is read once, not once for each.
        for long in ["a=".repeat(200_000), r#"a="b='"#.repeat(80_000)] {
            assert_eq!(text(&long).0, long);
        }
    }

    #[test]
    fn a_urls_password_and_an_aws_secret_cut_short_are_withheld() {
        let v: Value = serde_json::from_slice(&vectors_bytes()).unwrap();
        let secret = piece(&serde_json::json!({ "chars": "base64", "n": 40 }), &v["alphabets"]).split_off(6);
        for (before, value) in [
            ("psql postgres://app:", "correct-horse-battery"),
            ("git clone HTTPS://crew:", &made_up(24)),
            ("git clone https://crew:", "correct%40horse%2Fbattery"),
            ("aws_secret_access_key = ", secret.as_str()),
            (r#"{"SecretAccessKey": ""#, secret.as_str()),
            (r#"{\"SecretAccessKey\":\""#, secret.as_str()),
            (r#"{\"api_key\":\""#, secret.as_str()),
            ("密钥api_key: \"", secret.as_str()),
        ] {
            for cut in 0..value.len() {
                for after in ["", "…` gave no result for 11 minutes"] {
                    let hint = format!("{before}{}{after}", &value[..cut]);
                    let kept = if cut < 8 { hint.clone() } else { format!("{before}{REDACTED}{after}") };
                    assert_eq!(Withholder::new(&[]).cut_text(&hint), kept);
                }
            }
        }
        for line in [
            "curl http://localhost:3000", "curl http://localhost:5173?debug=true", "open http://localhost:5173#orders-page",
            "ran on http://localhost:5173-in-the-crew", "curl http://[::1]:30000000", "docker://node:20-alpine-3.19", "OCI://node:20-alpine-3.19",
            "psql postgres://app:your-password-here", "psql postgres://app:$SAMPLE_DB_PASSWORD",
            r#"let hosts = [("a", "http://localhost:5000".to_string())]"#, r#"{\"url\":\"http://localhost:5000\",\"on\":true"#,
            "aws_secret_access_key = readFromVault", "aws_secret_access_key = your/secret/here",
            "aws_secret_access_key = sample1Secret2here3",
        ] {
            assert_eq!(Withholder::new(&[]).cut_text(line), line);
        }
    }

    #[test]
    fn a_string_as_long_as_the_journal_keeps_reads_as_cut() {
        // A short unquoted value says nothing by itself, but where the
        // journal stops it is what is left of one.
        for keeps in [HINT_CHARS, NOTICE_CHARS] {
            for (longer, kept) in [(0, "API_KEY=[redacted]"), (1, "API_KEY=q9x4Zr7k2")] {
                let before = "é".repeat(keeps - " API_KEY=q9x4Zr7k2".len() + longer);
                let mut entry = serde_json::json!({ "kind": "tool", "hint": format!("{before} API_KEY=q9x4Zr7k2") });
                Withholder::new(&[]).entry(&mut entry);
                assert_eq!(entry["hint"], format!("{before} {kept}"));
            }
            // One that ends in a mark of its own is read as it is too.
            let before = "é".repeat(keeps - r#" "api_key": "q9x4Zr7k2V..."#.len());
            let mut entry = Value::String(format!(r#"{before} "api_key": "q9x4Zr7k2V..."#));
            Withholder::new(&[]).entry(&mut entry);
            assert_eq!(entry, format!(r#"{before} "api_key": "[redacted]..."#));
            // Nothing there: the string as it was, a mark of its own too.
            for full in ["x ".repeat(keeps / 2), "é".repeat(keeps - 1) + "…"] {
                let mut entry = Value::String(full.clone());
                Withholder::new(&[]).entry(&mut entry);
                assert_eq!(entry, full);
            }
        }
    }

    #[test]
    fn a_token_right_after_any_other_text_is_withheld() {
        for (prefix, body) in token_kinds() {
            for before in ["密钥", "clé", "?key%3D", "?key=x%26t%3d", r#"{\u0022token\u0022:\u0022"#, r"\\u003d", r"done\n"] {
                let whole = format!("{before}{prefix}{body} ok");
                let mut w = Withholder::new(&[]);
                assert_eq!((w.text(&whole), w.count()), (format!("{before}{REDACTED} ok"), 1), "{prefix}");
                let cut = format!("{before}{prefix}{}…", &body[..12]);
                assert_eq!(Withholder::new(&[]).cut_text(&cut), format!("{before}{REDACTED}…"), "{prefix}");
            }
        }
        for (line, kept) in [
            ("密钥API_KEY=q9x4Zr7k2Vn8mB5t", "密钥API_KEY=[redacted]"),
            ("令牌Bearer q9x4Zr7k2Vn8mB5t", "令牌Bearer [redacted]"),
            (r#"密钥API_KEY="q9x4Zr7k2Vn8mB5t"#, r#"密钥API_KEY="[redacted]"#),
            (r#"-c \"API_KEY=\"q9x4Zr7k2Vn8mB5t"#, r#"-c \"API_KEY=\"[redacted]"#),
            // The same one twice, its quotes escaped once.
            (r#"API_KEY=\"q9x4Zr7k2Vn8mB5t\" API_KEY=q9x4Zr7k2Vn8mB5t"#, "API_KEY=[redacted] API_KEY=[redacted]"),
            // A word that goes on isn't one.
            ("clé_API_KEYS_q9x4Zr7k2Vn8mB5t", "clé_API_KEYS_q9x4Zr7k2Vn8mB5t"),
        ] {
            let (sent, withheld) = text(line);
            assert_eq!((sent.as_str(), withheld > 1), (kept, false));
        }
    }

    #[test]
    fn a_saved_credential_cut_short_is_withheld_from_half_of_it_on() {
        // No rule knows it. Never under 12 characters, whatever its length.
        for (saved, from) in [("plain-words-only-key-of-mine", 14), ("plain-words-only-key-of-min", 14), ("fourteen-chars", 12)] {
            let known = [KnownSecret::new("sample", saved)];
            for cut in 1..=saved.len() {
                for after in ["", "…", "…` gave no result"] {
                    let hint = format!("it printed {}{after}", &saved[..cut]);
                    let kept = if cut < from { hint.clone() } else { format!("it printed {REDACTED}{after}") };
                    assert_eq!(Withholder::new(&known).cut_text(&hint), kept, "{cut}");
                }
            }
        }
    }

    #[test]
    fn a_token_and_what_a_cut_left_of_it_count_once() {
        let token = |tail: &str| ["gh", "p_", &made_up(34), tail].concat();
        let (one, other) = (token("Q2"), token("R3"));
        let mut run = Withholder::new(&[]);
        run.cut_text(&format!("printed {}", &one[..30]));
        run.cut_text(&format!("printed {}", &one[..20]));
        assert_eq!(run.count(), 1);
        run.text(&format!("{one} and {other}"));
        assert_eq!(run.count(), 2);
        // The same across a run's two uploads, in either order.
        let mut detail = Withholder::new(&[]);
        detail.cut_text(&format!("printed {}", &one[..25]));
        let (run, detail) = (run.into_seen(), detail.into_seen());
        assert_eq!((run.count_with(&detail), detail.count_with(&run)), (2, 2));
        assert_eq!(detail.count_with(&Seen::default()), 1);
    }

    #[test]
    fn an_unfinished_example_key_leaves_the_rest_of_a_plan() {
        let key = vector("openssh");
        let lines: Vec<&str> = key.lines().collect();
        let (header, body) = (lines[0], lines[1]);
        let rest = "2. Run the deploy.\n\n3. Check it, then say Done\nDone";
        for example in [
            format!("{header}\n{body}"),
            format!("{header}\n{body}\n{body}\nQzE9Pg=="),
            format!("{header}\n\nComment: an example\n\n{body}"),
            format!("{header}\\n{body}"),
        ] {
            assert_eq!(text(&format!("1. Write it:\n{example}\n{rest}")), (format!("1. Write it:\n[redacted]\n{rest}"), 1), "{example}");
            // In a diff too, and before a whole key, which ends by itself.
            let plan = adds("PLAN.md", &format!("{example}\n{rest}\n{}\nlast", vector("ec-pkcs8")));
            let head = &plan[..plan.find(" @@\n").unwrap() + 4];
            let added = rest.replace('\n', "\n+");
            assert_eq!(diff(&plan), (format!("{head}[redacted]\n+{added}\n[redacted]\n+last\n"), 2), "{example}");
        }
        // A word right under it is the plan's.
        assert_eq!(text(&format!("{header}\n{body}\nThen")).0, "[redacted]\nThen");
        // Lines a format escaped are its own too.
        let part = |n: usize| made_up(n * 15)[(n - 1) * 15..].to_string();
        let escaped = [part(1), part(2), part(3)].join("\\/");
        assert_eq!(text(&format!("{header}\n{body}\n{escaped}\n{escaped}\n{rest}")).0, format!("[redacted]\n{rest}"));
        // One in a diff takes no line of the next file, where another ends.
        let end = lines[lines.len() - 1];
        let next = adds("b.txt", &format!("kept\n{body}\n{end}\nlast"));
        let (out, _) = diff(&(adds("a.txt", &format!("{header}\n{body}")) + &next));
        assert!(out.ends_with(&adds("b.txt", "kept\n@@\nlast").replace("+@@", REDACTED).replace("+1,3 @@", "+1,4 @@")), "{out}");
        // One with lines left out still goes through its END.
        let elided = format!("{header}\n{body}\n...\n{}\n{rest}", lines[lines.len() - 1]);
        assert_eq!(text(&elided).0, format!("[redacted]\n{rest}"));
    }

    #[test]
    fn colour_codes_hide_nothing_and_stay() {
        let token = vector("github-app").replace("GH_TOKEN=", "");
        let value = made_up(24);
        let (on, off) = ("\u{1b}[1;32m", "\u{1b}[0m");
        for (line, kept) in [
            (format!("{on}{token}{off} ok"), format!("{on}[redacted]{off} ok")),
            (format!("\\u001b[32m{token}\\u001b[0m"), "\\u001b[32m[redacted]\\u001b[0m".into()),
            (format!("{on}\"api_key\"{off}: {on}\"{value}\"{off}"), format!("{on}\"api_key\"{off}: {on}\"[redacted]\"{off}")),
            (format!("Authorization: Bearer {on}{value}{off}"), format!("Authorization: Bearer {on}[redacted]{off}")),
            (format!("API_KEY={on}{value}{off}"), "API_KEY=[redacted]".into()),
        ] {
            assert_eq!(text(&line), (kept, 1), "{line}");
        }
        // The same value with and without its colour is one.
        assert_eq!(text(&format!("API_KEY={value}\nAPI_KEY={on}{value}{off}")).1, 1);
        let key = vector("ec-pkcs8");
        let coloured: Vec<String> = key.lines().map(|l| format!("{on}{l}{off}")).collect();
        assert_eq!(text(&format!("before\n{}\nafter", coloured.join("\n"))), ("before\n[redacted]\nafter".into(), 1));
        for line in [format!("{on}PASS{off} KEY=1 CACHE_KEY={on}node-modules-v3-linux{off}"), format!("{on}no KEY here{off}")] {
            assert_eq!(text(&line), (line.clone(), 0));
        }
    }

    #[test]
    fn every_pair_on_a_line_is_withheld() {
        // Two AWS ids with their secrets, as a one-line export prints them.
        let v: Value = serde_json::from_slice(&vectors_bytes()).unwrap();
        let of = |chars: &str, n: usize| piece(&serde_json::json!({ "chars": chars, "n": n }), &v["alphabets"]);
        let id = |tail: &str| ["AK", "IA", &of("base32", 14), tail].concat();
        let secret = |tail: &str| of("base64", 38) + tail;
        let line = format!("{},{};{},{}", id("Q2"), secret("k7"), id("R3"), secret("m8"));
        assert_eq!(text(&line).0, "[redacted],[redacted];[redacted],[redacted]");
        assert_eq!(diff(&adds("a.csv", &line)).0, adds("a.csv", "[redacted],[redacted];[redacted],[redacted]"));
    }

    #[test]
    fn ordinary_code_leaves_as_it_is() {
        for (path, code) in [
            ("src-tauri/src/sync.rs", include_str!("sync.rs")),
            ("src-tauri/src/settings.rs", include_str!("settings.rs")),
            ("src-tauri/src/commands.rs", include_str!("commands.rs")),
        ] {
            assert_eq!(diff(&adds(path, code)), (adds(path, code), 0), "{path}");
            assert_eq!(text(code), (code.to_string(), 0), "{path} as text");
        }
    }

    #[test]
    fn a_saved_credential_is_withheld_wherever_it_is() {
        // No rule knows this one: only that it is yours.
        let known = [KnownSecret::new("your sample API key", "plain-words-only-key")];
        let mut w = Withholder::new(&known);
        assert_eq!(w.text("it printed plain-words-only-key, plain-words-only-key"), "it printed [redacted], [redacted]");
        assert_eq!(w.diff(&adds("tests/a.ts", "a(\"plain-words-only-key\")")), adds("tests/a.ts", "a(\"[redacted]\")"));
        assert_eq!(w.count(), 1);
    }

    #[test]
    fn what_the_rules_still_flag_after_a_pass_is_withheld_whole() {
        let token = vector("github-app").replace("GH_TOKEN=", "");
        // Withholding the token spells out another credential.
        let known = [KnownSecret::new("sample", "[redacted].and.more")];
        let mut w = Withholder::new(&known);
        assert_eq!(w.text(&format!("kept\nuse {token}.and.more, please\nkept")), "kept\n[redacted]\nkept");
        // It never ends: the text goes whole.
        let known = [KnownSecret::new("sample", "redacted")];
        assert_eq!(Withholder::new(&known).text(&format!("kept\nuse {token} please")), REDACTED);
    }

    #[test]
    fn every_place_a_rule_finds_a_value_is_told() {
        // The same value twice on a line is one finding, in two places.
        let token = vector("github-app").replace("GH_TOKEN=", "");
        let line = format!("{token} {token}");
        let file = AddedFile { path: "a.ts".into(), lines: vec![(1, line)], ..Default::default() };
        assert_eq!(scan_added(std::slice::from_ref(&file), &[]).len(), 1);
        let spots = secret_scan::credential_spots(&[file], &[]);
        assert_eq!(spots.len(), 1);
        assert_eq!(spots[0].at, [(0, 0..40), (0, 41..81)]);
    }

    #[test]
    fn the_largest_diff_is_read_in_linear_time() {
        let started = std::time::Instant::now();
        // A stage's diff is stored up to 512 KB: 40,000 short lines, then one
        // long line of keys.
        let short = adds("src/a.ts", &"const a = \"b\";\n".repeat(40_000));
        assert_eq!(diff(&short).1, 0);
        let token = vector("github-app").replace("GH_TOKEN=", "");
        let long = adds("src/a.ts", &format!("{token} ").repeat(12_000));
        let (out, n) = diff(&long);
        assert!(n == 1 && !out.contains(&token));
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "took {:?}", started.elapsed());
    }
}
