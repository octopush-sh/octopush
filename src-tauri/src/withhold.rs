//! The copy of a run's text that history sync uploads, with its credentials
//! withheld (#1818).
//!
//! A run's task can hold a key someone pasted; a crew's journals, artifacts
//! and diffs can too: a command printed one, a stage wrote one into a file.
//! Before a run leaves this Mac, every text of it goes through here, what
//! travels with its figures and its detail alike, and what the Secret guard's
//! rules recognise as a credential is replaced by [`REDACTED`]. The rules are the
//! guard's own ([`secret_scan::credential_spots`], the credentials you saved
//! in Octopush included), whatever the guard's switch says, and private keys
//! go whole, header to END, as in a findings report
//! ([`crate::findings::withhold_keys`]). Two things are read more widely than
//! a commit is: a bearer token, a URL's password and, outside a diff, a
//! credential-named `UPPER_SNAKE` variable's value
//! ([`secret_scan::carried_credentials`]).
//!
//! A diff is read file by file, so a rule that goes by a file's name (an
//! `.env` file, an MCP config, a test) judges each part as the guard would.
//! The rules want whole lines: a text is withheld before it is cut to size.
//! Nothing here writes: the run on this Mac keeps its original text.

use crate::findings::withhold_keys;
use crate::secret_scan::{self, AddedFile, KnownSecret, REDACTED};
use serde_json::Value;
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
/// and its detail are uploaded apart.
pub type Seen = HashSet<u64>;

/// What [`Seen`] is hashed with: random at each launch, and in memory only,
/// as the hashes are.
static HASHER: LazyLock<RandomState> = LazyLock::new(RandomState::new);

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

impl Cut {
    fn range(range: Range<usize>) -> Self {
        Cut::Ranges(vec![range])
    }
}

impl<'a> Withholder<'a> {
    pub fn new(known: &'a [KnownSecret]) -> Self {
        Withholder { known, seen: Seen::new() }
    }

    /// How many different credentials were withheld so far.
    pub fn count(&self) -> usize {
        self.seen.len()
    }

    /// Which ones, to count with those of the run's other upload.
    pub fn into_seen(self) -> Seen {
        self.seen
    }

    fn saw(&mut self, value: &str) {
        self.seen.insert(HASHER.hash_one(value.trim_matches(['"', '\'', ' '])));
    }

    /// `text` (a task, a name, a journal entry, an artifact, an error) with
    /// its credentials withheld.
    pub fn text(&mut self, text: &str) -> String {
        self.withhold(text, false)
    }

    /// `diff`, a unified diff of any number of files, with its credentials
    /// withheld.
    pub fn diff(&mut self, diff: &str) -> String {
        self.withhold(diff, true)
    }

    /// A journal entry with the credentials of every string in it withheld.
    /// Its keys are the app's own words, not the crew's.
    pub fn entry(&mut self, entry: &mut Value) {
        match entry {
            Value::String(s) if s.len() >= MIN_LEN => *s = self.text(s),
            Value::Array(items) => items.iter_mut().for_each(|v| self.entry(v)),
            Value::Object(fields) => fields.values_mut().for_each(|v| self.entry(v)),
            _ => {}
        }
    }

    fn withhold(&mut self, text: &str, is_diff: bool) -> String {
        if text.len() < MIN_LEN {
            return text.to_string();
        }
        let mut text = self.without_keys(text, is_diff);
        for read in 0..MAX_READS {
            let mut cuts = self.cuts(&text, is_diff);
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
    /// through the end of its text: in a diff, of its file's part.
    fn without_keys(&mut self, text: &str, is_diff: bool) -> String {
        if !text.contains("KEY") {
            return text.to_string();
        }
        const NEXT_FILE: &str = "\ndiff --git ";
        let parts: Vec<&str> = if is_diff { text.split(NEXT_FILE).collect() } else { vec![text] };
        let parts: Vec<String> = parts.into_iter().map(|p| withhold_keys(p, &mut |key| self.saw(key))).collect();
        parts.join(NEXT_FILE)
    }

    /// What the rules flag in `text`, by line.
    fn cuts(&self, text: &str, is_diff: bool) -> BTreeMap<usize, Cut> {
        let parts = if is_diff { diff_files(text) } else { vec![Part::plain(text)] };
        let mut cuts = BTreeMap::new();
        let mut add = |line: usize, range: Range<usize>| match cuts.entry(line).or_insert_with(|| Cut::Ranges(Vec::new())) {
            Cut::Ranges(ranges) => ranges.push(range),
            Cut::Line => {}
        };
        for (n, line) in text.split('\n').enumerate() {
            for range in secret_scan::carried_credentials(line, !is_diff) {
                add(n, range);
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

    /// SHA-256 of the copy. When it changes, copy octopush-api's file again,
    /// byte for byte.
    const VECTORS_SHA256: &str = "063ef3ad5ecdccd2ae586166d9ab1b795ff770c63bd643ef2720ddff235b954d";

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
        let hash: String = Sha256::digest(vectors_bytes()).iter().map(|b| format!("{b:02x}")).collect();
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
        for line in [
            "MAX_TOKENS=200000 AUTH_MODE=none KEY_FILE=/etc/ssl/sample.key TOKEN=$GH_TOKEN",
            "NEXT_PUBLIC_API_KEY=sample-public-value",
            "key=workspace-item author=sample-person tokens=twelve-thousand",
            "Authorization: Bearer $TOKEN, Bearer <your-token>, Bearer token-goes-here, bearer authentication",
            "postgres://postgres:postgres@localhost/app postgres://app:password@localhost/app",
        ] {
            assert_eq!(text(line), (line.to_string(), 0));
        }
        // In code, a name is no reason: only what the guard would ask about.
        let code = adds("src/a.sh", &format!("DB_PASSWORD={value}"));
        assert_eq!(diff(&code), (code.clone(), 0));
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
