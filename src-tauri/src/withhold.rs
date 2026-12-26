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
//! ([`secret_scan::carried_credentials`]); a token the journal cut short
//! ([`secret_scan::cut_credential`]); and a terminal's colour codes, which
//! read as spaces.
//!
//! A diff is read file by file, so a rule that goes by a file's name (an
//! `.env` file, an MCP config, a test) judges each part as the guard would.
//! The rules want whole lines: a text is withheld before it is cut to size.
//! Nothing here writes: the run on this Mac keeps its original text.

use crate::findings::{withhold_keys, Unfinished};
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
        let value = secret_scan::without_colours(value);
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

    /// A journal entry with the credentials of every string in it withheld,
    /// one the journal cut short at a string's end included.
    /// Its keys are the app's own words, not the crew's.
    pub fn entry(&mut self, entry: &mut Value) {
        match entry {
            Value::String(s) if s.len() >= MIN_LEN => {
                *s = self.text(s);
                if let Some(at) = secret_scan::cut_credential(&secret_scan::colours_as_spaces(s), self.known) {
                    self.saw(&s[at..]);
                    s.replace_range(at.., REDACTED);
                }
            }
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
        let public = [
            format!("SAMPLE_ANON_KEY={random}"),
            format!("SAMPLE_PUBLISHABLE_KEY={random}"),
            format!("SIGNING_PUBLIC_KEY={random}="),
            format!("NEXT_PUBLIC_MAPS_KEY={random}"),
            format!("DEPLOY_KEY=\"ssh-ed25519 {random} crew@build\""),
            format!("PRIVATE_KEY_ID={random}"),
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
            "AUTH_MODE=oauth2-pkce-q9x4Zr7k2Vn8mB5t",
            "AUTHOR=crew-q9x4Zr7k2Vn8mB5t",
            "KEYBOARD_LAYOUT=us-q9x4Zr7k2Vn8mB5t",
            "PASSWORD_HINT=first-q9x4Zr7k2Vn8mB5t",
            "SECRETS_FILE=config/q9x4Zr7k2Vn8mB5t.yml",
            "PRIVATE_REGISTRY=npm.build.test/q9x4Zr7k2Vn8mB5t",
            "PWD=/work/q9x4Zr7k2Vn8mB5t OLDPWD=~/q9x4Zr7k2Vn8mB5t DB_PASSWORD=./q9x4Zr7k2Vn8mB5t",
            // Too short, no digit, one pattern over and over, digits alone.
            "API_KEY=q9x4-Zr7k2Vn8mB",
            "GRID_KEY=qWErTYuIOpASdFGhJ",
            "GRID_KEY=9a9a9a9a9a9a9a9a9a9a9a9aqwrtyuio",
            "ORDER_KEY=1273-9485-7602-1384-9571",
            "key=q9x4Zr7k2Vn8mB5t author=crew tokens=twelve-thousand",
        ];
        for line in lines.into_iter().chain(public.iter().map(String::as_str)) {
            assert_eq!(text(line), (line.to_string(), 0));
        }
    }

    #[test]
    fn a_value_that_reads_like_a_credential_is_withheld() {
        let (short, long) = (made_up(24), made_up(43));
        let uuid = "3f2a9c1e-7b4d-4e8f-a6c5-9d0b1e2f3a4c";
        for (name, value) in [
            ("API_KEY", short.as_str()),
            ("API_KEY_2", short.as_str()),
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
            ("CLIENT_SECRET", "correct-horse-battery"),
            ("SAMPLE_CREDENTIALS", "crew:correct-horse"),
        ] {
            assert_eq!(text(&format!("$ {name}={value} make")), (format!("$ {name}=[redacted] make"), 1), "{name}");
            // Quoted, and cut before the quote that closes it.
            assert_eq!(text(&format!("export {name}='{value}'")).0, format!("export {name}=[redacted]"), "{name}");
            assert_eq!(text(&format!("export {name}=\"{value}")).0, format!("export {name}=\"[redacted]"), "{name}");
        }
    }

    #[test]
    fn a_token_the_journal_cut_short_is_withheld() {
        let body = made_up(100);
        for (prefix, len) in [
            ("sk-ant-api03-", 95), ("sk-proj-", 90), ("sk-or-v1-", 64), ("sk-", 48), ("github_pat_", 82), ("ghp_", 36),
            ("ghs_", 36), ("sk_live_", 24), ("xoxb-27465839102-", 40), ("xapp-1-", 60), ("AIza", 35), ("xai-", 80),
            ("gsk_", 52), ("hf_", 34), ("glpat-", 20), ("npm_", 36),
        ] {
            for cut in 0..=len {
                let hint = format!("curl -H 'X-Token: {prefix}{}", &body[..cut]);
                let mut entry = serde_json::json!({ "kind": "tool", "hint": hint });
                let mut w = Withholder::new(&[]);
                w.entry(&mut entry);
                let sent = entry["hint"].as_str().unwrap();
                let kept = sent.strip_prefix("curl -H 'X-Token: ").unwrap();
                assert!(kept == REDACTED && w.count() == 1 || cut < 8 && *sent == hint, "{prefix} cut at {cut}: {kept}");
            }
            // Eight characters of one in the middle of a text name it.
            let named = serde_json::json!({ "text": format!("{prefix}{} is the one", &body[..8]) });
            let mut entry = named.clone();
            Withholder::new(&[]).entry(&mut entry);
            assert_eq!(entry, named);
        }

        // As the journal cuts them, and as it marks a cut.
        let command = format!("curl https://api.build.test/v1/orders?page=2 -H 'Accept: application/json' -H 'X-Token: ghp_{}'", &body[..36]);
        let hint = crate::orchestrator::live::tool_hint(&serde_json::json!({ "command": command }));
        let result = crate::orchestrator::live::summarize(&command);
        let coloured = hint.replace("ghp_", "\u{1b}[32mghp_");
        for cut in [hint.clone(), result, format!("{hint}…"), format!("{hint}..."), coloured] {
            assert!(cut.contains(&body[..20]) && !cut.contains(&body[..36]), "{cut}");
            let mut entry = Value::String(cut);
            Withholder::new(&[]).entry(&mut entry);
            let sent = entry.as_str().unwrap().replace("\u{1b}[32m", "");
            assert!(sent.ends_with("-H 'X-Token: [redacted]"), "{sent}");
        }

        // A saved one that no rule knows, from half of it on.
        let known = [KnownSecret::new("sample", "plain-words-only-key-of-mine")];
        for cut in 1..=28 {
            let mut entry = Value::String(format!("it printed {}", &"plain-words-only-key-of-mine"[..cut]));
            let before = entry.clone();
            Withholder::new(&known).entry(&mut entry);
            assert!(if cut < 14 { entry == before } else { entry == "it printed [redacted]" }, "{cut}: {entry}");
        }

        // Names that only start like a token, and stand-ins.
        for line in [
            "npm run lint && echo $npm_config_registry", "echo $npm_lifecycle_event2", "pip install hf_transfer",
            "pip install sk-learn-contrib-1.2.3", "crews run on xai-grok-2-latest", "GH_TOKEN=ghp_xxxxxxxxxxxxxxxx",
            "put it in as ghp_YOUR_TOKEN_HERE", "put it in as ghp_AAAAAAAAAAAA",
        ] {
            let mut entry = Value::String(line.into());
            Withholder::new(&[]).entry(&mut entry);
            assert_eq!(entry, line);
        }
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
