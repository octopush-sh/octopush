//! Secret guard (#730): a local, offline check that keeps a crew's
//! credentials out of a commit, a push and a pull request.
//!
//! The sandbox stops writes OUTSIDE the worktree. It can't stop an agent that
//! read a key (from `.env`, a config file) writing it into a tracked file
//! INSIDE the worktree. This module scans only what is about to leave: the
//! added lines of the staged diff (commit), of the commits being pushed (push,
//! PR) or of the worktree's changes against its base (a crew's Action stage).
//!
//! Rules favour precision over recall: provider key prefixes with their real
//! lengths, AWS access key ids only next to a secret key, PEM private keys
//! only with key material under the header, `.env` files and MCP configs'
//! `env` entries only for credential-named variables, a few files by name
//! (`id_rsa`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`,
//! `.claude/settings.local.json`), an entropy-gated
//! generic assignment rule (with its own path for 32+ char hex values) kept
//! out of test paths, and an exact-value canary for the credentials Octopush
//! itself holds (provider keys, git tokens, the Jira token).
//!
//! The same rules withhold credentials from the copy of a run's detail that
//! history sync uploads (#1818): [`credential_spots`] says where they are,
//! and `withhold.rs` replaces them.
//!
//! **Privacy.** A finding carries the file, the line, a stable rule id, a
//! human kind and a masked preview (`sk-ant-…9fQ2`, #820) — never the value
//! or a hash of it. The preview reaches the screen only: summaries, the
//! journal and a persisted hold leave it out. Nothing here logs, persists or
//! sends a candidate value. Known credentials live in memory only
//! for the length of one scan and print as `[redacted]` in `Debug`.
//!
//! **Binding an override to what was shown.** A scan's [`ScanReport`] carries
//! a fingerprint over EVERY finding (not just the first [`MAX_FINDINGS`]
//! shown), the total count and whether the scan was partial. Each finding's
//! key includes a keyed hash (HMAC-SHA256) of the matched value, so editing
//! the value on the same line yields a new fingerprint and a new question.
//! The HMAC key is 256 random bits kept in `~/.octopush/secret-guard.key`
//! (0600): a per-process key would break a Direct hold the director approved
//! in the app but that a detached worker (another process) or a restarted app
//! re-checks. The per-value hashes never leave this module; only the
//! aggregate fingerprint (a hash of hashes) is returned, shown to nobody and
//! stored on a held stage.

use crate::error::{AppError, AppResult};
use crate::issue_tracker::epiku::normalized_base_url;
use crate::mcp::secrets::{account, SecretStore};
use git2::{Delta, Diff, DiffOptions, Oid, Repository};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// At most this many findings are reported: enough to act on, never a wall.
pub const MAX_FINDINGS: usize = 50;
/// A push, PR or crew scan reads at most this many commits, the newest
/// first, so it always ends in seconds; what is left makes it partial, which
/// asks. The on-demand branch scan has no cap: it promises every commit.
const MAX_RANGE_COMMITS: usize = if cfg!(test) { 400 } else { 2_000 };
/// The generic assignment rule looks at the first N bytes of a line only (a
/// minified bundle line must never stall the commit button). Every other rule
/// — the prefixed provider keys, your own credentials, AWS, private keys and
/// `.env` credentials — reads the whole line: their regexes are linear.
const MAX_LINE_BYTES: usize = 16 * 1024;
/// Total added bytes looked at per scan.
const MAX_SCAN_BYTES: usize = 16 * 1024 * 1024;
/// A configured credential shorter than this is too short to match exactly
/// without false hits.
const MIN_KNOWN_SECRET_LEN: usize = 12;

/// One possible secret in a change. Carries no part of the value beyond its
/// masked `preview`, which only the confirm dialog and the branch scan show.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretFinding {
    /// Repo-relative path, forward slashes.
    pub file: String,
    /// 1-based line in the new file; `None` for a whole-file finding.
    pub line: Option<u32>,
    /// Stable rule id (`anthropic-key`, `github-token`, `your-credential`, …).
    pub rule: String,
    /// What it looks like, for people: "Anthropic API key".
    pub kind: String,
    /// True when it matched a credential the user configured in Octopush.
    pub yours: bool,
    /// `sk-ant-…9fQ2`: the provider's public prefix (prefixed token rules
    /// and AWS key ids only; `…4bYw` for any other rule) and the last
    /// [`PREVIEW_TAIL`] characters, to tell two keys apart (#820). `None`
    /// for a whole-file finding, a private key or a short value. Never in a
    /// summary, the journal, a log line or a persisted hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

/// How many trailing characters a masked preview shows.
pub const PREVIEW_TAIL: usize = 4;
/// A value with fewer characters than this after its prefix gets no
/// preview: four of them would be too large a part of it.
const MIN_PREVIEW_LEN: usize = 16;

/// The public prefixes a preview may keep, longest first (leftmost-first
/// alternation): what tells an Anthropic key from an OpenAI one, never a
/// character of the random part.
static PUBLIC_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    let prefixes: Vec<&str> = TOKEN_SHAPES.iter().map(|(prefix, _)| *prefix).collect();
    Regex::new(&format!("^(?:{}|AKIA|ASIA)", prefixes.join("|"))).unwrap()
});
/// The prefixes of the tokens that open something by themselves (an AWS key
/// id needs its secret), each with the characters its tokens are made of.
const TOKEN_SHAPES: &[(&str, &str)] = &[
    ("sk-ant-", r"[A-Za-z0-9_\-]"),
    ("sk-(?:proj|svcacct|admin)-", r"[A-Za-z0-9_\-]"),
    ("sk-or-v1-", "[0-9a-f]"),
    ("sk-", "[A-Za-z0-9]"),
    ("github_pat_", "[A-Za-z0-9_]"),
    ("ghs_", r"[A-Za-z0-9_.\-]"), // a JWT in the current ones
    ("gh[pour]_", "[A-Za-z0-9]"),
    ("(?:sk|rk)_live_", "[A-Za-z0-9]"),
    ("xox[abprs]-", r"[A-Za-z0-9\-]"),
    ("xapp-", r"[A-Za-z0-9\-]"),
    ("AIza", r"[A-Za-z0-9_\-]"),
    ("xai-", "[A-Za-z0-9_]"),
    ("gsk_", "[A-Za-z0-9]"),
    ("hf_", "[A-Za-z]"),
    ("glpat-", r"[A-Za-z0-9_.\-]"),
    ("npm_", "[A-Za-z0-9]"),
];

/// `sk-ant-…9fQ2` for `value`, or `None` when it is too short to show any
/// of it. Only for a value a prefixed token rule (or the AWS key id rule)
/// matched, where the prefix is the provider's: any other value gets
/// [`masked_tail`]. Pure.
pub fn masked_preview(value: &str) -> Option<String> {
    let prefix = PUBLIC_PREFIX.find(value).map(|m| m.as_str()).unwrap_or("");
    masked(prefix, &value[prefix.len()..])
}

/// `…4bYw` for `value`: the last [`PREVIEW_TAIL`] characters alone, for a
/// value no provider prefix vouches for (a `.env` password, an MCP env
/// value, a generic assignment, one of your own keys), whose first
/// characters are as secret as the rest. Pure.
pub fn masked_tail(value: &str) -> Option<String> {
    masked("", value)
}

fn masked(prefix: &str, rest: &str) -> Option<String> {
    let n = rest.chars().count();
    if n < MIN_PREVIEW_LEN {
        return None;
    }
    let tail: String = rest.chars().skip(n - PREVIEW_TAIL).collect();
    Some(format!("{prefix}…{tail}"))
}

impl SecretFinding {
    /// This finding with a masked preview of `value`, provider prefix kept.
    fn masked(mut self, value: &str) -> Self {
        self.preview = masked_preview(value);
        self
    }

    /// This finding with a tail-only preview of `value`.
    fn masked_tail(mut self, value: &str) -> Self {
        self.preview = masked_tail(value);
        self
    }

    /// This finding without its preview (what a persisted hold keeps).
    pub fn without_preview(self) -> Self {
        SecretFinding { preview: None, ..self }
    }

    /// `tests/fixtures.ts:12`, or just the file for a whole-file finding.
    pub fn location(&self) -> String {
        match self.line {
            Some(l) => format!("{}:{l}", self.file),
            None => self.file.clone(),
        }
    }
}

/// The one-line refusal text: the summary, "and N more" counted against the
/// TOTAL (not the capped list), and the partial-scan note.
pub fn refusal_summary(findings: &[SecretFinding], total: usize, partial: bool) -> String {
    let mut out = match findings {
        [] => String::new(),
        [f, ..] if total <= 1 => format!("{} in {}", f.kind, f.location()),
        [f, ..] => format!("{} in {} and {} more", f.kind, f.location(), total - 1),
    };
    if partial {
        if !out.is_empty() {
            out.push_str(" · ");
        }
        out.push_str(PARTIAL_NOTE);
    }
    if out.is_empty() {
        out = "no possible secrets".into();
    }
    out
}

/// Shown whenever the scan didn't reach the end: a limit ran out, a part of
/// the history couldn't be read, or what is sent can't be told beforehand.
pub const PARTIAL_NOTE: &str = "the scan couldn't finish, so part of this wasn't checked";

// ─── Fingerprint ───────────────────────────────────────────────────────

/// The HMAC key for per-value hashes. Tests use a fresh random key per
/// process; the app keeps one per install (see the module docs for why).
static VALUE_KEY: LazyLock<[u8; 32]> = LazyLock::new(|| {
    #[cfg(not(test))]
    {
        match dirs::home_dir() {
            Some(home) => {
                if let Some(k) = load_or_create_key_in(&home.join(".octopush")) {
                    return k;
                }
            }
            None => tracing::warn!("secret guard: no home folder for its key"),
        }
        tracing::warn!(
            "secret guard: using a key for this process only; a held stage the director approved will ask again after a restart or in a detached worker"
        );
    }
    random_key()
});

fn random_key() -> [u8; 32] {
    // Two v4 UUIDs: 244 bits from the OS CSPRNG (uuid uses getrandom).
    let mut k = [0u8; 32];
    k[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    k[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    k
}

/// The file the per-install key lives in, inside `dir`.
pub(crate) const KEY_FILE: &str = "secret-guard.key";

fn parse_key(s: &str) -> Option<[u8; 32]> {
    let s = s.trim();
    if s.len() != 64 {
        return None;
    }
    let mut k = [0u8; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(k)
}

/// Load the key from `dir/secret-guard.key`, or create it there. The new key
/// is written to a temp file (0600, synced) and only then linked into place,
/// so a crash mid-write never leaves an empty or half-written key: an
/// existing file is never overwritten unless it is corrupt. When two
/// processes race, the one that links second uses the first one's key.
/// `None` (with a warning) when the key can't be read or written; the
/// caller then falls back to a per-process key.
pub(crate) fn load_or_create_key_in(dir: &Path) -> Option<[u8; 32]> {
    use std::io::Write;
    let path = dir.join(KEY_FILE);
    let mut corrupt = false;
    match std::fs::read_to_string(&path) {
        Ok(s) => match parse_key(&s) {
            Some(k) => return Some(k),
            None => {
                tracing::warn!("secret guard: {} is corrupt; writing a new key", path.display());
                corrupt = true;
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            tracing::warn!("secret guard: can't read {}: {e}", path.display());
            return None;
        }
    }
    let warn = |what: &str, e: &dyn std::fmt::Display| {
        tracing::warn!("secret guard: can't {what} {}: {e}", path.display());
    };
    if let Err(e) = std::fs::create_dir_all(dir) {
        warn("create the folder for", &e);
        return None;
    }
    let k = random_key();
    let hex: String = k.iter().map(|b| format!("{b:02x}")).collect();
    let tmp = dir.join(format!("{KEY_FILE}.tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let written = o.open(&tmp).and_then(|mut f| {
        f.write_all(hex.as_bytes())?;
        f.sync_all()
    });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        warn("write", &e);
        return None;
    }
    // A corrupt key is replaced; otherwise link, which fails if another
    // process got there first (then theirs is read back below).
    let placed = if corrupt { std::fs::rename(&tmp, &path) } else { std::fs::hard_link(&tmp, &path) };
    let _ = std::fs::remove_file(&tmp);
    if let Err(e) = &placed {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            warn("write", e);
            return None;
        }
    }
    match std::fs::read_to_string(&path).ok().and_then(|s| parse_key(&s)) {
        Some(theirs) => Some(theirs),
        None => {
            warn("read back", &"the key file is unreadable or corrupt");
            None
        }
    }
}

/// HMAC-SHA256 (RFC 2104) with a 32-byte key. Also keys the Run-cost
/// telemetry receiver's per-terminal tokens (`otel_receiver::terminal_token`).
pub(crate) fn hmac_sha256(key: &[u8; 32], msg: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for (i, b) in key.iter().enumerate() {
        ipad[i] ^= b;
        opad[i] ^= b;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(&inner[..]);
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer.finalize()[..]);
    out
}

/// The keyed hash of one matched value. Stays inside this module.
fn value_tag(value: &str) -> [u8; 32] {
    hmac_sha256(&VALUE_KEY, value.as_bytes())
}

/// One detection: the value-free finding plus the keyed hash of its value.
/// A hit whose value lies inside one already reported on the line (an `.env`
/// value that is a provider key, a generic assignment of your own key) is
/// hashed into the fingerprint but not `shown` as a second finding.
struct Hit {
    finding: SecretFinding,
    tag: [u8; 32],
    shown: bool,
    spot: Spot,
}

/// The bytes of a line a value takes.
type Bytes = std::ops::Range<usize>;

/// Where a hit's credential is written: the index of its file among those
/// scanned, and the byte ranges of that file's lines (by their index in
/// [`AddedFile::lines`]) that hold it. No range for a finding of the file's
/// name alone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Spot {
    pub file: usize,
    pub at: Vec<(usize, Bytes)>,
}

/// Fingerprint over the scope (`commit`, `push`, `pr`, `worktree`), every hit
/// (file, line, rule, keyed value hash), the total, the partial flag and,
/// for a partial scan, what wasn't scanned (paths with blob ids or, for a
/// worktree file git hasn't hashed, its size, mtime, inode and ctime; commits),
/// so a confirmed partial scan can't cover a different unread blob later.
/// Order-independent.
fn fingerprint_hits(hits: &[Hit], scope: &str, partial: bool, unscanned: &[String]) -> String {
    use sha2::{Digest, Sha256};
    let mut keys: Vec<String> = hits
        .iter()
        .map(|h| {
            let tag = hex(&h.tag);
            format!("{}\u{0}{}\u{0}{}\u{0}{tag}", h.finding.file, h.finding.line.unwrap_or(0), h.finding.rule)
        })
        .collect();
    keys.sort();
    keys.dedup();
    let mut h = Sha256::new();
    h.update(format!("v3\u{0}{scope}\u{0}{}\u{0}{}", keys.len(), partial).as_bytes());
    for k in keys {
        h.update(k.as_bytes());
        h.update([0xff]);
    }
    if partial {
        let mut skipped: Vec<&String> = unscanned.iter().collect();
        skipped.sort();
        skipped.dedup();
        h.update([0xfe]);
        for u in skipped {
            h.update(u.as_bytes());
            h.update([0xff]);
        }
    }
    hex(&h.finalize())
}

/// Lower-case hex of `bytes`, without a `format!` per byte (a fingerprint
/// can cover a hundred thousand hits).
fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0xf) as usize] as char);
    }
    out
}

/// What one scan found: the first [`MAX_FINDINGS`] findings to show, the
/// total, whether the scan stopped short, and the fingerprint of all of it
/// (what an override must echo back).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanReport {
    pub findings: Vec<SecretFinding>,
    pub total: usize,
    pub partial: bool,
    pub fingerprint: String,
}

impl ScanReport {
    /// The report of a scan that failed: nothing was checked, so it asks.
    /// Its fingerprint is a constant, as for a crew's unreadable worktree: the
    /// confirm lets one action past "nothing was checked", and a rescan that
    /// can read the change asks again with what it finds.
    fn unread() -> Self {
        ScanReport { findings: Vec::new(), total: 0, partial: true, fingerprint: UNREADABLE_FINGERPRINT.into() }
    }

    /// A finding, or a scan that didn't reach the end: both ask first.
    pub fn needs_confirmation(&self) -> bool {
        self.total > 0 || self.partial
    }
}

// ─── Known credentials (the "that's your key" canary) ──────────────────

/// A credential Octopush holds. `Debug` never prints the value.
pub struct KnownSecret {
    label: String,
    value: String,
}

impl std::fmt::Debug for KnownSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KnownSecret").field("label", &self.label).field("value", &"[redacted]").finish()
    }
}

impl KnownSecret {
    pub fn new(label: impl Into<String>, value: impl Into<String>) -> Self {
        Self { label: label.into(), value: value.into() }
    }
}

/// A provider id as people say it ("anthropic" → "Anthropic").
fn provider_name(id: &str) -> String {
    match id.to_ascii_lowercase().as_str() {
        "anthropic" => "Anthropic".into(),
        "openai" => "OpenAI".into(),
        "google" | "gemini" => "Google".into(),
        "openrouter" => "OpenRouter".into(),
        "xai" => "xAI".into(),
        "deepseek" => "DeepSeek".into(),
        "mistral" => "Mistral".into(),
        "groq" => "Groq".into(),
        other => {
            let mut c = other.chars();
            match c.next() {
                Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
                None => "provider".into(),
            }
        }
    }
}

/// The credentials Octopush keeps in the Keychain rather than in `settings`
/// that are worth matching exactly: the Epiku token and the values Settings'
/// MCP `servers` are started with, short of one that is no secret by itself
/// ([`is_plain_setting`]). Each is read once per launch
/// ([`SecretStore::get_once`]); the second answer is whether one couldn't be.
/// For a copy that leaves this Mac, never a commit check.
pub fn known_secrets_in_keychain(
    settings: &crate::settings::AppSettings,
    servers: &HashMap<String, crate::mcp::McpServerConfig>,
    mcp: &dyn SecretStore,
    epiku: &dyn SecretStore,
) -> (Vec<KnownSecret>, bool) {
    let (mut out, mut unread) = (Vec::new(), false);
    let mut read = |store: &dyn SecretStore, account: &str| {
        store.get_once(account).unwrap_or_else(|_| {
            unread = true;
            None
        })
    };
    let base = settings.epiku.as_ref().and_then(|e| normalized_base_url(&e.base_url).ok());
    if let Some(token) = base.and_then(|base| read(epiku, &base)) {
        out.push(KnownSecret::new("your Epiku token", token.trim()));
    }
    for (server, cfg) in servers {
        for value in cfg.secret_env.iter().filter_map(|name| read(mcp, &account(server, name))) {
            let value = value.trim();
            // A header's value is also known without its scheme.
            let bare = value.split_once(' ').filter(|(s, _)| ["bearer", "basic"].contains(&s.to_ascii_lowercase().as_str()));
            for value in [Some(value), bare.map(|(_, bare)| bare.trim())].into_iter().flatten() {
                if !is_plain_setting(value) {
                    out.push(KnownSecret::new("your MCP server's value", value));
                }
            }
        }
    }
    out.retain(|k| k.value.len() >= MIN_KNOWN_SECRET_LEN);
    (out, unread)
}

/// Whether a value someone keeps in the Keychain is a setting, which other
/// text says too: a path, a single word (`Authorization`), or a URL with no
/// password and no part that reads like a key (a webhook's does).
fn is_plain_setting(value: &str) -> bool {
    let url = value.contains("://") && !URL_PASSWORD.is_match(value) && !value.split(['/', '?', '&', '=']).any(reads_random);
    url || value.starts_with(['/', '~', '.']) || (is_words(value) && value.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// Every credential in `settings` worth matching exactly: provider API keys,
/// git host tokens and the Jira API token.
pub fn known_secrets_from(settings: &crate::settings::AppSettings) -> Vec<KnownSecret> {
    let mut out = Vec::new();
    for (provider, key) in &settings.provider_keys {
        out.push(KnownSecret::new(format!("your {} API key", provider_name(provider)), key.trim()));
    }
    for (host, cred) in &settings.git_credentials {
        out.push(KnownSecret::new(format!("your {host} token"), cred.token.trim()));
    }
    if let Some(jira) = &settings.issue_tracker {
        out.push(KnownSecret::new("your Jira API token", jira.api_token.trim()));
    }
    out.retain(|k| k.value.len() >= MIN_KNOWN_SECRET_LEN);
    out
}

/// The guard's on/off switch (Settings › General): on unless saved `false`.
pub fn guard_enabled(settings: &crate::settings::AppSettings) -> bool {
    settings.secret_guard_enabled.unwrap_or(true)
}

// ─── Rules ─────────────────────────────────────────────────────────────

struct TokenRule {
    id: &'static str,
    kind: &'static str,
    re: Regex,
    /// For fixed-length tokens: the token must not run on into more token
    /// characters (the `regex` crate has no lookahead).
    fixed_len: bool,
}

/// Where a word starts or ends, its letters ASCII: a key right after text in
/// another script (`密钥…`) starts one.
const EDGE: &str = r"(?-u:\b)";

fn rule(id: &'static str, kind: &'static str, pattern: &str, fixed_len: bool) -> TokenRule {
    TokenRule { id, kind, re: Regex::new(&format!("{EDGE}(?:{pattern})")).expect("secret rule compiles"), fixed_len }
}

static TOKEN_RULES: LazyLock<Vec<TokenRule>> = LazyLock::new(|| {
    vec![
        rule("anthropic-key", "Anthropic API key", r"sk-ant-[A-Za-z0-9_\-]{40,}", false),
        rule("openai-key", "OpenAI API key", r"sk-(?:proj|svcacct|admin)-[A-Za-z0-9_\-]{40,}", false),
        rule("openai-key", "OpenAI API key", r"sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}", true),
        rule("openai-key", "OpenAI API key", r"sk-[A-Za-z0-9]{48}", true),
        rule("github-token", "GitHub token", r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}", true),
        rule("github-token", "GitHub token", r"github_pat_[A-Za-z0-9_]{80,}", false),
        // An installation token since 2026-10-02: the app's number and a JWT
        // (header, claims, signature), about 520 characters in all.
        rule(
            "github-token",
            "GitHub token",
            r"ghs_[0-9]{1,20}_[A-Za-z0-9_\-]{16,}\.[A-Za-z0-9_\-]{16,}\.[A-Za-z0-9_\-]{43,}",
            false,
        ),
        rule("stripe-key", "Stripe live key", r"(?:sk|rk)_live_[A-Za-z0-9]{24,}", false),
        rule("slack-token", "Slack token", r"xox[abprs]-[0-9]{6,}-[A-Za-z0-9\-]{10,}", false),
        rule("google-api-key", "Google API key", r"AIza[0-9A-Za-z_\-]{35}", true),
        // Formats per TruffleHog's detectors (openrouter, xai, groq) and
        // gitleaks' rules (huggingface-access-token, gitlab-pat[-routable],
        // npm-access-token, slack-app-token; Slack's lengths tightened).
        rule("openrouter-key", "OpenRouter API key", r"sk-or-v1-[0-9a-f]{64}", true),
        rule("xai-key", "xAI API key", r"xai-[0-9A-Za-z_]{80}", true),
        rule("groq-key", "Groq API key", r"gsk_[A-Za-z0-9]{52}", true),
        rule("huggingface-token", "Hugging Face token", r"hf_[A-Za-z]{34}", true),
        rule("gitlab-token", "GitLab token", r"glpat-[A-Za-z0-9_\-]{20,}", false),
        rule("npm-token", "npm token", r"npm_[A-Za-z0-9]{36}", true),
        rule("slack-token", "Slack app token", r"(?i)xapp-[0-9]-[A-Z0-9]{8,}-[0-9]{8,}-[a-z0-9]{32,}", false),
    ]
});

/// A line break or a tab written as an escape.
static WRITTEN_BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\[nrt]").unwrap());
/// A character written as an escape: a line break or a tab, any character by
/// its number (`\u0022`), or one a URL or a form encodes (`%3D`).
static WRITTEN_CHAR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\\[nrt]|\\u[0-9a-fA-F]{4}|%[0-9A-Fa-f]{2}").unwrap());

/// `line` with each line break and tab written as an escape read as spaces.
/// No byte moves: a match in it is at the same place in `line`. For the rules
/// whose values hold no backslash.
fn breaks_as_spaces(line: &str) -> Cow<'_, str> {
    if line.contains('\\') { WRITTEN_BREAK.replace_all(line, "  ") } else { Cow::Borrowed(line) }
}

/// [`breaks_as_spaces`] of every character written as an escape, so a key
/// right after one starts a word like any other. For the rules whose values
/// hold no `%` either.
fn escapes_as_spaces(line: &str) -> Cow<'_, str> {
    if line.contains(['\\', '%']) {
        WRITTEN_CHAR.replace_all(line, |c: &regex::Captures| " ".repeat(c[0].len()))
    } else {
        Cow::Borrowed(line)
    }
}

static AWS_KEY_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("{EDGE}(?:AKIA|ASIA)[A-Z0-9]{{16}}{EDGE}")).unwrap());
/// An AWS secret access key: 40 base64 characters, either named
/// (`aws_secret_access_key = …`) or bare on the same line as the key id.
static AWS_SECRET_NAMED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)secret_?(?:access_?)?key["']?\s*[:=>]+\s*["']?([A-Za-z0-9/+]{40})(?:[^A-Za-z0-9/+=]|$)"#).unwrap()
});
static AWS_SECRET_BARE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[^A-Za-z0-9/+=])([A-Za-z0-9/+]{40})(?:[^A-Za-z0-9/+=]|$)").unwrap());

pub(crate) static PEM_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----").unwrap()
});
/// Key material inline after the header (`…-----\nMIIEv…` in JSON/YAML).
/// Key material, or an encrypted key's `Proc-Type:` header, inline after the
/// header (`…-----\nMIIEv…` in JSON/YAML).
pub(crate) static PEM_INLINE_BODY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"PRIVATE KEY(?: BLOCK)?-----(?:\\r)?\\n(?:Proc-Type:|[A-Za-z0-9+/=]{40,})").unwrap()
});
/// A line of key material — or a legacy encrypted key's `Proc-Type: 4,ENCRYPTED`
/// header — on the next line.
pub(crate) static PEM_BODY_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^[\s"'+]*(?:Proc-Type:|[A-Za-z0-9+/=]{40,})"#).unwrap());
/// One character written as an escape: `\u000a`, `\n` and `\/` (PHP's
/// `json_encode` writes `/` so) in a JSON string, at any depth (`\\u000a`,
/// `\\n`), `%0A` in URL or form encoding, and a numeric character reference
/// in HTML (`&#10;`, `&#x0A;`), with any number of leading zeros (`&#0010;`,
/// `&#x0000000A;`) and up to the digits a Unicode code point takes.
/// [`unescaped`] reads them.
static CHAR_ESCAPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\+u([0-9a-fA-F]{4})|\\+([rn/])|%([0-9A-Fa-f]{2})|&#(?:0*([0-9]{1,7})|[xX]0*([0-9a-fA-F]{1,6}));")
        .unwrap()
});
/// How many times [`unescaped`] reads a line: `%250A` is `%0A` encoded again.
const UNESCAPE_PASSES: usize = 3;
/// A private key's header in text that went through [`unescaped`], its
/// spaces written as `+` too (form encoding), with key material, or an
/// encrypted key's `Proc-Type:` header, on the line below it.
static PEM_UNESCAPED_INLINE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----BEGIN[ +](?:[A-Z0-9]+[ +])*PRIVATE[ +]KEY(?:[ +]BLOCK)?-----\r?\n(?:Proc-Type:|[A-Za-z0-9+/=]{40,})")
        .unwrap()
});

/// `line` with the escapes [`CHAR_ESCAPE`] knows read as the ASCII
/// characters they stand for, so a key whose line breaks (and `+`, `/`, `=`)
/// a format escaped reads as key material again. An escape of anything
/// beyond ASCII stays as written. A `+` that form encoding wrote for a space
/// stays a `+`: base64 has no space, and the header rules take either.
pub(crate) fn unescaped(line: &str) -> Cow<'_, str> {
    let mut out = Cow::Borrowed(line);
    for _ in 0..UNESCAPE_PASSES {
        let next = CHAR_ESCAPE.replace_all(&out, |c: &regex::Captures| match escaped_ascii(c) {
            Some(ch) => ch.to_string(),
            None => c[0].to_string(),
        });
        let next = match next {
            Cow::Borrowed(_) => break,
            Cow::Owned(s) => s,
        };
        if next == *out {
            break;
        }
        out = Cow::Owned(next);
    }
    out
}

/// The ASCII character an escape [`CHAR_ESCAPE`] found stands for.
fn escaped_ascii(c: &regex::Captures) -> Option<char> {
    let code = if let Some(m) = c.get(1).or_else(|| c.get(3)).or_else(|| c.get(5)) {
        u32::from_str_radix(m.as_str(), 16).ok()
    } else if let Some(m) = c.get(2) {
        Some(match m.as_str() {
            "n" => 0x0a,
            "r" => 0x0d,
            _ => 0x2f,
        })
    } else {
        c.get(4).and_then(|m| m.as_str().parse::<u32>().ok())
    };
    code.filter(|c| *c < 0x80).and_then(char::from_u32)
}

/// [`unescaped`], with where in `text` each byte of it, and its end, is.
fn unescaped_at(text: &str) -> (String, Vec<usize>) {
    let (mut out, mut at) = (text.to_string(), (0..=text.len()).collect::<Vec<_>>());
    for _ in 0..UNESCAPE_PASSES {
        let (mut next, mut next_at, mut end) = (String::with_capacity(out.len()), Vec::with_capacity(at.len()), 0);
        for c in CHAR_ESCAPE.captures_iter(&out) {
            let (Some(escape), Some(ch)) = (c.get(0), escaped_ascii(&c)) else { continue };
            next.push_str(&out[end..escape.start()]);
            next.push(ch);
            next_at.extend(&at[end..=escape.start()]);
            end = escape.end();
        }
        if end == 0 {
            break;
        }
        next.push_str(&out[end..]);
        next_at.extend(&at[end..]);
        (out, at) = (next, next_at);
    }
    (out, at)
}

/// Whether `line` holds a private key inline whose line breaks a format
/// escaped other than as [`PEM_INLINE_BODY`] reads them: `\u000a`, `%0A`,
/// `&#10;`, or `\n` with a `+` in the key material written `\u002B` or a `/`
/// written `\/`.
pub(crate) fn escaped_inline_key(line: &str) -> bool {
    if !line.contains("BEGIN") {
        return false;
    }
    match unescaped(line) {
        Cow::Borrowed(_) => false,
        Cow::Owned(v) => PEM_UNESCAPED_INLINE.is_match(&v),
    }
}

/// A `NEXT_PUBLIC_*` assignment: Next.js inlines these into the browser
/// bundle, so they are public by design (a prefixed provider key there is
/// still flagged).
static NEXT_PUBLIC_ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\bNEXT_PUBLIC_[A-Za-z0-9_]*["']?\s*(?::|=|:=|=>)"#).unwrap()
});
/// A Firebase web config's tell-tale keys: its `apiKey` is a public
/// identifier, not a credential (Firebase docs).
static FIREBASE_CONTEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"authDomain|firebaseapp\.com|messagingSenderId|storageBucket").unwrap()
});
static JWT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^eyJ[A-Za-z0-9_\-]+\.eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]*$").unwrap()
});

static ENV_ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$").unwrap()
});
static ENV_CREDENTIAL_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|PRIVATE|CREDENTIAL|AUTH)").unwrap()
});

/// Whether a word names a credential, so that its value may follow.
pub fn names_credential(word: &str) -> bool {
    ENV_CREDENTIAL_NAME.is_match(word)
}

/// A `"NAME": "value"` pair with an UPPER_SNAKE name: the shape of an entry
/// in an MCP server's `env` block.
static MCP_ENV_PAIR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#""([A-Z][A-Z0-9_]*)"\s*:\s*"([^"]*)""#).unwrap()
});

/// A quote, written in a string at any depth too (`\"`, `\\\"`): JSON inside
/// a shell command or inside other JSON.
const QUOTE: &str = r#"\\*["']"#;
/// A name that says its string is a credential, in any case and any place.
const GENERIC_NAME: &str =
    r"[A-Za-z0-9_.\-]*(?:api[_\-]?key|apikey|secret|access[_\-]?token|auth[_\-]?token|passw(?:or)?d)[A-Za-z0-9_.\-]*";
/// Read twice, each time from the start of the line, so that neither way
/// takes a part of what the other finds: between plain quotes, and between
/// quotes escaped in a string or right after text in another script.
static GENERIC_ASSIGN: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        Regex::new(&format!(r#"(?i)\b{GENERIC_NAME}["']?\s*(?::|=|:=|=>)\s*["']([^"'\s]{{20,}})["']"#)).unwrap(),
        // The shortest value: the backslash of an escaped quote isn't its own.
        Regex::new(&format!(r#"(?i){EDGE}{GENERIC_NAME}(?:{QUOTE})?\s*(?::|=|:=|=>)\s*{QUOTE}([^"'\s]{{20,}}?){QUOTE}"#)).unwrap(),
    ]
});

// ─── Plausibility filters ──────────────────────────────────────────────

/// Shannon entropy in bits per character.
pub fn shannon_entropy(s: &str) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let n = s.chars().count() as f64;
    let term = |c: usize| {
        let p = c as f64 / n;
        -p * p.log2()
    };
    // Tokens are ASCII: count into an array (a scan can judge a hundred
    // thousand of them; a hash map per token dominated that).
    if s.is_ascii() {
        let mut counts = [0usize; 128];
        for b in s.bytes() {
            counts[b as usize] += 1;
        }
        return counts.iter().filter(|&&c| c > 0).map(|&c| term(c)).sum();
    }
    let mut counts = std::collections::HashMap::new();
    for c in s.chars() {
        *counts.entry(c).or_insert(0usize) += 1;
    }
    counts.values().map(|&c| term(c)).sum()
}

/// How many distinct characters `s` holds.
fn distinct_chars(s: &str) -> usize {
    if s.is_ascii() {
        let mut seen = [false; 128];
        for b in s.bytes() {
            seen[b as usize] = true;
        }
        return seen.iter().filter(|&&x| x).count();
    }
    s.chars().collect::<HashSet<char>>().len()
}

/// Whether `token` says it is a stand-in (`xxxx`, `your-key-here`, `<token>`,
/// `EXAMPLE`).
fn says_placeholder(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "example", "xxxx", "your_", "your-", "yourkey", "placeholder", "dummy", "redacted",
        "changeme", "change_me", "fake", "sample", "<", ">", "...", "****", "${", "{{", "%(",
        "000000", "123456", "abcdef",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

/// An obvious stand-in rather than a real credential: one that says so
/// ([`says_placeholder`]), or repeats a character.
pub fn is_placeholder(token: &str) -> bool {
    if says_placeholder(token) {
        return true;
    }
    // A long run of one character.
    let mut run = 1;
    let mut prev = None;
    for c in token.chars() {
        if Some(c) == prev {
            run += 1;
            if run >= 6 {
                return true;
            }
        } else {
            run = 1;
            prev = Some(c);
        }
    }
    // Too few distinct characters to be random.
    distinct_chars(token) < 10
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Paths where the generic rule stays quiet (tests deliberately hold
/// credential-shaped strings). Prefixed rules still apply there.
fn is_test_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.split('/').any(|seg| {
        matches!(seg, "test" | "tests" | "__tests__" | "spec" | "specs" | "fixtures" | "fixture" | "__mocks__" | "mocks" | "testdata")
    }) || lower.contains(".test.") || lower.contains(".spec.") || lower.ends_with("_test.go") || lower.ends_with("_test.rs")
}

/// Prose docs, where example JWTs are illustrations.
fn is_doc_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".md", ".mdx", ".markdown", ".rst", ".adoc", ".txt"].iter().any(|e| lower.ends_with(e))
}

fn is_lockfile(path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    base.ends_with(".lock") || base == "package-lock.json" || base == "pnpm-lock.yaml" || base == "go.sum"
}

/// `.env`, `.env.local`, `.env.production`… but not the templates people commit on purpose.
pub fn is_env_file(path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    if base != ".env" && !base.starts_with(".env.") {
        return false;
    }
    let suffix = base.trim_start_matches(".env").trim_start_matches('.').to_ascii_lowercase();
    !matches!(suffix.as_str(), "example" | "sample" | "template" | "dist" | "defaults" | "schema" | "tpl")
}

/// A file whose name alone makes a newly added copy a finding, whatever it
/// holds: (rule id, kind).
fn sensitive_file(path: &str) -> Option<(&'static str, &'static str)> {
    let base = path.rsplit('/').next().unwrap_or(path);
    if matches!(base, "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ed25519" | "id_ecdsa_sk" | "id_ed25519_sk") {
        return Some(("ssh-private-key-file", "SSH private key file"));
    }
    let lower = base.to_ascii_lowercase();
    if lower.ends_with(".pem") {
        return Some(("pem-file", "PEM file"));
    }
    if [".p12", ".pfx", ".jks"].iter().any(|e| lower.ends_with(e)) {
        return Some(("keystore-file", "certificate or keystore file"));
    }
    // A zip `.key` is a Keynote document: `scan_hits` skips it.
    if lower.ends_with(".key") {
        return Some(("key-file", "private key file"));
    }
    if path == ".claude/settings.local.json" || path.ends_with("/.claude/settings.local.json") {
        return Some(("claude-local-settings", "Claude Code local settings"));
    }
    None
}

/// Whether the file's name alone marks it as sensitive (an env file, a
/// private key, a keystore, Claude Code's local settings), whatever it
/// holds. Features that copy or store files by name (Talk checkpoints) use
/// it to leave such files out.
pub fn is_sensitive_name(path: &str) -> bool {
    is_env_file(path) || sensitive_file(path).is_some()
}

/// The project MCP configs: Claude Code's `.mcp.json` and
/// `.claude/mcp.json`, Cursor's `.cursor/mcp.json`, VS Code's
/// `.vscode/mcp.json`. Talk's guard reads the same list as places that run
/// code (`talk_guard`, #1229).
pub(crate) const MCP_CONFIG_FILES: &[&str] = &[".mcp.json", ".claude/mcp.json", ".cursor/mcp.json", ".vscode/mcp.json"];

/// Whether `path` is a project MCP config ([`MCP_CONFIG_FILES`]).
fn is_mcp_config(path: &str) -> bool {
    MCP_CONFIG_FILES.iter().any(|f| path == *f || path.ends_with(&format!("/{f}")))
}

/// The zip local-file signature: a Keynote document (`.key`) starts with it.
const ZIP_MAGIC: &[u8; 4] = b"PK\x03\x04";

/// A hex value of 32+ characters: below the generic rule's 4 bits/char by
/// construction (and often below [`reads_random`]'s 3.5), so it gets its own
/// path.
fn is_hex_secret(v: &str) -> bool {
    v.len() >= 32
        && v.bytes().all(|b| b.is_ascii_hexdigit())
        && v.bytes().any(|b| b.is_ascii_digit())
        && v.bytes().any(|b| b.is_ascii_alphabetic())
        && shannon_entropy(v) > 3.0
}

/// A name for a digest of something, not the thing (`password_hash`).
fn names_a_digest(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["hash", "digest", "checksum", "sha1", "sha256", "md5"].iter().any(|m| lower.contains(m))
}

/// Strip quotes and a trailing `# comment` from a `.env` value.
fn env_value(raw: &str) -> &str {
    let v = raw.trim();
    if let Some(rest) = v.strip_prefix('"') {
        return rest.split('"').next().unwrap_or("");
    }
    if let Some(rest) = v.strip_prefix('\'') {
        return rest.split('\'').next().unwrap_or("");
    }
    v.split(" #").next().unwrap_or("").trim()
}

fn env_value_is_credential(value: &str) -> bool {
    if value.len() < 8 || is_placeholder(value) {
        return false;
    }
    if value.starts_with('$') {
        return false; // a reference to another variable
    }
    let lower = value.to_ascii_lowercase();
    if matches!(lower.as_str(), "true" | "false" | "null" | "none") || value.parse::<f64>().is_ok() {
        return false;
    }
    // A URL is configuration, unless it carries credentials.
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return value.split("://").nth(1).is_some_and(|rest| {
            rest.split('/').next().is_some_and(|auth| auth.contains(':') && auth.contains('@'))
        });
    }
    true
}

// ─── Scanning ──────────────────────────────────────────────────────────

/// The added side of one file in a diff.
#[derive(Debug, Clone, Default)]
pub struct AddedFile {
    pub path: String,
    /// The file is newly added (not modified).
    pub is_new: bool,
    /// (1-based new line number, content without the trailing newline).
    pub lines: Vec<(u32, String)>,
    /// Lines the diff didn't add that continue a PEM block (an unchanged
    /// line inside the key, or the block's rest after its last added line),
    /// read from the file's new side: the lines right after `lines[i]`,
    /// keyed by `i`.
    pub unchanged: BTreeMap<usize, Vec<String>>,
    /// Where each diff after the first starts in `lines`, ascending: a range
    /// scan appends one diff per commit, and a line number in one commit's
    /// diff says nothing about the next one's.
    pub segments: Vec<usize>,
    /// The new side starts like a zip archive ([`ZIP_MAGIC`]). Read only for
    /// a `*.key` file: a zip one is a Keynote document, not a key. Across a
    /// range, set only when every add of the path was a zip.
    pub zip: bool,
    /// `path` is the name of a tag on a file, not a file's: it never turns a
    /// rule off.
    pub is_ref: bool,
}

impl AddedFile {
    /// The end (exclusive) of the diff's lines holding `lines[idx]`.
    fn segment_end(&self, idx: usize) -> usize {
        self.segments.iter().copied().find(|&s| s > idx).unwrap_or(self.lines.len())
    }
}

type SeenKey = (String, Option<u32>, String, [u8; 32]);

/// Record a hit unless this file, line, rule and value were already recorded
/// (two different values on one line are two findings); the same value again
/// only adds where it is. `shown: false` hashes the value into the
/// fingerprint without listing it again.
fn push_hit(
    out: &mut Vec<Hit>,
    seen: &mut HashMap<SeenKey, usize>,
    finding: SecretFinding,
    value: &str,
    shown: bool,
    spot: Spot,
) {
    let tag = value_tag(value);
    match seen.entry((finding.file.clone(), finding.line, finding.rule.clone(), tag)) {
        Entry::Occupied(at) => out[*at.get()].spot.at.extend(spot.at),
        Entry::Vacant(new) => {
            new.insert(out.len());
            out.push(Hit { finding, tag, shown, spot });
        }
    }
}

/// The byte spans of one line already reported, kept non-overlapping and
/// keyed by start, so "is this match inside one we have?" is a log-time
/// lookup instead of a scan of every earlier value (a minified line can
/// carry a hundred thousand tokens).
#[derive(Default)]
struct Spans(BTreeMap<usize, usize>);

impl Spans {
    /// Whether `[start, end)` overlaps a claimed span. The spans never
    /// overlap one another, so the one starting last before `end` also ends
    /// last: checking it alone is enough.
    fn overlaps(&self, start: usize, end: usize) -> bool {
        self.0.range(..end).next_back().is_some_and(|(_, &e)| e > start)
    }

    /// Claim `[start, end)` unless it overlaps a claimed span; whether it did.
    fn claim(&mut self, start: usize, end: usize) -> bool {
        if self.overlaps(start, end) {
            return false;
        }
        self.0.insert(start, end);
        true
    }
}

/// Every prefixed-token hit on `line` with its matched span and whether to
/// list it. `skip_google` drops the Google rule (a Firebase web config or a
/// `NEXT_PUBLIC_*` value). Each listed token is claimed, so two rules
/// matching one token list the first. A token overlapping a claimed span
/// (your own credential, or a token an earlier rule listed), even only
/// partly, is still returned unlisted: it is hashed into the fingerprint, so
/// editing its part outside your key asks again. Linear in the matches.
fn token_hits(line: &str, skip_google: bool, claimed: &mut Spans) -> Vec<(&'static TokenRule, usize, usize, bool)> {
    let mut out = Vec::new();
    for r in TOKEN_RULES.iter() {
        if skip_google && r.id == "google-api-key" {
            continue;
        }
        for m in r.re.find_iter(line) {
            if r.fixed_len && line[m.end()..].chars().next().is_some_and(is_token_char) {
                continue;
            }
            let token = m.as_str();
            // Judge randomness on what follows the provider's prefix, a dash
            // or an underscore inside it included. Some tokens carry a public
            // number first (a Slack team, a GitHub app) that can read like a
            // stand-in's: what follows it is judged too.
            let whole = &token[PUBLIC_PREFIX.find(token).map_or(0, |m| m.end())..];
            let after_number = token.splitn(3, ['-', '_']).last().unwrap_or(token);
            if [whole, after_number].iter().all(|b| is_placeholder(b) || shannon_entropy(b) < 3.0) {
                continue;
            }
            // Your own key (reported as yours), or a token an earlier rule
            // matched (`sk-…` shapes): list the first, hash this one too.
            let shown = claimed.claim(m.start(), m.end());
            out.push((r, m.start(), m.end(), shown));
        }
    }
    out
}

/// Where `line` names an AWS secret key.
fn aws_named_secrets(line: &str) -> impl Iterator<Item = Bytes> + '_ {
    AWS_SECRET_NAMED
        .captures_iter(line)
        .filter_map(|c| c.get(1))
        .filter(|m| !is_placeholder(m.as_str()) && shannon_entropy(m.as_str()) >= 3.5)
        .map(|m| m.range())
}

/// Where `line` holds an AWS secret key with no name.
fn aws_bare_secrets(line: &str) -> impl Iterator<Item = Bytes> + '_ {
    AWS_SECRET_BARE
        .captures_iter(line)
        .filter_map(|c| c.get(1))
        .filter(|m| {
            let v = m.as_str();
            !is_placeholder(v)
                && shannon_entropy(v) >= 3.5
                && v.chars().any(|c| c.is_ascii_lowercase())
                && v.chars().any(|c| c.is_ascii_uppercase())
        })
        .map(|m| m.range())
}

/// The entries of `sorted` (by line number) within `w` lines of `n`.
fn window_of<T>(sorted: &[(u32, T)], n: u32, w: u32) -> &[(u32, T)] {
    let lo = sorted.partition_point(|(x, _)| *x < n.saturating_sub(w));
    let hi = sorted.partition_point(|(x, _)| *x <= n.saturating_add(w));
    &sorted[lo..hi.max(lo)]
}

/// Whether `sorted` holds a line number within `w` lines of `n`.
fn any_within(sorted: &[u32], n: u32, w: u32) -> bool {
    let i = sorted.partition_point(|x| *x < n.saturating_sub(w));
    sorted.get(i).is_some_and(|x| *x <= n.saturating_add(w))
}

/// The most of a PEM block hashed into the fingerprint.
const MAX_PEM_BYTES: usize = 64 * 1024;

/// The whole PEM block whose header starts at byte `start` of `lines[idx]`:
/// the header line from that offset through the line holding the matching
/// `-----END …-----` (or through the last line it can read, stopping before
/// the next PEM header line), bounded to [`MAX_PEM_BYTES`]. A gap in the
/// added lines' numbers is read from `unchanged` ([`AddedFile::unchanged`]),
/// so two keys alike up to an unchanged line inside them don't hash alike.
/// Hashing only the header and the first body line would hash a constant for
/// an unencrypted OpenSSH key (and the `Proc-Type:` line for a legacy
/// encrypted one).
pub(crate) fn pem_block(
    lines: &[(u32, String)],
    unchanged: &BTreeMap<usize, Vec<String>>,
    idx: usize,
    start: usize,
    header: &str,
) -> String {
    pem_walk(lines, idx, start, header, &mut |j, n| {
        let off = n.checked_sub(lines[j].0.saturating_add(1))? as usize;
        unchanged.get(&j)?.get(off).cloned()
    })
}

/// The walk behind [`pem_block`]. `gap(j, n)` is line `n` of the file when
/// the diff didn't add it, `j` the index of the last added line walked.
fn pem_walk(
    lines: &[(u32, String)],
    idx: usize,
    start: usize,
    header: &str,
    gap: &mut dyn FnMut(usize, u32) -> Option<String>,
) -> String {
    let end_marker = header.replacen("-----BEGIN ", "-----END ", 1);
    let (first_n, line) = &lines[idx];
    // From the header on: on a long line the bytes before it are unrelated,
    // and the cap must not spend itself on them.
    let first = line.get(start..).unwrap_or(line.as_str());
    let mut v = String::new();
    let push = |v: &mut String, l: &str| {
        let room = MAX_PEM_BYTES.saturating_sub(v.len());
        let mut cut = l.len().min(room);
        while !l.is_char_boundary(cut) {
            cut -= 1;
        }
        v.push_str(&l[..cut]);
        v.push('\u{0}');
    };
    push(&mut v, first);
    // The header line itself may carry the END (inline JSON/YAML).
    let after_header = first.find(header).map(|i| i + header.len()).unwrap_or(first.len());
    if !end_marker.is_empty() && first[after_header..].contains(&end_marker) {
        return v;
    }
    // `j`: the last added line walked; `n`: the line number read next.
    let (mut j, mut n) = (idx, first_n.saturating_add(1));
    while v.len() < MAX_PEM_BYTES {
        let l = if lines.get(j + 1).is_some_and(|(m, _)| *m == n) {
            j += 1;
            Cow::Borrowed(lines[j].1.as_str())
        } else {
            match gap(j, n) {
                Some(l) => Cow::Owned(l),
                None => break,
            }
        };
        // A new header starts its own block: repeated headers with no END
        // must not each walk the next MAX_PEM_BYTES.
        if PEM_HEADER.is_match(&l) {
            break;
        }
        push(&mut v, &l);
        if !end_marker.is_empty() && l.contains(&end_marker) {
            break;
        }
        n = n.saturating_add(1);
    }
    v
}

/// The unchanged lines [`pem_block`] needs for each PEM block among `lines`
/// (one diff's added lines of a file), read from `new_side`, the file's
/// content after the change, keyed like [`AddedFile::unchanged`]. Empty when
/// `new_side` doesn't hold every added line at its number: a clean filter
/// (Git LFS, git-crypt, `ident`) or a write since the diff made it something
/// other than what the diff saw, so its lines would belong to another file.
pub(crate) fn pem_unchanged(lines: &[(u32, String)], new_side: &str) -> BTreeMap<usize, Vec<String>> {
    // Trimmed like the diff's lines (`collect_added`), so CRLF matches.
    let text: Vec<&str> = new_side.lines().map(|l| l.trim_end_matches('\r')).collect();
    let mut out: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    let seen = |(n, l): &(u32, String)| {
        (*n as usize).checked_sub(1).and_then(|i| text.get(i)).is_some_and(|t| *t == l.as_str())
    };
    if !lines.iter().all(seen) {
        return out;
    }
    for (idx, (_, line)) in lines.iter().enumerate() {
        let Some(h) = PEM_HEADER.find(line) else { continue };
        pem_walk(lines, idx, h.start(), h.as_str(), &mut |j, n| {
            let l = text.get((n as usize).checked_sub(1)?)?.to_string();
            let off = n.checked_sub(lines[j].0.saturating_add(1))? as usize;
            let run = out.entry(j).or_default();
            if run.len() == off {
                run.push(l.clone());
            }
            Some(l)
        });
    }
    out
}

/// Whether some PEM block among `lines` (one diff's added lines of a file)
/// reaches a line the diff didn't add: only then does [`pem_unchanged`]
/// need the file's new side. The walk stops at its first gap, so it asks
/// exactly when a walk with the new side would.
pub(crate) fn pem_needs_new_side(lines: &[(u32, String)]) -> bool {
    lines.iter().enumerate().any(|(idx, (_, line))| {
        let Some(h) = PEM_HEADER.find(line) else { return false };
        let mut asked = false;
        pem_walk(lines, idx, h.start(), h.as_str(), &mut |_, _| {
            asked = true;
            None
        });
        asked
    })
}

/// What [`new_side`] read.
enum NewSide {
    Read(Vec<u8>),
    /// Past the bytes it may read: the scan didn't see it.
    TooLarge,
    /// Not there, or not a regular file.
    Missing,
}

/// The content of `path` after the change: its blob, or the worktree file
/// when git holds no blob for it, read only up to `limit` bytes (the scan
/// budget left). A blob's size is read from its header, so a large one is
/// never loaded.
fn new_side(repo: &Repository, path: &str, id: Oid, limit: usize) -> NewSide {
    let size = (!id.is_zero())
        .then(|| repo.odb().ok().and_then(|o| o.read_header(id).ok()))
        .flatten()
        .map(|(len, _)| len);
    if let Some(size) = size {
        if size > limit {
            return NewSide::TooLarge;
        }
        return match repo.find_blob(id) {
            Ok(b) => NewSide::Read(b.content().to_vec()),
            Err(_) => NewSide::Missing,
        };
    }
    let Some(p) = repo.workdir().map(|w| w.join(path)) else { return NewSide::Missing };
    let Ok(meta) = std::fs::symlink_metadata(&p) else { return NewSide::Missing };
    if !meta.is_file() {
        return NewSide::Missing;
    }
    // Checked again by the open handle: a pipe swapped in since can't hang
    // the scan (#1190).
    match crate::fs_safe::read_regular(&p, limit as u64) {
        Ok(crate::fs_safe::Capped::Read { bytes, .. }) => NewSide::Read(bytes),
        Ok(crate::fs_safe::Capped::TooLarge { .. }) => NewSide::TooLarge,
        Err(_) => NewSide::Missing,
    }
}

/// Whether the new side of `path` starts with [`ZIP_MAGIC`]: its blob, or
/// the worktree file when git holds no blob for it. A blob past
/// [`MAX_SCAN_BYTES`] (a Keynote document often is) is never loaded whole.
fn starts_like_zip(repo: &Repository, path: &str, id: Oid) -> bool {
    starts_like_zip_within(repo, path, id, MAX_SCAN_BYTES)
}

/// [`starts_like_zip`], loading a blob whole only up to `limit` bytes. Past
/// it the first four bytes are streamed; libgit2 can't stream a packed
/// object, so one is checked through the worktree file when that is exactly
/// the blob's size, else it counts as no zip.
pub(crate) fn starts_like_zip_within(repo: &Repository, path: &str, id: Oid, limit: usize) -> bool {
    let odb = (!id.is_zero()).then(|| repo.odb().ok()).flatten();
    let Some((size, _)) = odb.as_ref().and_then(|o| o.read_header(id).ok()) else {
        return worktree_starts_like_zip(repo, path, None);
    };
    if size <= limit {
        return repo.find_blob(id).is_ok_and(|b| b.content().starts_with(ZIP_MAGIC));
    }
    let mut head = [0u8; 4];
    // Bound to a local so the reader (which borrows `odb`) drops before `odb`.
    let is_zip = match odb.as_ref().map(|o| o.reader(id)) {
        Some(Ok((mut r, _, _))) => std::io::Read::read_exact(&mut r, &mut head).is_ok_and(|()| &head == ZIP_MAGIC),
        _ => worktree_starts_like_zip(repo, path, Some(size as u64)),
    };
    is_zip
}

/// Whether the worktree file `path` starts with [`ZIP_MAGIC`]. Reads four
/// bytes, never more. With `size`, a file of any other length is no zip.
fn worktree_starts_like_zip(repo: &Repository, path: &str, size: Option<u64>) -> bool {
    let Some(p) = repo.workdir().map(|w| w.join(path)) else { return false };
    let Ok(meta) = std::fs::symlink_metadata(&p) else { return false };
    if !meta.is_file() || size.is_some_and(|s| s != meta.len()) {
        return false;
    }
    let mut head = [0u8; 4];
    crate::fs_safe::open_regular(&p)
        .is_ok_and(|(mut f, _)| std::io::Read::read_exact(&mut f, &mut head).is_ok() && &head == ZIP_MAGIC)
}

/// Every hit in `files`, uncapped (the fingerprint covers all of them).
fn scan_hits(files: &[AddedFile], known: &[KnownSecret]) -> Vec<Hit> {
    let mut out = Vec::new();
    let mut seen = HashMap::new();
    for (f, file) in files.iter().enumerate() {
        let spot = |at: Vec<(usize, Bytes)>| Spot { file: f, at };
        let path = file.path.as_str();
        if let Some((rule, kind)) = sensitive_file(path).filter(|(r, _)| file.is_new && !(*r == "key-file" && file.zip)) {
            let body: String = file.lines.iter().map(|(_, l)| l.as_str()).collect::<Vec<_>>().join("\n");
            push_hit(&mut out, &mut seen, SecretFinding {
                file: path.into(), line: None, rule: rule.into(), kind: kind.into(), yours: false, preview: None,
            }, &body, true, spot(Vec::new()));
        }
        let env_file = is_env_file(path);
        let mcp_config = is_mcp_config(path);
        let doc_file = !file.is_ref && is_doc_file(path);
        let generic_ok = file.is_ref || (!is_test_path(path) && !is_lockfile(path));
        // AWS needs the key id AND a secret within a few lines of it:
        // (line number, index into `file.lines`), sorted. `range_files`
        // appends lines from several commits, so the numbers aren't monotonic.
        let mut aws_secret_lines: Vec<(u32, usize)> = file
            .lines
            .iter()
            .enumerate()
            .filter(|(_, (_, l))| aws_named_secrets(l).next().is_some())
            .map(|(i, (n, _))| (*n, i))
            .collect();
        aws_secret_lines.sort_unstable();
        // Lines near a Firebase web config's other keys, sorted and unique.
        let mut firebase_lines: Vec<u32> =
            file.lines.iter().filter(|(_, l)| FIREBASE_CONTEXT.is_match(l)).map(|(n, _)| *n).collect();
        firebase_lines.sort_unstable();
        firebase_lines.dedup();

        for (idx, (n, line)) in file.lines.iter().enumerate() {
            let line = line.as_str();
            // Only the generic rule is held to the first MAX_LINE_BYTES.
            let head: &str = if line.len() > MAX_LINE_BYTES {
                let mut end = MAX_LINE_BYTES;
                while !line.is_char_boundary(end) {
                    end -= 1;
                }
                &line[..end]
            } else {
                line
            };
            let at = |rule: &str, kind: String, yours: bool| SecretFinding {
                file: path.into(), line: Some(*n), rule: rule.into(), kind, yours, preview: None,
            };
            let next_public = NEXT_PUBLIC_ASSIGN.is_match(line);
            let firebase_key = line.to_ascii_lowercase().contains("apikey")
                && any_within(&firebase_lines, *n, 8);
            let public_web_value = next_public || firebase_key;
            let words = escapes_as_spaces(line);
            // Every rule runs on every line and every value it flags is hashed
            // into the fingerprint, so editing any of them asks again. A value
            // inside a span already reported here is hashed but not listed twice.
            let mut claimed = Spans::default();

            for k in known.iter() {
                let found: Vec<(usize, Bytes)> =
                    line.match_indices(k.value.as_str()).map(|(b, v)| (idx, b..b + v.len())).collect();
                for (_, r) in &found {
                    claimed.claim(r.start, r.end);
                }
                if !found.is_empty() {
                    let f = at("your-credential", k.label.clone(), true).masked_tail(&k.value);
                    push_hit(&mut out, &mut seen, f, &k.value, true, spot(found));
                }
            }
            for (r, start, end, shown) in token_hits(&words, public_web_value, &mut claimed) {
                let token = &line[start..end];
                let f = at(r.id, r.kind.into(), false).masked(token);
                push_hit(&mut out, &mut seen, f, token, shown, spot(vec![(idx, start..end)]));
            }
            if let Some(m) = AWS_KEY_ID.find(&words) {
                let window = window_of(&aws_secret_lines, *n, 5);
                // As it is written too: a `%` may stand before one.
                let bare = || aws_bare_secrets(&words).chain(aws_bare_secrets(line));
                let near = !window.is_empty() || bare().next().is_some();
                if near && !is_placeholder(m.as_str()) {
                    // The id plus every secret line near it: a new secret is a new question.
                    let mut v = m.as_str().to_string();
                    for &(_, i) in window {
                        v.push('\u{0}');
                        v.push_str(&file.lines[i].1);
                    }
                    v.push('\u{0}');
                    v.push_str(line);
                    claimed.claim(m.start(), m.end());
                    // The preview shows the key id, never the secret beside it.
                    let f = at("aws-access-key", "AWS access key".into(), false).masked(m.as_str());
                    // The id, the secret beside it and the named ones near it.
                    let here = AWS_KEY_ID.find_iter(&words).map(|m| m.range()).chain(bare());
                    let near = window.iter().flat_map(|&(_, i)| aws_named_secrets(&file.lines[i].1).map(move |r| (i, r)));
                    push_hit(&mut out, &mut seen, f, &v, true, spot(here.map(|r| (idx, r)).chain(near).collect()));
                }
            }
            let escaped = escaped_inline_key(line);
            if PEM_HEADER.is_match(line) || escaped {
                let inline = escaped || PEM_INLINE_BODY.is_match(line);
                // This diff's lines only: the next commit's are another file.
                let block = &file.lines[..file.segment_end(idx)];
                // The file's next line, added or unchanged: an added header
                // over a key body the diff didn't touch is still a key.
                let next = block
                    .get(idx + 1)
                    .filter(|(m, _)| *m == n + 1)
                    .map(|(_, l)| l.as_str())
                    .or_else(|| file.unchanged.get(&idx).and_then(|u| u.first()).map(String::as_str))
                    .filter(|l| PEM_BODY_LINE.is_match(l));
                if inline || next.is_some() {
                    // A header only its escapes spell (`BEGIN%20RSA…`) has
                    // its whole key on this line.
                    let v = match PEM_HEADER.find(line) {
                        Some(h) => {
                            claimed.claim(h.start(), h.end());
                            pem_block(block, &file.unchanged, idx, h.start(), h.as_str())
                        }
                        None => line.to_string(),
                    };
                    let body = next.map(|l| (idx + 1, 0..l.len())).filter(|(i, _)| *i < block.len());
                    let whole = spot([(idx, 0..line.len())].into_iter().chain(body).collect());
                    push_hit(&mut out, &mut seen, at("private-key", "private key".into(), false), &v, true, whole);
                }
            }
            if env_file && !next_public {
                if let Some(c) = ENV_ASSIGN.captures(line) {
                    let name = c.get(1).map(|m| m.as_str()).unwrap_or("");
                    let raw = c.get(2);
                    let value = env_value(raw.map(|m| m.as_str()).unwrap_or(""));
                    if !name.starts_with("NEXT_PUBLIC_") && ENV_CREDENTIAL_NAME.is_match(name) && env_value_is_credential(value) {
                        let (s0, e0) = raw.map(|m| (m.start(), m.end())).unwrap_or((0, line.len()));
                        let shown = claimed.claim(s0, e0);
                        let f = at("env-credential", format!("credential in a .env file ({name})"), false).masked_tail(value);
                        push_hit(&mut out, &mut seen, f, value, shown, spot(vec![(idx, s0..e0)]));
                    }
                }
            }
            if mcp_config {
                for c in MCP_ENV_PAIR.captures_iter(line) {
                    let (Some(name), Some(m)) = (c.get(1), c.get(2)) else { continue };
                    let name = name.as_str();
                    if ENV_CREDENTIAL_NAME.is_match(name) && env_value_is_credential(m.as_str()) {
                        let shown = claimed.claim(m.start(), m.end());
                        let f = at("mcp-env-credential", format!("credential in an MCP config ({name})"), false).masked_tail(m.as_str());
                        push_hit(&mut out, &mut seen, f, m.as_str(), shown, spot(vec![(idx, m.range())]));
                    }
                }
            }
            if generic_ok && !public_web_value {
                for c in GENERIC_ASSIGN.iter().flat_map(|re| re.captures_iter(head)) {
                    let Some(m) = c.get(1) else { continue };
                    let v = m.as_str();
                    let name = c.get(0).map(|all| &head[all.start()..m.start()]).unwrap_or("");
                    // Its quotes may be escaped, which `next_public` doesn't read.
                    let public = name.strip_prefix("NEXT_PUBLIC_").is_some_and(|rest| {
                        !rest.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_').starts_with(['.', '-'])
                    });
                    let plausible = !public
                        && !is_placeholder(v)
                        && (shannon_entropy(v) > 4.0 || (is_hex_secret(v) && !names_a_digest(name)))
                        && v.chars().any(|c| c.is_ascii_digit())
                        && v.chars().any(|c| c.is_ascii_alphabetic())
                        && !v.contains("://")
                        // An example JWT in prose docs is an illustration.
                        && !(doc_file && JWT.is_match(v));
                    if plausible {
                        let shown = claimed.claim(m.start(), m.end());
                        let f = at("generic-secret", "hard-coded secret".into(), false).masked_tail(v);
                        push_hit(&mut out, &mut seen, f, v, shown, spot(vec![(idx, m.range())]));
                    }
                }
            }
        }
    }
    out
}

// ─── Redaction (one line of text shown to people) ──────────────────────

/// What a redacted value reads as.
pub const REDACTED: &str = "[redacted]";

/// `NAME=value` anywhere on a line (a command's inline env), quoted or not,
/// read twice as [`GENERIC_ASSIGN`] is.
static INLINE_ASSIGN: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        Regex::new(r#"\b([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s"']+)"#).unwrap(),
        Regex::new(&format!(r#"{EDGE}([A-Za-z_][A-Za-z0-9_]*)=(\\*"[^"]*"|\\*'[^']*'|[^\s"']+)"#)).unwrap(),
    ]
});
/// Every assignment on `line`, one inside another's quotes too
/// (`ENV="API_KEY=… make"`): group 1 its name, group 2 its value.
fn inline_assignments(line: &str) -> impl Iterator<Item = regex::Captures<'_>> {
    INLINE_ASSIGN.iter().flat_map(move |re| {
        let mut at = 0;
        std::iter::from_fn(move || {
            let found = re.captures_at(line, at)?;
            let value = found.get(2)?;
            let quoted = value.as_str().trim_start_matches('\\').starts_with(['"', '\'']);
            at = if quoted { value.start() } else { value.end() };
            Some(found)
        })
    })
}

/// What stands around a value and isn't its own.
const AROUND_VALUE: [char; 3] = ['"', '\'', '\\'];

/// `value` without the quotes around it, escaped or not.
fn bare_value(value: &str) -> &str {
    let quotes = ['"', '\''];
    let escaped = value.starts_with('\\') && value.trim_start_matches('\\').starts_with(quotes);
    if escaped { value.trim_matches(AROUND_VALUE) } else { value.trim_matches(quotes) }
}
/// A bearer token (`Authorization: Bearer …`, `curl -H "…Bearer …"`).
static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?-u:\b)bearer\s+([A-Za-z0-9._~+/=\-]{8,})").unwrap());
/// The password of a URL's userinfo (`https://user:pass@host`).
static URL_PASSWORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"://[^/\s:@]+:([^@\s/]+)@").unwrap());

/// `line` with every value the guard's rules would call a secret replaced by
/// [`REDACTED`]: your own credentials, the prefixed provider tokens, AWS key
/// ids, credential-named assignments (`TOKEN=…`, `api_key: "…"`), bearer
/// tokens and URL passwords. Unlike a scan it leans to over-redacting (no
/// entropy or placeholder filter): it guards text shown on screen, such as a
/// refused command in the journal, not a commit. Pure.
pub fn redact_line(line: &str, known: &[KnownSecret]) -> String {
    replace_spans(line, secret_spans(line, known))
}

/// Where in `line` [`redact_line`] finds a value, in no order.
fn secret_spans(line: &str, known: &[KnownSecret]) -> Vec<(usize, usize)> {
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for k in known.iter().filter(|k| !k.value.is_empty()) {
        spans.extend(line.match_indices(k.value.as_str()).map(|(at, v)| (at, at + v.len())));
    }
    let words = escapes_as_spaces(line);
    for r in TOKEN_RULES.iter() {
        spans.extend(r.re.find_iter(&words).map(|m| (m.start(), m.end())));
    }
    spans.extend(AWS_KEY_ID.find_iter(&words).map(|m| (m.start(), m.end())));
    for c in INLINE_ASSIGN.iter().flat_map(|re| re.captures_iter(line)) {
        let (Some(name), Some(v)) = (c.get(1), c.get(2)) else { continue };
        let value = bare_value(v.as_str());
        if ENV_CREDENTIAL_NAME.is_match(name.as_str()) && !value.trim_matches('\\').is_empty() && !value.starts_with('$') {
            spans.push((v.start(), v.end()));
        }
    }
    for re in GENERIC_ASSIGN.iter().chain([&*BEARER, &*URL_PASSWORD]) {
        spans.extend(re.captures_iter(line).filter_map(|c| c.get(1)).map(|m| (m.start(), m.end())));
    }
    spans
}

fn replace_spans(line: &str, mut spans: Vec<(usize, usize)>) -> String {
    if spans.is_empty() {
        return line.to_string();
    }
    spans.sort_unstable();
    let mut out = String::with_capacity(line.len());
    let mut at = 0;
    for (start, end) in spans {
        if end <= at {
            continue;
        }
        if start >= at {
            out.push_str(&line[at..start]);
            out.push_str(REDACTED);
        }
        at = end;
    }
    out.push_str(&line[at..]);
    out
}

/// `text` with every secret a scan finds in it replaced by [`REDACTED`], so a
/// scan of the result finds none (#1950): the value where it was found and,
/// when it reads as a key, wherever else it is written, a private key whole. A line the scan still
/// stops at goes whole. A text without one comes back as it was.
pub fn redact_text(text: &str, known: &[KnownSecret]) -> String {
    let found = |lines: &[String]| -> Vec<(usize, String)> {
        let block = TextBlock { label: "text".into(), text: lines.join("\n"), first_line: None, whole_file: false };
        let hits = scan_hits(&text_files(vec![block]).files, known);
        hits.into_iter().filter_map(|h| Some((h.finding.line? as usize - 1, h.finding.rule))).collect()
    };
    let mut lines: Vec<String> = text.split('\n').map(String::from).collect();
    let (mut values, mut aws_values, mut keys) = (Vec::new(), Vec::new(), Vec::new());
    let hits = found(&lines);
    // An AWS secret is beside its key id, up to five lines away.
    let last = lines.len() - 1;
    let beside: BTreeSet<usize> = hits
        .iter()
        .filter(|(_, rule)| rule == "aws-access-key")
        .flat_map(|(at, _)| at.saturating_sub(5)..=(at + 5).min(last))
        .collect();
    // Read as the scan reads it, an escaped character ending a word, and as
    // it is written.
    let reads = |line: &str| [escapes_as_spaces(line).into_owned(), line.to_string()];
    for &i in &beside {
        for read in reads(&lines[i]) {
            aws_values.extend(aws_named_secrets(&read).chain(aws_bare_secrets(&read)).map(|r| lines[i][r].to_string()));
        }
    }
    for (at, rule) in &hits {
        if rule == "private-key" {
            if !keys.iter().any(|k: &std::ops::RangeInclusive<usize>| k.contains(at)) {
                keys.push(*at..=key_end(&lines, *at));
            }
            continue;
        }
        let spans = secret_spans(&lines[*at], known);
        values.extend(spans.iter().map(|&(start, end)| lines[*at][start..end].to_string()));
        lines[*at] = replace_spans(&lines[*at], spans);
    }
    // After every line's own values: with a part of one gone, no rule finds it.
    for i in beside {
        let mut spans = Vec::new();
        for read in reads(&lines[i]) {
            let found = [&*AWS_SECRET_NAMED, &*AWS_SECRET_BARE].into_iter().flat_map(|re| re.captures_iter(&read));
            spans.extend(found.filter_map(|c| c.get(1)).map(|m| (m.start(), m.end())));
        }
        values.extend(spans.iter().map(|&(start, end)| lines[i][start..end].to_string()));
        lines[i] = replace_spans(&lines[i], spans);
    }
    values.iter_mut().for_each(|v| *v = v.trim_matches(AROUND_VALUE).to_string());
    // The last first, so the lines before it keep their places.
    for key in keys.into_iter().rev() {
        let (first, last) = (&lines[*key.start()], &lines[*key.end()]);
        let before = first.find("-----BEGIN").map_or("", |i| &first[..i]);
        let after = last.rfind("-----END").and_then(|i| last[i..].splitn(3, "-----").nth(2)).unwrap_or("");
        let line = format!("{before}{REDACTED}{after}");
        lines.splice(key, [line]);
    }
    // Elsewhere, only what reads as a made-up key: `STORE=postgres` beside a
    // key goes there, and the word stays in the rest of the text. What an AWS
    // rule found is one, a digit in it or not.
    values.retain(|v| v.len() >= 16 && v.bytes().any(|b| b.is_ascii_digit()) && (shannon_entropy(v) >= 3.5 || is_hex_secret(v)));
    values.extend(aws_values);
    values.sort_unstable_by_key(|v| std::cmp::Reverse(v.len()));
    // Nothing is left by now, unless a rule of the scan is one `secret_spans`
    // doesn't know.
    let mut lines: Vec<String> = values.iter().fold(lines.join("\n"), |t, v| t.replace(v.as_str(), REDACTED)).split('\n').map(String::from).collect();
    loop {
        let left = found(&lines);
        if left.is_empty() {
            return lines.join("\n");
        }
        for (at, _) in left {
            lines[at] = REDACTED.to_string();
        }
    }
}

/// The last line of the private key whose header is on line `at`: its END, or,
/// for a key cut short, the last line that reads as key material.
fn key_end(lines: &[String], at: usize) -> usize {
    let body = |l: &String| !l.trim().is_empty() && !l.trim().contains(' ') && l.trim().bytes().all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b));
    let header = |l: &String| l.trim_start().starts_with("Proc-Type:") || l.trim_start().starts_with("DEK-Info:");
    if lines[at].contains("-----END") {
        return at;
    }
    let rest = &lines[at + 1..];
    let ends = rest.iter().take_while(|l| !PEM_HEADER.is_match(l)).position(|l| l.contains("-----END"));
    at + ends.map_or_else(|| rest.iter().take_while(|l| body(l) || header(l)).count(), |n| n + 1)
}

/// Where the guard's rules find a credential in `files`: every hit, a value
/// inside another one's included.
pub(crate) fn credential_spots(files: &[AddedFile], known: &[KnownSecret]) -> Vec<Spot> {
    scan_hits(files, known).into_iter().map(|h| h.spot).collect()
}

/// `NAME="value` with no closing quote on its line: a command cut short.
static OPEN_ASSIGN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r#"{EDGE}([A-Za-z_][A-Za-z0-9_]*)={QUOTE}([^"']+)$"#)).unwrap());
/// A terminal's colour (or any other `ESC [` sequence), as its bytes or
/// written as an escape (`\u001b[32m`).
static COLOUR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:\x1b|\\(?:u001[bB]|x1[bB]|0?33|e))\[[0-9;:?]*[A-Za-z]").unwrap());

/// `text` without its colour codes.
pub(crate) fn without_colours(text: &str) -> Cow<'_, str> {
    COLOUR.replace_all(text, "")
}

/// `text` with each colour code read as spaces, so a key right after one
/// starts a word like any other. No byte moves, as in [`breaks_as_spaces`].
pub(crate) fn colours_as_spaces(text: &str) -> Cow<'_, str> {
    COLOUR.replace_all(text, |c: &regex::Captures| " ".repeat(c[0].len()))
}

/// What a scan doesn't ask about on a line, and a copy that leaves this Mac
/// shouldn't carry either: a bearer token and a URL's password and, with
/// `env` (text that is no code), the value of an `UPPER_SNAKE` variable named
/// like a credential (`cat .env`, a command's inline env), as
/// [`variable_is_credential`] judges it.
pub(crate) fn carried_credentials(line: &str, env: bool) -> Vec<Bytes> {
    let mut out = Vec::new();
    for (re, words) in [(&*BEARER, false), (&*URL_PASSWORD, true)] {
        let values = re.captures_iter(line).filter_map(|c| c.get(1));
        let real = values.filter(|m| {
            let v = m.as_str();
            // "Bearer authentication" is prose: a token has a digit.
            env_value_is_credential(v) && shannon_entropy(v) >= 3.0 && (words || v.bytes().any(|b| b.is_ascii_digit()))
        });
        out.extend(real.map(|m| m.range()));
    }
    if env {
        let open = OPEN_ASSIGN.captures_iter(line).map(|c| (c, true));
        for (c, open) in inline_assignments(line).map(|c| (c, false)).chain(open) {
            let (Some(name), Some(v)) = (c.get(1), c.get(2)) else { continue };
            // What marks a cut, or closes the quote around the command, is no
            // part of the value, nor are the words after it.
            let written = if open { v.as_str().split('…').next().unwrap_or_default() } else { v.as_str() };
            let written = written.trim_end_matches(['…', '`']);
            let value = without_colours(written);
            let least = if open || v.as_str().contains('…') { CUT_MIN } else { MADE_UP_MIN };
            if variable_is_credential(name.as_str(), bare_value(&value), least) {
                out.push(v.start()..v.start() + written.len());
            }
        }
    }
    out
}

/// A made-up value is at least this long…
const MADE_UP_MIN: usize = 16;
/// …and one cut short is taken from this many of its characters on.
const CUT_MIN: usize = 8;

/// Whether `value` reads like the credential its variable's `name` says it
/// is. After a last word like `PASSWORD` or `SECRET`, short of what only says
/// which one ([`which_one`]), it can be any text, short of code that names one
/// (`config.db.password`). A `KEY`, a `TOKEN` or an `AUTH`, and any of these
/// words elsewhere in the name (`DB_PASSWORD_EU`, `TOKEN_GITHUB`), is as often
/// a setting's (`JIRA_KEY`, `SSH_KEY_PATH`), so there the value has to read as
/// made up ([`reads_made_up`], from `least` characters on). Never `$TOKEN`, a
/// placeholder, a number, a path, or what the name says is no credential
/// ([`names_no_credential`]).
fn variable_is_credential(name: &str, value: &str, least: usize) -> bool {
    if !name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') || name.starts_with("NEXT_PUBLIC_") {
        return false;
    }
    if value.starts_with(['/', '~', '.']) || !(env_value_is_credential(value) || least == CUT_MIN && is_cut_value(value)) {
        return false;
    }
    let last = which_one(name);
    if ["PASSWORD", "PASSWD", "PWD", "SECRET", "CREDENTIAL", "CREDENTIALS"].iter().any(|w| last.ends_with(w)) {
        // `correct.horse.battery` may be one: code says what it reads.
        return !(value.contains('.') && names_credential(value) && is_words(value));
    }
    let words = || name.split('_').map(|w| w.trim_end_matches(|c: char| c.is_ascii_digit())).map(|w| w.strip_suffix('S').unwrap_or(w));
    let password = words().any(|w| w == "PWD" || ["PASSWORD", "PASSWD", "SECRET", "CREDENTIAL"].iter().any(|p| w.ends_with(p)));
    let key = ends_in_key(name) || words().any(|w| w == "KEY" || w == "AUTH" || w.ends_with("APIKEY") || w.ends_with("TOKEN"));
    // A password is often shorter than a key.
    let least = if password { CUT_MIN } else { least };
    (password || key && !names_no_credential(name, value)) && !is_path(value) && reads_made_up(value, least)
}

/// Whether the last word of `name`, short of which one it is, ends in `KEY`,
/// `TOKEN` or `AUTH` (`SSHKEY`, `GOOGLE_OAUTH`).
fn ends_in_key(name: &str) -> bool {
    let last = which_one(name);
    let last = last.strip_suffix('S').unwrap_or(last);
    ["KEY", "TOKEN", "AUTH"].iter().any(|w| last.ends_with(w))
}

/// Whether a `KEY`, a `TOKEN` or an `AUTH` in `name` is no credential's: a
/// public key, a key that only tells one request or one cached thing from
/// another, and the id or the digest of a key.
fn names_no_credential(name: &str, value: &str) -> bool {
    const PUBLIC: [&str; 3] = ["PUBLIC_KEY", "PUBLISHABLE_KEY", "ANON_KEY"];
    const OF_A_REQUEST: [&str; 3] = ["IDEMPOTENCY_KEY", "DEDUPE_KEY", "DEDUPLICATION_KEY"];
    let which = which_one(name);
    if ends_in_key(name) {
        // What comes last says what it is: `IDEMPOTENCY_SERVICE_API_KEY` and
        // `CACHE_ENCRYPTION_KEY` are credentials.
        let ends = |words: &[&str]| words.iter().any(|w| which.ends_with(w));
        // Words and a digest of what is cached.
        let cached = |part: &str| is_words(part) || part.bytes().all(|b| b.is_ascii_hexdigit());
        let id = plain_id(value);
        return PUBLIC.iter().any(|k| which.strip_suffix('S').unwrap_or(which).ends_with(k))
            || ends(&OF_A_REQUEST) && id.is_some()
            || ends(&["CACHE_KEY"]) && id.is_some_and(|id| id.split(['-', '_', ':', '/']).all(cached));
    }
    let last = |name: &str| name.rsplit('_').next().unwrap_or_default().to_string();
    PUBLIC.iter().chain(&OF_A_REQUEST).any(|k| name.contains(k))
        || matches!(last(which).as_str(), "ID" | "IDS" | "FINGERPRINT")
        || names_a_digest(&last(name))
}

/// `value`, short of what closes the list or the string around it, when it
/// is made of an id's characters alone (with any other, more than one thing
/// may be in it: `KEY=…&TOKEN=…`) and starts like no provider's token.
fn plain_id(value: &str) -> Option<&str> {
    let id = value.trim_end_matches(['\\', ',', ';', ')']);
    let plain = id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b));
    (plain && !PUBLIC_PREFIX.is_match(id)).then_some(id)
}

/// Whether `value` is a file's or an object's path with no `/` in front, or a
/// cloud resource's name (`arn:aws:…`): folders with names, then anything. A
/// base64 key has a `/` too, and no words before it: with no extension to
/// tell, the first folder is lower-case. A path has no `:`.
fn is_path(value: &str) -> bool {
    let Some(value) = plain_id(value) else { return false };
    if value.starts_with("arn:") {
        return true;
    }
    let Some((folders, file)) = value.rsplit_once('/') else { return false };
    static EXTENSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[A-Za-z][A-Za-z0-9]{0,5}$").unwrap());
    let first = folders.split('/').next().unwrap_or_default();
    let word = first.len() >= 4 && first.bytes().all(|b| b.is_ascii_lowercase() || b"-_.".contains(&b));
    !value.contains(':') && is_words(folders) && (word || EXTENSION.is_match(file))
}

/// `name` without what follows its last word and only says which one it is
/// (`API_KEY_2`, `API_KEY_V2`, `DB_PASSWORD_PRODUCTION`, `API_KEY_CI_TEST_1`).
fn which_one(name: &str) -> &str {
    static WHICH: LazyLock<Regex> = LazyLock::new(|| {
        let environments = "PROD|PRODUCTION|STAGING|STAGE|DEV|DEVELOPMENT|TEST|TESTING|LOCAL|LIVE|SANDBOX|PREVIEW|QA|UAT|CI";
        Regex::new(&format!("(?:_(?:{environments}|V)?|[0-9]+)+$")).unwrap()
    });
    &name[..WHICH.find(name).map_or(name.len(), |m| m.start())]
}

/// [`reads_made_up`] of a whole value.
fn reads_random(value: &str) -> bool {
    reads_made_up(value, MADE_UP_MIN)
}

/// Whether `value` reads like a made-up key rather than a name for
/// something: `least` or more characters with no space, a digit among them,
/// as varied as a random one, and not words (digits alone are).
fn reads_made_up(value: &str, least: usize) -> bool {
    // A short one can't have 3.5 bits a character.
    let varied = (value.len() as f64).log2() - 0.5;
    value.len() >= least
        && !value.contains(char::is_whitespace)
        && value.bytes().any(|b| b.is_ascii_digit())
        && (shannon_entropy(value) >= varied.min(3.5) || is_hex_secret(value))
        && !value.contains("://")
        && !is_words(value)
}

/// Whether the start of a value that was cut short could be a credential's:
/// no stand-in, and no reference to another variable.
fn is_cut_value(value: &str) -> bool {
    value.len() >= CUT_MIN && !says_placeholder(value) && !value.starts_with('$')
}

/// Whether `value` reads as the credential an MCP config's `env` rule asks
/// about, when its name has a word for one. Pure.
pub(crate) fn reads_as_credential(value: &str) -> bool {
    env_value_is_credential(value)
}

/// Whether `text` holds a private key. Pure.
pub(crate) fn holds_private_key(text: &str) -> bool {
    let without = |text: &str| crate::findings::withhold_keys(text, crate::findings::Unfinished::StopsAtOtherText, &mut |_| {});
    text.contains("BEGIN") && without(text) != text
}

/// Where `text` holds the material of its private keys, its escapes read as
/// [`unescaped`] does: after a header, and any armor headers under it
/// (`Proc-Type: …`), its lines. A line is one word of [`KEY_LINE_MIN`] or more
/// base64 characters, and the last may be shorter. Each can be what an `echo`
/// or a `printf` of its own writes. Anything else ends the key, a word that
/// names a program too ([`names_a_program`]): the text may be a command, with
/// more of it after or between. Lines with only breaks between them are one
/// place. In order, apart. Linear. Pure.
///
/// [`KEY_LINE_MIN`]: crate::findings::KEY_LINE_MIN
pub(crate) fn key_material(text: &str) -> Vec<Bytes> {
    use crate::findings::{KEY_HEADER, KEY_LINE_MIN};
    // Between two lines: breaks, and what a string split across lines puts
    // there (`\n" +`).
    const BETWEEN: &str = r#"(?:[\s"',\\]|\+[\s"'])*"#;
    static ARMOR: LazyLock<Regex> = LazyLock::new(|| {
        let encrypted = r"Proc-Type:[ +]*[0-9],[ +]*ENCRYPTED|DEK-Info:[ +]*[A-Z0-9-]+,[ +]*[0-9A-Fa-f]+";
        Regex::new(&format!(r"\A{BETWEEN}(?:{encrypted}|[A-Za-z][A-Za-z0-9-]{{0,30}}:[^\n]*\n)")).unwrap()
    });
    const WORD: &str = "[A-Za-z0-9+/]+={0,2}";
    static LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\A({BETWEEN})({WORD})")).unwrap());
    // The rest of a command, and the next one: `' >> key.pem; echo '`. The
    // string it wrote can end with a break of its own. What it writes is on its
    // line: a word on the next one is a command.
    static ECHOED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(r#"\A((?:\n["'])?[^\n;]{{0,200}}?(?:\n|;|&&)\s*(?:echo|printf)[ \t]+(?:-[neE]+[ \t]+)?(?:["']%s\s*["'][ \t]+)?["']?)({WORD})"#)).unwrap()
    });
    // What follows a last line: it is alone on its own, or in quotes. After its
    // `=`, a value would make it a variable's name.
    static ENDS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\A(?:["',\\)\]}]|[ \t]*[\r\n]|\s*(?:-----END|\z))"#).unwrap());
    static ENDS_PADDED: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\A["'\\]*(?:[\s,;&|<>)\]}]|-----END|\z)"#).unwrap());
    let ends = |word: &str, rest: &str| match word.ends_with('=') {
        true => ENDS_PADDED.is_match(rest) && !rest.starts_with("\"\"") && !rest.starts_with("''"),
        false => ENDS.is_match(rest),
    };
    if !text.contains("BEGIN") {
        return Vec::new();
    }
    let (read, at) = unescaped_at(text);
    let headers: Vec<regex::Match> = KEY_HEADER.find_iter(&read).collect();
    let mut out: Vec<Bytes> = Vec::new();
    for (n, header) in headers.iter().enumerate() {
        let own = &read[..headers.get(n + 1).map_or(read.len(), |next| next.start())];
        let mut end = header.end();
        while let Some(armor) = ARMOR.find(&own[end..]) {
            end += armor.end();
        }
        let mut lines = 0;
        loop {
            let rest = &own[end..];
            let its_own = |line: &regex::Captures| {
                let (between, word) = (&line[1], &line[2]);
                // A first line this long is taken for a key's, whatever it
                // spells, short of a path from the root.
                let runs = names_a_program(word) && (lines > 0 || word.starts_with('/'));
                let last = || lines > 0 && ends(word, &rest[line[0].len()..]);
                !(lines > 0 && between.is_empty()) && !runs && (word.len() >= KEY_LINE_MIN || last())
            };
            let found = [&LINE, &ECHOED].into_iter().find_map(|line| line.captures(rest).filter(its_own));
            let Some(line) = found else { break };
            let (between, word) = (&line[1], &line[2]);
            let start = end + between.len();
            end = start + word.len();
            match out.last_mut().filter(|_| lines > 0 && between.trim().is_empty()) {
                Some(place) => place.end = at[end],
                None => out.push(at[start]..at[end]),
            }
            lines += 1;
            if word.len() < KEY_LINE_MIN {
                break;
            }
        }
    }
    out
}

/// Whether a shell could find a program by `word`, all of base64's
/// characters: a path from the root or a command's name, in any case since a
/// Mac's disk reads `/BIN/Make` as `/bin/make`, or a path in words.
fn names_a_program(word: &str) -> bool {
    /// More than the commands with a name of letters and digits alone take.
    const NAME_MAX: usize = 16;
    if word.contains('=') {
        return false;
    }
    let words = is_words(&word.to_ascii_lowercase());
    match word.find('/') {
        Some(0) => words,
        Some(_) => is_words(word),
        None => words && word.len() <= NAME_MAX && !word.contains('+'),
    }
}

/// Where `text`, from an MCP config, holds a credential whatever it is
/// called: what a scan finds, but for private keys ([`key_material`]), and
/// [`carried_credentials`]. They may overlap, in no order. Pure.
pub(crate) fn credentials_in(text: &str) -> Vec<Bytes> {
    let (mut starts, mut lines, mut start) = (Vec::new(), Vec::new(), 0);
    for (line, n) in text.split('\n').zip(1..) {
        // A shorter one holds nothing a rule knows.
        if line.len() >= CUT_MIN {
            starts.push(start);
            lines.push((n, line.to_string()));
        }
        start += line.len() + 1;
    }
    if lines.is_empty() {
        return Vec::new();
    }
    let file = AddedFile { path: MCP_CONFIG_FILES[0].into(), lines, ..AddedFile::default() };
    let hits = scan_hits(std::slice::from_ref(&file), &[]).into_iter().filter(|hit| hit.finding.rule != "private-key");
    let found = hits.flat_map(|hit| hit.spot.at);
    let carried = file.lines.iter().enumerate().flat_map(|(i, (_, line))| carried_credentials(line, true).into_iter().map(move |at| (i, at)));
    found.chain(carried).map(|(i, at)| starts[i] + at.start..starts[i] + at.end).collect()
}

/// Whether `value` is words, joined by hyphens, dots or the like
/// (`node-modules-v3-linux`, `keys/deploy_ed25519`,
/// `process.env.API_TOKEN`): each letters of one case, a capital first or in
/// camel case, with numbers only after a word.
pub(crate) fn is_words(value: &str) -> bool {
    static WORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:(?:[A-Z]?[a-z]+|[A-Z]+)[0-9]*(?:[A-Z][a-z]+[0-9]*)*|[0-9]+)$").unwrap()
    });
    value.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).all(|w| WORD.is_match(w))
}

/// Where a text the journal may have cut holds a credential cut short, too
/// short for the rule that knows it whole: a provider's prefix with
/// [`CUT_MIN`] or more of its own characters, the value of a quoted `api_key`
/// or the like whose closing quote is gone, a URL's password with no `@` yet,
/// a named AWS secret under its 40 characters, or half or more of a `known`
/// one (never under [`MIN_KNOWN_SECRET_LEN`] characters). The journal keeps the
/// first 120 characters of a command and of a result's first line, and a
/// stalled stage's notice the first 59 of its command and a `…` with more
/// words after it: so each is looked for at the end of `text` and before a
/// `…`. Colour codes and written line breaks read as spaces; a value that may
/// hold an escape is looked for as it is written too.
pub(crate) fn cut_credentials(text: &str, known: &[KnownSecret]) -> Vec<Bytes> {
    const END: &str = r"(?:…|\.\.\.\z|\z)";
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        let shapes: Vec<String> = TOKEN_SHAPES.iter().map(|(p, of)| format!("{p}{of}{{{CUT_MIN},}}")).collect();
        Regex::new(&format!(r"{EDGE}({}){END}", shapes.join("|"))).unwrap()
    });
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(r#"(?i){EDGE}{GENERIC_NAME}(?:{QUOTE})?\s*(?::|=|:=|=>)\s*{QUOTE}([^"'\s…]{{{CUT_MIN},}}?){END}"#)).unwrap()
    });
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(r"(?i)([a-z][a-z0-9+.\-]*)://[^/\s:@\[]+:([^@\s/…]{{{CUT_MIN},}}?){END}")).unwrap()
    });
    static AWS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            r"(?i)secret_?(?:access_?)?key(?:{QUOTE})?\s*[:=>]+\s*(?:{QUOTE})?([A-Za-z0-9/+]{{{CUT_MIN},39}}){END}"
        ))
        .unwrap()
    });
    let written = colours_as_spaces(text);
    let text = breaks_as_spaces(&written);
    let mut out: Vec<Bytes> = Vec::new();
    // `docker://node:20-alpine` is an image and its tag.
    let urls = URL.captures_iter(&written).filter(|c| !["docker", "oci"].contains(&c[1].to_ascii_lowercase().as_str()));
    // …and `http://localhost:5000"` is a host with its port, and what may
    // follow one.
    let port = |v: &str| {
        let after = v.trim_start_matches(|c: char| c.is_ascii_digit());
        (1..=5).contains(&(v.len() - after.len())) && after.starts_with(['"', '\'', '`', '\\', ')', ']', '}', '>', ',', ';', '?', '#', '-'])
    };
    let urls = urls.filter_map(|c| c.get(2)).filter(|m| is_cut_value(m.as_str()) && !port(m.as_str()));
    let aws = AWS.captures_iter(&text).filter_map(|c| c.get(1)).filter(|m| is_cut_value(m.as_str()) && !is_words(m.as_str()));
    out.extend(urls.chain(aws).map(|m| m.range()));
    for token in TOKEN.captures_iter(&escapes_as_spaces(&written)).filter_map(|c| c.get(1)) {
        // The dots after it mark the cut.
        let written = token.as_str().trim_end_matches('.');
        let rest = &written[PUBLIC_PREFIX.find(written).map_or(0, |m| m.end())..];
        if rest.len() >= CUT_MIN && !is_plain_words(rest) {
            out.push(token.start()..token.start() + written.len());
        }
    }
    let as_written = matches!(text, Cow::Owned(_)).then_some(&*written);
    for read in [Some(&*text), as_written].into_iter().flatten() {
        for value in QUOTED.captures_iter(read).filter_map(|c| c.get(1)) {
            if is_cut_value(value.as_str()) && reads_made_up(value.as_str(), CUT_MIN) {
                out.push(value.range());
            }
        }
        let ends = read.match_indices('…').map(|(at, _)| at).chain([read.trim_end_matches('.').len()]);
        for end in ends {
            out.extend(known.iter().filter_map(|k| {
                let least = MIN_KNOWN_SECRET_LEN.max(k.value.len().div_ceil(2));
                let mut starts = (least..k.value.len()).rev().filter_map(|n| k.value.get(..n));
                starts.find(|start| read[..end].ends_with(start)).map(|start| end - start.len()..end)
            }));
        }
    }
    out
}

/// Lower-case words, with numbers when there are several, or a stand-in: what
/// follows a prefix in a name that only starts like a token
/// (`npm_config_registry`, `xai-grok-2-latest`, `ghp_xxxxxxxx`).
fn is_plain_words(rest: &str) -> bool {
    let lower = |w: &str| w.bytes().all(|b| b.is_ascii_lowercase());
    let plain = |w: &str| lower(w.trim_end_matches(|c: char| c.is_ascii_digit()));
    distinct_chars(rest) < 5
        || says_placeholder(rest)
        || lower(rest)
        || (rest.starts_with(|c: char| c.is_ascii_lowercase())
            && rest.contains(['-', '_', '.'])
            && rest.split(['-', '_', '.']).all(plain))
}

/// Scan the added lines of `files` and return the first [`MAX_FINDINGS`]
/// findings. `known` are the credentials Octopush holds; a hit on one of
/// them is reported as "your … key" and wins over any pattern on the line.
pub fn scan_added(files: &[AddedFile], known: &[KnownSecret]) -> Vec<SecretFinding> {
    scan_report(files, known, false).findings
}

/// Scan `files` into a [`ScanReport`]: the capped findings for people, the
/// total, `partial`, and the fingerprint over all of it.
pub fn scan_report(files: &[AddedFile], known: &[KnownSecret], partial: bool) -> ScanReport {
    report_of(files, known, "", partial, &[])
}

/// Scan what a collector gathered, binding the fingerprint to its scope and,
/// when partial, to what it left unscanned. What the guard and Direct use.
pub fn scan_collected(c: &Collected, known: &[KnownSecret]) -> ScanReport {
    report_of(&c.files, known, c.scope, c.partial, &c.unscanned)
}

fn report_of(files: &[AddedFile], known: &[KnownSecret], scope: &str, partial: bool, unscanned: &[String]) -> ScanReport {
    let hits = scan_hits(files, known);
    let fingerprint = fingerprint_hits(&hits, scope, partial, unscanned);
    let shown: Vec<SecretFinding> = hits.into_iter().filter(|h| h.shown).map(|h| h.finding).collect();
    let total = shown.len();
    let findings = shown.into_iter().take(MAX_FINDINGS).collect();
    ScanReport { findings, total, partial, fingerprint }
}

// ─── Collecting the added side of a diff ───────────────────────────────

/// The added side of a change, and whether collecting it stopped early
/// (a limit ran out, a file was too large to read as text, or a part of what
/// is sent couldn't be read or told).
#[derive(Debug, Clone, Default)]
pub struct Collected {
    pub files: Vec<AddedFile>,
    pub partial: bool,
    /// Which action this is for: `commit`, `push`, `pr`, `worktree` or
    /// `history` (the on-demand branch scan).
    pub scope: &'static str,
    /// What a partial scan didn't read: `path@blob` for a file it couldn't
    /// (or only partly) read (`path@stat:size:mtime_ns:inode:ctime_ns` when git has no
    /// blob id for it yet), `commit <oid>` for a commit it never reached, or
    /// the name of a ref or a remote it couldn't read.
    pub unscanned: Vec<String>,
}

impl std::ops::Deref for Collected {
    type Target = [AddedFile];
    fn deref(&self) -> &[AddedFile] {
        &self.files
    }
}

/// The scanned-bytes budget for one scan, and what the scan couldn't read.
struct Budget {
    left: usize,
    exhausted: bool,
    unscanned: Vec<String>,
}

impl Budget {
    fn new() -> Self {
        Budget { left: MAX_SCAN_BYTES, exhausted: false, unscanned: Vec::new() }
    }

    /// Something that is (or may be) sent can't be read: the scan is partial.
    fn miss(&mut self, what: impl Into<String>) {
        self.exhausted = true;
        self.unscanned.push(what.into());
    }

    fn into_collected(self, files: Vec<AddedFile>, scope: &'static str) -> Collected {
        Collected { files, partial: self.exhausted, scope, unscanned: self.unscanned }
    }
}

/// `path@blob` for the unscanned list. A worktree file git hasn't hashed
/// (untracked or modified, its blob id still zero) is bound to its content by
/// `path@stat:size:mtime_ns:inode:ctime_ns` instead, so confirming a partial scan
/// can't later cover a different unread file at the same path. Hashing the
/// file would be stronger but means reading a file the scan skipped for being
/// too large, so the metadata stands in for it.
fn unscanned_entry(repo: &Repository, path: &str, id: Oid) -> String {
    if !id.is_zero() {
        return format!("{path}@{id}");
    }
    let Some(meta) = repo.workdir().and_then(|w| std::fs::symlink_metadata(w.join(path)).ok()) else {
        return format!("{path}@missing");
    };
    format!("{path}@stat:{}", content_stamp(&meta))
}

/// `size:mtime_ns:inode:ctime_ns` of a file (inode and ctime 0 where the
/// platform has none). The ctime can't be set back from user space, so a
/// rewrite with the same size and a restored mtime still changes the stamp.
fn content_stamp(meta: &std::fs::Metadata) -> String {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let (ino, ctime) = {
        use std::os::unix::fs::MetadataExt;
        (meta.ino(), meta.ctime() as i128 * 1_000_000_000 + meta.ctime_nsec() as i128)
    };
    #[cfg(not(unix))]
    let (ino, ctime) = (0u64, 0i128);
    format!("{}:{mtime}:{ino}:{ctime}", meta.len())
}

fn opts() -> DiffOptions {
    let mut o = DiffOptions::new();
    o.context_lines(0);
    // A blob past the whole scan budget is never loaded as text (libgit2's
    // default is 512 MB); `collect_added` marks the scan partial instead.
    o.max_size(MAX_SCAN_BYTES as i64);
    o
}

/// One changed file of a diff, in the diff's order.
struct Changed {
    path: String,
    /// Its new blob, zero for a worktree file git hasn't hashed.
    id: Oid,
    is_new: bool,
    /// Left in conflict by a merge or a rebase: the diff carries no content
    /// for it, so its worktree file is read, which is what a commit records.
    conflicted: bool,
}

/// What to leave out of a diff.
struct Skip<'a> {
    /// The other parents of a merge commit, or of the merge in progress: a
    /// line one of them has came from its own commits, which are scanned with
    /// it or on the remote already.
    merged: Vec<git2::Tree<'a>>,
    /// Only the files one of these names, when there is any (`git commit <path>`).
    only: &'a [String],
}

/// The number and the bytes of each line `patch` adds, up to the first one
/// `take` refuses.
fn each_added(patch: &git2::Patch, mut take: impl FnMut(u32, &[u8]) -> bool) -> Result<(), git2::Error> {
    for hunk in 0..patch.num_hunks() {
        for n in 0..patch.num_lines_in_hunk(hunk)? {
            let line = patch.line_in_hunk(hunk, n)?;
            if let (Some(at), '+') = (line.new_lineno(), line.origin()) {
                if !take(at, line.content()) {
                    return Ok(());
                }
            }
        }
    }
    Ok(())
}

/// The lines of `file` that `tree` doesn't have, by number. `None` when all
/// may be new: the file isn't in `tree`, one of the two can't be read, or
/// `tree` holds it as binary or too large to compare.
/// `worktree` is the file's content when git holds no blob for it.
fn lines_past(repo: &Repository, tree: &git2::Tree, file: &Changed, worktree: Option<&[u8]>) -> Option<HashSet<u32>> {
    let old = tree.get_path(Path::new(&file.path)).ok()?;
    if !file.id.is_zero() && old.id() == file.id && !file.conflicted {
        return Some(HashSet::new());
    }
    let old = repo.find_blob(old.id()).ok()?;
    let new = match worktree {
        Some(_) => None,
        None => Some(repo.find_blob(file.id).ok()?),
    };
    let patch = match &new {
        Some(new) => git2::Patch::from_blobs(&old, None, new, None, Some(&mut opts())),
        None => git2::Patch::from_blob_and_buffer(&old, None, worktree?, None, Some(&mut opts())),
    };
    let patch = patch.ok()?;
    let content = new.as_ref().map(|b| b.content()).or(worktree)?;
    if patch.num_hunks() == 0 && old.content() != content {
        return None;
    }
    let mut lines = HashSet::new();
    each_added(&patch, |n, _| lines.insert(n)).ok()?;
    Some(lines)
}

/// Collect the added lines of `diff`, appending to `files` (keyed by path),
/// less what `skip` leaves out. `budget` counts down the scanned bytes across
/// one scan.
///
/// Each file's patch is loaded on its own, so one that can't be read (a blob
/// a partial clone never fetched) leaves only that file unscanned and the
/// scan partial. A blob past `max_size` is never loaded: git flags it binary
/// and its patch is empty, so the size of a file with an empty one is read
/// from the object database's header, or as git found it in the worktree, and
/// such a file makes the scan partial too.
fn collect_added(repo: &Repository, diff: &Diff, skip: &Skip, files: &mut Vec<AddedFile>, budget: &mut Budget) -> AppResult<()> {
    let mut index: std::collections::HashMap<String, usize> =
        files.iter().enumerate().map(|(i, f)| (f.path.clone(), i)).collect();
    let mut order: Vec<Option<Changed>> = Vec::new();
    // Register every delta first so a newly added empty or binary file is
    // still seen (its name alone can be the finding).
    for delta in diff.deltas() {
        let new = delta.new_file();
        let conflicted = matches!(delta.status(), Delta::Conflicted);
        let path = new.path().or_else(|| delta.old_file().path().filter(|_| conflicted));
        let path = path.map(|p| p.to_string_lossy().replace('\\', "/"));
        let Some(path) = path.filter(|_| !matches!(delta.status(), Delta::Deleted)) else {
            order.push(None);
            continue;
        };
        let id = if conflicted { Oid::ZERO_SHA1 } else { new.id() };
        let theirs = |t: &git2::Tree| t.get_path(Path::new(&path)).ok().map(|e| e.id());
        if !names_file(skip.only, &path) || (!id.is_zero() && skip.merged.iter().any(|t| theirs(t) == Some(id))) {
            order.push(None);
            continue;
        }
        let is_new = matches!(delta.status(), Delta::Added | Delta::Untracked) && skip.merged.iter().all(|t| theirs(t).is_none());
        let zip = is_new && path.to_ascii_lowercase().ends_with(".key") && starts_like_zip(repo, &path, id);
        match index.get(&path) {
            Some(&i) => {
                // Quiet by name only when every add in the range was a zip:
                // a real key added, deleted, then a Keynote at its path asks.
                if is_new {
                    files[i].zip = zip && (!files[i].is_new || files[i].zip);
                }
                files[i].is_new |= is_new;
            }
            None => {
                index.insert(path.clone(), files.len());
                files.push(AddedFile { path: path.clone(), is_new, zip, ..Default::default() });
            }
        }
        order.push(Some(Changed { path, id, is_new, conflicted }));
    }
    // Where this diff's lines start in each file (`range_files` appends).
    let starts: Vec<usize> = files.iter().map(|f| f.lines.len()).collect();
    // The bytes this diff's added lines of each file took off the budget.
    let mut charged = vec![0usize; files.len()];
    let mut stopped = None;
    for (n, file) in order.iter().enumerate() {
        let Some(file) = file else { continue };
        let Some(&i) = index.get(&file.path) else { continue };
        let miss = |budget: &mut Budget| budget.miss(unscanned_entry(repo, &file.path, file.id));
        // The worktree file, when no blob holds what is compared.
        let worktree = if file.conflicted || (file.id.is_zero() && !skip.merged.is_empty()) {
            match new_side(repo, &file.path, Oid::ZERO_SHA1, MAX_SCAN_BYTES) {
                NewSide::Read(bytes) => Some(bytes),
                NewSide::TooLarge => {
                    miss(budget);
                    continue;
                }
                NewSide::Missing => None,
            }
        } else {
            None
        };
        let ours;
        let patch = if file.conflicted {
            let Some(bytes) = worktree.as_deref() else {
                // Taken out by the resolution, or not a file to read.
                if repo.workdir().is_some_and(|w| std::fs::symlink_metadata(w.join(&file.path)).is_ok()) {
                    miss(budget);
                }
                continue;
            };
            let head = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
            ours = head.and_then(|t| repo.find_blob(t.get_path(Path::new(&file.path)).ok()?.id()).ok());
            match &ours {
                Some(ours) => git2::Patch::from_blob_and_buffer(ours, None, bytes, None, Some(&mut opts())),
                None => git2::Patch::from_buffers(&[], None, bytes, None, Some(&mut opts())),
            }
            .map(Some)
        } else {
            git2::Patch::from_diff(diff, n)
        };
        let Ok(patch) = patch else {
            miss(budget);
            continue;
        };
        let Some(patch) = patch.filter(|p| p.num_hunks() > 0) else {
            // Binary, unchanged, or too large to read as text, which the scan
            // didn't see.
            let size = match file.id.is_zero() {
                true => diff.get_delta(n).map(|d| d.new_file().size()),
                false => repo.odb().and_then(|o| o.read_header(file.id)).ok().map(|(len, _)| len as u64),
            };
            if size.is_none_or(|s| s > MAX_SCAN_BYTES as u64) {
                miss(budget);
            }
            continue;
        };
        let past: Vec<HashSet<u32>> =
            skip.merged.iter().filter_map(|t| lines_past(repo, t, file, worktree.as_deref())).collect();
        let read = each_added(&patch, |at, content| {
            if budget.left == 0 {
                stopped = Some(n);
                return false;
            }
            budget.left = budget.left.saturating_sub(content.len());
            charged[i] += content.len();
            if past.iter().all(|new| new.contains(&at)) {
                files[i].lines.push((at, String::from_utf8_lossy(content).trim_end_matches(['\n', '\r']).to_string()));
            }
            true
        });
        if read.is_err() {
            miss(budget);
        }
        if stopped.is_some() {
            break;
        }
    }
    for (i, f) in files.iter_mut().enumerate() {
        let from = starts.get(i).copied().unwrap_or(0);
        if from > 0 && f.lines.len() > from {
            f.segments.push(from);
        }
    }
    // An unchanged line inside a PEM block (or the block's rest after its
    // last added line) is not in a diff without context: read it from the
    // file's new side, so the whole block is hashed. It is read only when a
    // block reaches such a line: a newly added file's new side holds nothing
    // beyond its added lines. The read counts against the budget, less the
    // added lines already counted; one past what is left marks the scan
    // partial.
    let mut read = HashSet::new();
    for file in order.iter().flatten() {
        let Some(&i) = index.get(&file.path) else { continue };
        if file.is_new || !read.insert(i) {
            continue;
        }
        let from = starts.get(i).copied().unwrap_or(0);
        let added = &files[i].lines[from..];
        if !pem_needs_new_side(added) {
            continue;
        }
        let counted = charged.get(i).copied().unwrap_or(0);
        let limit = budget.left.saturating_add(counted).min(MAX_SCAN_BYTES);
        let content = match new_side(repo, &file.path, file.id, limit) {
            NewSide::Read(bytes) => bytes,
            NewSide::TooLarge => {
                budget.miss(unscanned_entry(repo, &file.path, file.id));
                continue;
            }
            NewSide::Missing => continue,
        };
        budget.left = budget.left.saturating_sub(content.len().saturating_sub(counted));
        let fills = pem_unchanged(added, &String::from_utf8_lossy(&content));
        files[i].unchanged.extend(fills.into_iter().map(|(j, v)| (j + from, v)));
    }
    if let Some(n) = stopped {
        // The file being read when the budget ran out, and every one after it.
        for file in order.iter().skip(n).flatten() {
            budget.miss(unscanned_entry(repo, &file.path, file.id));
        }
    }
    Ok(())
}

/// Whether one of `names` (paths given to `git commit`) names `path` or a
/// folder it is in. The names are read from wherever the shell stands, so the
/// end of `path` counts as well as the whole, and case doesn't (a Mac's disk
/// ignores it). True without any name.
fn names_file(names: &[String], path: &str) -> bool {
    let path = format!("/{}/", path.to_lowercase());
    names.is_empty()
        || names.iter().any(|name| {
            let name = name.trim_start_matches("./").trim_end_matches('/').to_lowercase();
            // The folder itself, or what only the shell and git follow.
            let any = matches!(name.as_str(), "" | ".")
                || name.starts_with(['/', '~', ':'])
                || name.contains(['*', '?', '[', '$', '`', '{'])
                || Path::new(&name).components().any(|c| c == std::path::Component::ParentDir);
            any || path.contains(&format!("/{name}/"))
        })
}

/// The commits a merge in progress brings in, none when there isn't one.
fn merge_heads(repo: &Repository) -> AppResult<Vec<Oid>> {
    let mut heads = Vec::new();
    let mut own = Repository::open(repo.path()).map_err(failed)?;
    match own.mergehead_foreach(|oid| {
        heads.push(*oid);
        true
    }) {
        Err(e) if e.code() != git2::ErrorCode::NotFound => Err(failed(e)),
        _ => Ok(heads),
    }
}

/// [`Skip`] for what a commit records: the lines a merge in progress brings
/// in are its branch's own commits', scanned when they are pushed.
fn skip_merged<'a>(repo: &'a Repository, only: &'a [String]) -> AppResult<Skip<'a>> {
    let merged = merge_heads(repo)?.into_iter().map(|oid| tree_of(repo, oid)).collect::<AppResult<_>>()?;
    Ok(Skip { merged, only })
}

fn tree_of(repo: &Repository, oid: Oid) -> AppResult<git2::Tree<'_>> {
    repo.find_commit(oid)
        .and_then(|c| c.tree())
        .map_err(|e| AppError::Other(format!("secret scan: {e}")))
}

/// The staged change a commit would record (HEAD → index), less what a merge
/// in progress brings in ([`skip_merged`]).
pub fn staged_files(path: &Path) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let head = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    let index = repo.index().map_err(|e| AppError::Other(format!("secret scan: index: {e}")))?;
    let diff = repo
        .diff_tree_to_index(head.as_ref(), Some(&index), Some(&mut opts()))
        .map_err(|e| AppError::Other(format!("secret scan: staged diff: {e}")))?;
    let mut files = Vec::new();
    let mut budget = Budget::new();
    collect_added(&repo, &diff, &skip_merged(&repo, &[])?, &mut files, &mut budget)?;
    Ok(budget.into_collected(files, "commit"))
}

/// Where a range starts: after commits already on the remote, or — when
/// nothing marks the remote's side — after every remote-tracking ref the
/// glob matches: `refs/remotes/*` (`git log HEAD --not --remotes`). `Root`
/// when the destination is known to hold nothing (a URL, a path, a remote
/// never fetched): every commit is new to it.
#[derive(Clone)]
enum RangeBase {
    After(Vec<Oid>),
    NotOn(String),
    Root,
}

/// Commits to scan: what `tips` reach and `base` doesn't.
struct Range {
    base: RangeBase,
    tips: Vec<Oid>,
}

/// Every remote's remote-tracking refs.
const ALL_REMOTES: &str = "refs/remotes/*";

fn failed(e: git2::Error) -> AppError {
    AppError::Other(format!("secret scan: {e}"))
}

/// The repository to walk history on: `repo`, or the main one behind a
/// linked worktree. A shallow clone records where its history stops in the
/// main repository's folder, and libgit2 doesn't look there from a worktree,
/// so a walk on the worktree would fail at the first commit cut off.
fn history(repo: &Repository) -> AppResult<Repository> {
    Repository::open(repo.commondir()).map_err(failed)
}

/// The merge base of `a` and `b`, read where the whole history is.
fn merge_base(repo: &Repository, a: Oid, b: Oid) -> Option<Oid> {
    history(repo).ok()?.merge_base(a, b).ok()
}

/// HEAD's commit, `None` only while its branch has no commit yet. A HEAD that
/// can't be read is an error, never "nothing to send".
fn head_commit(repo: &Repository) -> AppResult<Option<Oid>> {
    match repo.head() {
        Ok(h) => h.peel_to_commit().map(|c| Some(c.id())).map_err(failed),
        Err(e) if e.code() == git2::ErrorCode::UnbornBranch => Ok(None),
        Err(e) => Err(failed(e)),
    }
}

/// The added lines of every commit in the ranges (each commit against its
/// first parent), so a secret added in one commit and removed in the next is
/// still caught, however long the range. Each range is walked on its own, so
/// what one remote holds never hides a commit from another range; a commit
/// in more than one is read once. Past `max_commits` (`Some` for a push, a PR
/// or a crew's worktree) or the byte budget the rest is left unscanned and
/// the scan is partial. A walk that fails (a commit is missing) is an error:
/// its commits would read as nothing to scan. A merge commit adds only the
/// lines none of its parents has: what it merges in is in the range as its
/// own commits, or on the remote already.
fn range_files(
    repo: &Repository,
    ranges: &[Range],
    max_commits: Option<usize>,
    budget: &mut Budget,
) -> AppResult<Vec<AddedFile>> {
    let hist = history(repo)?;
    let mut commits: Vec<Oid> = Vec::new();
    let mut seen = HashSet::new();
    for range in ranges.iter().filter(|r| !r.tips.is_empty()) {
        let mut walk = hist.revwalk().map_err(failed)?;
        for tip in &range.tips {
            walk.push(*tip).map_err(failed)?;
        }
        match &range.base {
            RangeBase::After(held) => held.iter().try_for_each(|h| walk.hide(*h)).map_err(failed)?,
            RangeBase::NotOn(glob) => hide_refs(&hist, &mut walk, glob),
            RangeBase::Root => {}
        }
        for oid in walk {
            let oid = oid.map_err(failed)?;
            if seen.insert(oid) {
                commits.push(oid);
            }
        }
    }
    let mut files = Vec::new();
    for (i, &oid) in commits.iter().enumerate() {
        if budget.left == 0 || max_commits.is_some_and(|cap| i >= cap) {
            budget.exhausted = true;
            budget.unscanned.extend(commits[i..].iter().map(|c| format!("commit {c}")));
            break;
        }
        // A commit or a tree that isn't here (a partial clone) is left out on
        // its own, like a file's blob.
        if add_commit(repo, &hist, oid, &mut files, budget).is_err() {
            budget.miss(format!("commit {oid}"));
        }
    }
    Ok(files)
}

/// The lines commit `oid` adds to its first parent that no other parent has.
/// `hist` is [`history`]'s repository.
fn add_commit(repo: &Repository, hist: &Repository, oid: Oid, files: &mut Vec<AddedFile>, budget: &mut Budget) -> AppResult<()> {
    let commit = hist.find_commit(oid).map_err(failed)?;
    let to = repo.find_tree(commit.tree_id()).map_err(failed)?;
    let from = commit.parent_id(0).ok().and_then(|p| tree_of(repo, p).ok());
    // One that can't be read leaves nothing out.
    let merged = commit.parent_ids().skip(1).filter_map(|p| tree_of(repo, p).ok()).collect();
    let diff = repo.diff_tree_to_tree(from.as_ref(), Some(&to), Some(&mut opts())).map_err(failed)?;
    collect_added(repo, &diff, &Skip { merged, only: &[] }, files, budget)
}

/// The remote `push_branch` pushes to (`git push --set-upstream origin
/// <branch>`), whatever upstream the branch tracks.
pub const PUSH_REMOTE: &str = "origin";

fn has_refs(repo: &Repository, glob: &str) -> bool {
    repo.references_glob(glob).map(|mut r| r.next().is_some()).unwrap_or(false)
}

/// Hide from `walk` every commit a ref `glob` matches holds. `hide_glob`
/// fails on the first ref it can't read (one pointing at a missing object),
/// which would fail the whole scan; then each ref that peels to a commit is
/// hidden on its own and the rest are skipped, which only widens the range
/// (#1887).
fn hide_refs(repo: &Repository, walk: &mut git2::Revwalk<'_>, glob: &str) {
    if !has_refs(repo, glob) || walk.hide_glob(glob).is_ok() {
        return;
    }
    let tips: Vec<Oid> = repo
        .references_glob(glob)
        .into_iter()
        .flatten()
        .filter_map(|r| r.ok()?.peel_to_commit().ok().map(|c| c.id()))
        .collect();
    for tip in tips {
        let _ = walk.hide(tip);
    }
}

/// The branch HEAD is on (`feat/x` for `refs/heads/feat/x`), `None` when
/// detached.
fn head_branch(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    if !head.is_branch() {
        return None;
    }
    head.shorthand().ok().map(str::to_string)
}

/// Every `remote.<name>.<key>` of the config, with its remote's name. `None`
/// when the config can't be read.
pub(crate) fn remote_settings(repo: &Repository, key: &str) -> Option<Vec<(String, String)>> {
    let config = repo.config().ok()?;
    let mut entries = config.entries(Some(&format!(r"^remote\..*\.{key}$"))).ok()?;
    let mut found = Vec::new();
    while let Some(entry) = entries.next() {
        let entry = entry.ok()?;
        let name = String::from_utf8_lossy(entry.name_bytes()).into_owned();
        let remote = name.strip_prefix("remote.").and_then(|n| n.strip_suffix(key)?.strip_suffix('.'));
        if let (Some(remote), true) = (remote, entry.has_value()) {
            found.push((remote.to_string(), String::from_utf8_lossy(entry.value_bytes()).into_owned()));
        }
    }
    Some(found)
}

/// One fetch refspec of `remote`: what it takes `from` there, and the refs
/// it writes that `to` here.
pub(crate) struct Fetch {
    pub remote: String,
    from: String,
    to: String,
}

impl Fetch {
    /// Whether it writes the ref `name`.
    pub fn writes(&self, name: &str) -> bool {
        globbed(&self.to, name).is_some()
    }

    /// Where it writes the remote's ref `theirs`.
    pub fn writes_to(&self, theirs: &str) -> Option<String> {
        // `main` is short for `refs/heads/main`, or for a tag's.
        if theirs.ends_with(&format!("/{}", self.from)) {
            return Some(self.to.clone());
        }
        globbed(&self.from, theirs).map(|rest| self.to.replacen('*', rest, 1))
    }
}

/// What the `*` of `pattern` stands for in `name`, nothing when it has none.
/// `None` when `name` doesn't fit it.
fn globbed<'a>(pattern: &str, name: &'a str) -> Option<&'a str> {
    match pattern.split_once('*') {
        Some((before, after)) => name.strip_prefix(before)?.strip_suffix(after),
        None => (pattern == name).then_some(""),
    }
}

/// Every remote's fetch refspecs, `None` when the config can't be read.
pub(crate) fn fetches(repo: &Repository) -> Option<Vec<Fetch>> {
    let written = |(remote, spec): (String, String)| {
        let (from, to) = spec.trim_start_matches('+').split_once(':')?;
        let to = if to.starts_with("remotes/") { format!("refs/{to}") } else { to.to_string() };
        Some(Fetch { remote, from: from.to_string(), to })
    };
    Some(remote_settings(repo, "fetch")?.into_iter().filter_map(written).collect())
}

/// Whether a remote other than `remote` writes the ref `name` when it is
/// fetched (`team/alice` next to `team`, or two remotes fetched into one
/// place): `name` may then say what that one holds. Taken to when the config
/// can't be read.
fn another_writes(fetches: &Option<Vec<Fetch>>, remote: &str, name: &str) -> bool {
    fetches.as_ref().is_none_or(|all| all.iter().any(|f| f.remote != remote && f.writes(name)))
}

/// One remote-tracking ref, as it is here.
pub(crate) struct HeldRef {
    pub name: String,
    /// The ref it names, for one like `origin/HEAD`.
    pub symbolic: Option<String>,
    /// What it points at, a tag too.
    pub id: Option<Oid>,
    pub commit: Oid,
}

/// The refs that match all of `remote`'s, when it has any. `None` when
/// `remote` isn't a remote's name (a URL, a path), or was never fetched.
fn fetched(repo: &Repository, remote: &str) -> Option<String> {
    // Control bytes first: `is_valid_name` panics on an interior NUL.
    if remote.is_empty()
        || remote.bytes().any(|b| b < 0x20 || b == 0x7f)
        || !git2::Reference::is_valid_name(&format!("refs/remotes/{remote}/HEAD"))
    {
        return None;
    }
    let glob = format!("refs/remotes/{remote}/*");
    has_refs(repo, &glob).then_some(glob)
}

/// The refs that say what `remote` holds, for every push the guard reads:
/// its own remote-tracking refs, less the ones [`another_writes`]. One that
/// can't be read is skipped, which only widens the range (#1887). `None` when
/// [`fetched`] is.
pub(crate) fn held_refs(repo: &Repository, remote: &str) -> Option<Vec<HeldRef>> {
    let glob = fetched(repo, remote)?;
    let fetches = fetches(repo);
    let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
    let refs = repo.references_glob(&glob).into_iter().flatten().flatten();
    let refs = refs.filter_map(|r| {
        let commit = r.peel_to_commit().ok()?.id();
        Some(HeldRef { name: text(r.name_bytes()), symbolic: r.symbolic_target_bytes().map(text), id: r.target(), commit })
    });
    Some(refs.filter(|r| ![Some(&r.name), r.symbolic.as_ref()].into_iter().flatten().any(|name| another_writes(&fetches, remote, name))).collect())
}

/// Everything `remote` is known to hold: every commit one of its own refs
/// has (#1033, [`held_refs`]).
fn held_by(repo: &Repository, remote: &str) -> Option<RangeBase> {
    Some(RangeBase::After(held_refs(repo, remote)?.into_iter().map(|r| r.commit).collect()))
}

/// Where a push of `head` to `<remote>/<branch>` starts, read from that
/// remote's own refs only (#1033): after the merge base with
/// `<remote>/<branch>` and the remote's default branch, else — the branch isn't on the remote yet, HEAD is
/// detached, or the two share no history — after everything any ref of that
/// remote holds ([`held_by`]). An upstream on another remote never bounds it:
/// what that remote has can still be new to this one. `None` when `held_by`
/// is; the Push button then falls back to [`push_base`], and a push typed in
/// Talk scans from the root ([`shell_push_files`]).
///
/// The local refs are trusted as they are, with no fetch first: the guard
/// works offline. A ref that is behind the remote only widens the range. One
/// that is ahead of it (the remote branch was rewritten since the last
/// fetch) can hide a commit that was pushed once and later removed there;
/// counting a commit as pushed only when the upstream holds it too would not
/// catch that (in the default setup the upstream is this same ref), so it
/// isn't done.
fn remote_base(repo: &Repository, remote: &str, branch: Option<&str>, head: Oid) -> Option<RangeBase> {
    let held = held_refs(repo, remote)?;
    let tracked = branch
        .and_then(|b| held.iter().find(|r| r.name == format!("refs/remotes/{remote}/{b}")))
        .and_then(|tip| merge_base(repo, tip.commit, head));
    Some(RangeBase::After(match tracked {
        Some(mb) => with_default_branch(remote, &held, mb),
        None => held.into_iter().map(|r| r.commit).collect(),
    }))
}

/// `base` and the default branch of `remote` (`HEAD`, `main`, `master`) among
/// the refs it holds: what a branch rebased onto it, or merged with it, has
/// from there is on the remote as well.
fn with_default_branch(remote: &str, held: &[HeldRef], base: Oid) -> Vec<Oid> {
    let defaults = ["HEAD", "main", "master"].map(|b| format!("refs/remotes/{remote}/{b}"));
    [base].into_iter().chain(held.iter().filter(|r| defaults.contains(&r.name)).map(|r| r.commit)).collect()
}

/// The fallback base when the pushed-to ref doesn't exist yet (and the
/// base of a PR or crew scan whose own base can't be resolved): the
/// branch's upstream, else the remote's default branch. `None` when neither
/// exists (the range then is every commit not on any remote ref). One that
/// [`another_writes`] marks nothing: then it is what else the remote holds.
fn push_base(repo: &Repository, head: Oid) -> Option<Vec<Oid>> {
    let branch = head_branch(repo);
    // The name of the ref it is in the end: `origin/HEAD` stands for another.
    let read = |r: git2::Reference| Some((String::from_utf8_lossy(r.name_bytes()).into_owned(), r.peel_to_commit().ok()?.id()));
    let upstream = branch
        .as_deref()
        .and_then(|b| repo.find_branch(b, git2::BranchType::Local).ok())
        .and_then(|b| read(b.upstream().ok()?.into_reference()));
    let theirs = branch.and_then(|b| Some(repo.branch_upstream_remote(&format!("refs/heads/{b}")).ok()?.as_str().ok()?.to_string()));
    let theirs = theirs.as_deref().unwrap_or(PUSH_REMOTE);
    let remote = if upstream.is_some() && fetched(repo, theirs).is_some() { theirs } else { PUSH_REMOTE };
    let defaults = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"];
    let defaults = defaults.iter().filter_map(|r| read(repo.find_reference(r).ok()?.resolve().ok()?));
    let mut candidates = upstream.into_iter().map(|u| (theirs, u)).chain(defaults.map(|d| (PUSH_REMOTE, d)));
    let (whose, name, base) = candidates.find_map(|(whose, (name, c))| Some((whose, name, merge_base(repo, c, head)?)))?;
    let held = held_refs(repo, remote).unwrap_or_default();
    if name.starts_with("refs/remotes/") && another_writes(&fetches(repo), whose, &name) {
        return Some(held.into_iter().map(|r| r.commit).collect());
    }
    Some(with_default_branch(remote, &held, base))
}

fn base_or_unpushed(base: Option<Vec<Oid>>) -> RangeBase {
    base.map(RangeBase::After).unwrap_or_else(|| RangeBase::NotOn(ALL_REMOTES.into()))
}

/// The commits a push of the current branch would send: what `origin`
/// lacks, since that is where `push_branch` pushes. The range is read from
/// `origin`'s refs ([`remote_base`]) when it has any, else from
/// [`push_base`].
pub fn push_files(path: &Path) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let mut budget = Budget::new();
    let Some(head) = head_commit(&repo)? else {
        return Ok(budget.into_collected(Vec::new(), "push"));
    };
    let base = remote_base(&repo, PUSH_REMOTE, head_branch(&repo).as_deref(), head)
        .unwrap_or_else(|| base_or_unpushed(push_base(&repo, head)));
    let files = range_files(&repo, &[Range { base, tips: vec![head] }], Some(MAX_RANGE_COMMITS), &mut budget)?;
    Ok(budget.into_collected(files, "push"))
}

/// What a push sends, from the lines git gives its `pre-push` hook (#1914,
/// [`crate::push_check::given`]): the commits the pushed refs reach that
/// nothing the destination is known to hold reaches, each read as
/// [`add_commit`] reads it, and a tag on a folder or a file read whole. Past a
/// limit, or with something that can't be read, the scan is partial ("Not
/// fully checked"), never clean; a walk that fails is too. The repository is
/// read with `git2` only. One that `git2` can't open (its ids are SHA-256) is
/// an `Err`, which the caller must take as "Not fully checked".
pub fn given_files(path: &Path, given: &crate::push_check::given::Given) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let plan = crate::push_check::given::plan(&repo, given);
    let mut budget = Budget::new();
    for what in plan.unread {
        budget.miss(what);
    }
    let range = Range { base: RangeBase::After(plan.held), tips: plan.tips.clone() };
    let mut files = range_files(&repo, &[range], Some(MAX_RANGE_COMMITS), &mut budget).unwrap_or_else(|_| {
        plan.tips.iter().for_each(|tip| budget.miss(format!("commit {tip}")));
        Vec::new()
    });
    for (_, id) in &plan.trees {
        let read = repo.find_tree(*id).map_err(failed).and_then(|tree| {
            let diff = repo.diff_tree_to_tree(None, Some(&tree), Some(&mut opts())).map_err(failed)?;
            collect_added(&repo, &diff, &Skip { merged: Vec::new(), only: &[] }, &mut files, &mut budget)
        });
        if read.is_err() {
            budget.miss(format!("tree {id}"));
        }
    }
    for (name, id) in &plan.blobs {
        add_blob(&repo, name, *id, &mut files, &mut budget);
    }
    Ok(budget.into_collected(files, "push"))
}

/// A tag on a file: the blob read whole, as a new file named after its ref.
fn add_blob(repo: &Repository, name: &str, id: Oid, files: &mut Vec<AddedFile>, budget: &mut Budget) {
    let blob = repo.find_blob(id).ok().filter(|b| b.size() <= budget.left);
    let patch = blob.as_ref().and_then(|b| git2::Patch::from_buffers(&[], None, b.content(), Some(Path::new(name)), Some(&mut opts())).ok());
    let (Some(blob), Some(patch)) = (blob.as_ref(), patch) else {
        budget.miss(format!("{name}@{id}"));
        return;
    };
    let mut lines = Vec::new();
    let read = each_added(&patch, |at, content| {
        lines.push((at, String::from_utf8_lossy(content).trim_end_matches(['\n', '\r']).to_string()));
        true
    });
    if read.is_err() {
        budget.miss(format!("{name}@{id}"));
    }
    budget.left = budget.left.saturating_sub(blob.size());
    files.push(AddedFile { path: name.to_string(), is_new: true, is_ref: true, lines, ..Default::default() });
}

/// The commits the refs `glob` matches point at. A ref that can't be read,
/// or that points at something else than a commit, makes the scan partial.
fn ref_tips(repo: &Repository, glob: &str, budget: &mut Budget) -> Vec<Oid> {
    let refs = match repo.references_glob(glob) {
        Ok(refs) => refs,
        Err(_) => {
            budget.miss(glob);
            return Vec::new();
        }
    };
    let mut tips = Vec::new();
    for r in refs {
        let name = r.as_ref().ok().and_then(|r| r.name().ok()).unwrap_or(glob).to_string();
        match r.and_then(|r| r.peel_to_commit()) {
            Ok(c) => tips.push(c.id()),
            Err(_) => budget.miss(name),
        }
    }
    tips
}

/// The commits `word`, a word of a git command, may stand for: a revision,
/// both sides of a range, or the branch `git checkout topic` starts from a
/// remote's `topic`. Empty when it doesn't resolve.
fn named_commits(repo: &Repository, word: &str) -> Vec<Oid> {
    if let Ok(spec) = repo.revparse(word) {
        return [spec.from(), spec.to()].into_iter().flatten().filter_map(|o| Some(o.peel_to_commit().ok()?.id())).collect();
    }
    let Ok(remotes) = repo.remotes() else { return Vec::new() };
    let there = remotes.iter().filter_map(|r| r.ok().flatten()).filter_map(|r| repo.find_reference(&format!("refs/remotes/{r}/{word}")).ok());
    there.filter_map(|r| Some(r.peel_to_commit().ok()?.id())).collect()
}

/// Whether what `name` stands for is here before the command runs, or on
/// `remote` already: HEAD, a commit id, a local branch or tag, one the command
/// makes, or a ref of `remote` no other fetch writes. After a fetch from
/// another remote in the same command, any other name may bring commits the
/// scan can't read yet.
fn known_here(repo: &Repository, name: &str, remote: &str, made: &[String]) -> bool {
    // A range is, when both its sides are.
    if let Some(dots) = name.as_bytes().windows(2).position(|w| w == [b'.'; 2]) {
        let sides = [&name[..dots], name[dots..].trim_start_matches('.')];
        return sides.iter().all(|side| side.is_empty() || known_here(repo, side, remote, made));
    }
    let name = &name[..name.find(['~', '^']).unwrap_or(name.len())];
    let name = name.strip_prefix("refs/heads/").unwrap_or(name);
    let holds = |prefix: &str| repo.find_reference(&format!("{prefix}{name}")).is_ok();
    let head = name == "@" || (name.ends_with("HEAD") && name != "FETCH_HEAD" && !name.contains('/'));
    let id = name.len() >= 7 && name.bytes().all(|b| b.is_ascii_hexdigit()) && repo.revparse_single(name).is_ok();
    let fetches = fetches(repo);
    let own = |name: &str| !another_writes(&fetches, remote, name);
    let theirs = name.strip_prefix("refs/remotes/").unwrap_or(name);
    let theirs = theirs.starts_with(&format!("{remote}/")) && own(&format!("refs/remotes/{theirs}"));
    head || id
        || theirs
        || made.iter().any(|m| m == name)
        || ["refs/heads/", "refs/tags/"].iter().any(|p| holds(p))
        || (holds(&format!("refs/remotes/{remote}/")) && own(&format!("refs/remotes/{remote}/{name}")))
        || (name.starts_with("refs/tags/") && holds(""))
}

/// How many words of one command are looked up among the files git tracks.
const MAX_FILES: usize = 64;

/// Whether `name` is a file git tracks, read from wherever the shell stands:
/// `git checkout notes.md` puts the file back.
fn is_tracked(repo: &Repository, name: &str) -> bool {
    let name = format!("/{}/", name.trim_start_matches("./").trim_end_matches('/'));
    repo.index().is_ok_and(|i| i.iter().any(|e| format!("/{}/", String::from_utf8_lossy(&e.path)).contains(&name)))
}

/// The remote `branch`'s upstream is on, when that remote was ever fetched.
fn upstream_remote(repo: &Repository, branch: &str) -> Option<String> {
    let name = repo.branch_upstream_remote(&format!("refs/heads/{branch}")).ok()?;
    let name = name.as_str().ok()?.to_string();
    fetched(repo, &name).is_some().then_some(name)
}

/// What a push's source stands for, read before the command runs.
enum Source {
    /// HEAD, or a branch or tag an earlier part of the command makes there.
    Head,
    Commits(Vec<Oid>),
    /// It deletes a branch (`:old`): no commit is sent.
    Nothing,
    /// It can't be told: a variable, a name that doesn't resolve.
    Unknown,
}

/// Whether the shell fills in part of `word` when the command runs.
fn filled_in(word: &str) -> bool {
    word.contains(['$', '`'])
}

fn push_source(repo: &Repository, t: &PushTarget, before: &Before, budget: &mut Budget) -> Source {
    let Some(src) = t.src.as_deref() else { return Source::Head };
    // What the shell fills in may be more words, so more refspecs.
    if [Some(src), t.dst.as_deref()].into_iter().flatten().any(filled_in) {
        return Source::Unknown;
    }
    if src.is_empty() {
        return match t.dst {
            Some(_) => Source::Nothing,
            // `:` sends every branch the remote has one of the same name for.
            None => Source::Commits(ref_tips(repo, "refs/heads/*", budget)),
        };
    }
    let name = src.strip_prefix("refs/heads/").unwrap_or(src);
    if matches!(name, "HEAD" | "@") {
        return Source::Head;
    }
    if src.starts_with("refs/") && src.contains('*') {
        return Source::Commits(ref_tips(repo, src, budget));
    }
    // `:/text` is a search, which may not settle on the commit git picks.
    if src.starts_with(":/") || src.contains("^{/") {
        return Source::Unknown;
    }
    if let Some(c) = repo.revparse_single(src).ok().and_then(|o| o.peel_to_commit().ok()) {
        return Source::Commits(vec![c.id()]);
    }
    let name = name.strip_prefix("refs/tags/").unwrap_or(name);
    // Made by the command, or switched to (`git checkout topic` starts one from
    // a remote's): where it starts, when that isn't HEAD, is in `before.names`.
    if before.made.iter().chain(&before.names).any(|n| n == name) { Source::Head } else { Source::Unknown }
}

/// The commits a `git push` typed in Talk's shell would send (#819), to the
/// remotes and branches the command names (#1033), or for a bare `git push`
/// to the branch's upstream.
///
/// The command is read before it runs, so a named source may not yet be what
/// is pushed (#1887). Each push scans its source, against the destination's
/// own ref, and with a named source HEAD too, against everything that remote
/// is known to hold. A part before the push that merges, switches to or
/// resets to something can only add the commits it names, so those are
/// scanned against the same; every local branch is when they can't be told,
/// or when the shell may be in another checkout (`left`). A source that can't
/// be told, or doesn't resolve, stands for every local branch and tag. A remote
/// with no remote-tracking ref (a URL, a path, a remote never fetched) is
/// taken to hold nothing: every commit is new to it. Commits a part before
/// the push fetches from another remote can't be read yet, so a name that may
/// stand for them ([`known_here`]) makes the scan partial.
fn shell_push_files(path: &Path, plan: &ShellPlan, left: bool) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let before = &plan.before;
    let mut budget = Budget::new();
    // A merge in progress: the commit that ends it brings these in.
    let mut others = match plan.commit.is_some() || *before != Before::default() {
        true => merge_heads(&repo)?,
        false => Vec::new(),
    };
    let head = head_commit(&repo)?;
    let upstream = head_branch(&repo).and_then(|b| upstream_remote(&repo, &b));
    // `@{u}` and `-` depend on the branch the command is on by then, and a
    // bare pull without a remote upstream may merge a local branch.
    let mut moves = left || before.moves || (upstream.is_none() && before.pulls.iter().any(String::is_empty));
    let own = upstream.unwrap_or_else(|| PUSH_REMOTE.into());
    let owns: Vec<String> = before.names.iter().filter_map(|n| upstream_remote(&repo, n)).chain([own.clone()]).collect();
    for name in &before.names {
        // It is what the fetch brings, read with its remote below.
        if name == "FETCH_HEAD" && !before.fetches.is_empty() {
            continue;
        }
        let named = named_commits(&repo, name);
        // After a fetch a name that isn't here is a remote's: on the one
        // pushed to already, or one that makes the scan partial below.
        let told = !named.is_empty() || (!filled_in(name) && name != REBASED && (!before.fetches.is_empty() || (before.names.len() <= MAX_FILES && is_tracked(&repo, name))));
        moves |= !told || name.contains("@{");
        others.extend(named);
    }
    if moves {
        others.extend(ref_tips(&repo, "refs/heads/*", &mut budget));
    }
    if left {
        others.extend(worktree_heads(&repo));
    }

    let mut ranges = Vec::new();
    let mut remotes = HashSet::new();
    let bare = PushTarget::default();
    // `gh pr create` pushes to the branch's own remote; [`pr_files`] reads
    // HEAD's commits for it, and this what the parts before it can add.
    let targets = plan.push.then_some((&bare, false)).into_iter().chain(plan.push_to.iter().map(|t| (t, false)));
    for (t, pr) in targets.chain(plan.pr.is_some().then_some((&bare, true))) {
        let source = push_source(&repo, t, before, &mut budget);
        if matches!(source, Source::Nothing) {
            continue;
        }
        let bare = t.remote.is_empty();
        let remote = if bare { own.as_str() } else { t.remote.as_str() };
        let held = held_by(&repo, remote).unwrap_or(if bare { RangeBase::NotOn(ALL_REMOTES.into()) } else { RangeBase::Root });
        // A bare pull or fetch reads the remote of the branch it runs on, which
        // may be one the command switched to.
        let elsewhere = |from: &&String| match from.as_str() {
            "." => false,
            "" => owns.iter().any(|own| own != remote),
            from => from != remote,
        };
        if before.fetches.iter().any(|from| elsewhere(&from)) {
            let src = t.src.as_ref().filter(|s| !s.starts_with("refs/heads/"));
            for name in before.names.iter().chain(src).filter(|n| !known_here(&repo, n, remote, &before.made)) {
                budget.miss(format!("commits from {name}"));
            }
        }
        // Where a push of `tip` alone starts: the ref it updates.
        let dst = t.dst.as_deref().or(t.src.as_deref()).map(|d| d.strip_prefix("refs/heads/").unwrap_or(d));
        let dst = dst.filter(|d| !matches!(*d, "HEAD" | "@")).map(str::to_string).or_else(|| head_branch(&repo));
        let base = |tip: Oid| match bare {
            true => base_or_unpushed(push_base(&repo, tip)),
            false => remote_base(&repo, remote, dst.as_deref(), tip).unwrap_or(RangeBase::Root),
        };
        match source {
            Source::Commits(tips) if tips.len() != 1 || tips.first() != head.as_ref() => {
                match tips[..] {
                    [tip] if !bare => ranges.push(Range { base: base(tip), tips }),
                    _ => ranges.push(Range { base: held.clone(), tips }),
                }
                ranges.push(Range { base: held.clone(), tips: head.into_iter().collect() });
            }
            Source::Unknown => {
                let mut tips = ref_tips(&repo, "refs/heads/*", &mut budget);
                tips.extend(ref_tips(&repo, "refs/tags/*", &mut budget));
                tips.extend(t.src.iter().flat_map(|s| named_commits(&repo, s)));
                tips.extend(head);
                ranges.push(Range { base: held.clone(), tips });
            }
            _ if pr => {}
            _ => ranges.extend(head.map(|h| Range { base: base(h), tips: vec![h] })),
        }
        if bare && !others.is_empty() {
            // The branch switched to may push to a remote of its own.
            for (branch, _) in repo.branches(Some(git2::BranchType::Local)).into_iter().flatten().flatten() {
                let Some(tip) = branch.get().peel_to_commit().ok().map(|c| c.id()).filter(|t| others.contains(t)) else { continue };
                let theirs = branch.name().ok().flatten().and_then(|b| upstream_remote(&repo, b)).filter(|r| r != remote);
                ranges.extend(theirs.and_then(|r| held_by(&repo, &r)).map(|base| Range { base, tips: vec![tip] }));
            }
        }
        if !remotes.insert(remote.to_string()) {
            continue;
        }
        ranges.push(Range { base: held, tips: others.clone() });
        for from in before.pulls.iter().filter(elsewhere) {
            budget.miss(format!("commits from {}", if from.is_empty() { "the upstream" } else { from }));
        }
    }
    let files = range_files(&repo, &ranges, Some(MAX_RANGE_COMMITS), &mut budget)?;
    Ok(budget.into_collected(files, "push"))
}

/// The commit each checkout of the repository is on: a detached one is on no
/// branch. A linked worktree whose folder is gone has nothing to push from.
fn worktree_heads(repo: &Repository) -> Vec<Oid> {
    let Ok(main) = history(repo) else { return Vec::new() };
    let names: Vec<String> = main
        .worktrees()
        .map(|w| w.iter().filter_map(|n| n.ok().flatten()).map(String::from).collect())
        .unwrap_or_default();
    let linked = names.iter().filter_map(|n| Repository::open_from_worktree(&main.find_worktree(n).ok()?).ok());
    let mut heads: Vec<Oid> = linked.filter_map(|r| head_commit(&r).ok().flatten()).collect();
    heads.extend(head_commit(&main).ok().flatten());
    heads
}

/// The merge base of HEAD with `base` (resolved like the PR it opens:
/// `pr_target`'s remote ref first, then the local name). `None` when
/// [`another_writes`] that ref, which may not be the PR's base.
fn pr_merge_base(repo: &Repository, base: &str, head: Oid) -> Option<Oid> {
    let branch = crate::git_ops::current_branch(repo).unwrap_or_default();
    let target = crate::git_ops::pr_target(repo, base, &branch);
    if target.base_remote.as_ref().is_some_and(|r| another_writes(&fetches(repo), r, &format!("refs/remotes/{r}/{}", target.base_branch))) {
        return None;
    }
    let mut refs: Vec<String> =
        target.base_remote.iter().map(|r| format!("refs/remotes/{r}/{}", target.base_branch)).collect();
    refs.extend([format!("refs/heads/{}", target.base_branch), format!("refs/heads/{base}"), format!("refs/remotes/{base}")]);
    crate::git_ops::commit_at(repo, &refs)
        .and_then(|c| merge_base(repo, c.id(), head))
}

/// Where the commits `tip` adds to `base` start (a pull request's, a crew's),
/// else where a push of it does.
fn since(repo: &Repository, base: Option<&str>, tip: Oid) -> RangeBase {
    let mb = base.and_then(|b| pr_merge_base(repo, b, tip)).map(|mb| vec![mb]);
    base_or_unpushed(mb.or_else(|| push_base(repo, tip)))
}

/// The commits a pull request from HEAD onto `base` contains.
pub fn pr_files(path: &Path, base: &str) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let Some(head) = head_commit(&repo)? else {
        return Ok(Budget::new().into_collected(Vec::new(), "pr"));
    };
    let mb = since(&repo, Some(base), head);
    let mut budget = Budget::new();
    let files = range_files(&repo, &[Range { base: mb, tips: vec![head] }], Some(MAX_RANGE_COMMITS), &mut budget)?;
    Ok(budget.into_collected(files, "pr"))
}

/// Every commit on HEAD since its merge base with `base`, resolved like
/// Review's "Since base" view: what "Scan this branch's commits" reads
/// (#820). Each commit is scanned against its first parent, so a key added
/// and removed again is still found. An error when no merge base resolves.
pub fn branch_files(path: &Path, base: &str) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let Some(head) = head_commit(&repo)? else {
        return Ok(Budget::new().into_collected(Vec::new(), "history"));
    };
    let Some(mb) = crate::collisions::resolve_merge_base(&history(&repo)?, head, base) else {
        return Err(AppError::Other(format!("secret scan: this branch shares no history with {base}")));
    };
    let mut budget = Budget::new();
    let files = range_files(&repo, &[Range { base: RangeBase::After(vec![mb]), tips: vec![head] }], None, &mut budget)?;
    Ok(budget.into_collected(files, "history"))
}

/// Everything a crew's Action stage could commit and push: the branch's
/// commits since `base` (or the remote's default branch), those of a merge in
/// progress, and the worktree's uncommitted changes, staged or not, files left
/// in conflict and untracked ones included (ignored files excluded, as `git
/// add -A` would).
pub fn worktree_files(path: &Path, base: Option<&str>) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let mut budget = Budget::new();
    let head = head_commit(&repo)?;
    let tips = head.into_iter().chain(merge_heads(&repo)?);
    let ranges: Vec<Range> = tips.map(|t| Range { base: since(&repo, base, t), tips: vec![t] }).collect();
    let mut files = range_files(&repo, &ranges, Some(MAX_RANGE_COMMITS), &mut budget)?;
    let head_tree = head.map(|h| tree_of(&repo, h)).transpose()?;
    let mut o = opts();
    o.include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(true);
    let diff = repo
        .diff_tree_to_workdir_with_index(head_tree.as_ref(), Some(&mut o))
        .map_err(|e| AppError::Other(format!("secret scan: worktree diff: {e}")))?;
    collect_added(&repo, &diff, &skip_merged(&repo, &[])?, &mut files, &mut budget)?;
    Ok(budget.into_collected(files, "worktree"))
}

/// Every uncommitted change, staged or not, files left in conflict and
/// untracked ones included (ignored files excluded): what a command that
/// stages and then commits (`git add -A && git commit`, `git commit -a`)
/// could record (#819). With `only`, the files those paths name (`git commit
/// <path>`).
pub fn uncommitted_files(path: &Path, only: &[String]) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let head_tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    let mut o = opts();
    o.include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(true);
    let diff = repo
        .diff_tree_to_workdir_with_index(head_tree.as_ref(), Some(&mut o))
        .map_err(|e| AppError::Other(format!("secret scan: worktree diff: {e}")))?;
    let mut files = Vec::new();
    let mut budget = Budget::new();
    collect_added(&repo, &diff, &skip_merged(&repo, only)?, &mut files, &mut budget)?;
    Ok(budget.into_collected(files, "uncommitted"))
}

// ─── Talk's shell (#819) ───────────────────────────────────────────────

/// What a shell command would commit, push or open as a pull request, read
/// from its text: Talk's `run_command` and `$`-direct commands are checked
/// against it before they run.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ShellPlan {
    /// A `git commit`: `Some(true)` when the same command also stages
    /// (`git add`, `git stage`, `commit -a`/`--all`), so the scan covers every
    /// uncommitted change; `Some(false)` scans the staged diff only. Going on
    /// after a conflict (`git merge --continue`) records one too.
    pub commit: Option<bool>,
    /// The paths given to it: their unstaged changes are recorded as well.
    pub commit_paths: Vec<String>,
    /// A `git push` that names no remote: it goes to the branch's upstream.
    pub push: bool,
    /// A `git push` naming its remote (#1033), one entry per refspec (one
    /// with no refspec for `git push origin`).
    pub push_to: Vec<PushTarget>,
    /// A `gh pr create`, with its `--base`/`-B` when given.
    pub pr: Option<Option<String>>,
    /// What the parts before the last of these can change about them.
    pub before: Before,
}

/// What the parts of a command before its push can change about what the
/// push sends: the scan reads the repository before any of them runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Before {
    /// The words that name what one merges, switches to, resets to or starts
    /// a branch at (`merge topic`): those commits may be sent too. When one
    /// doesn't resolve, any local branch may be.
    pub names: Vec<String>,
    /// One moves a branch or switches to another without naming it in a way
    /// the scan follows (`rebase --continue`, an alias): what is sent may be
    /// any local branch's.
    pub moves: bool,
    /// Branches and tags it makes, at HEAD or at one of `names`:
    /// `checkout -b topic`, `tag v1 a1b2c3`.
    pub made: Vec<String>,
    /// Folders gone into (`cd`, `git -C`), from the workspace.
    pub dirs: Vec<PathBuf>,
    /// Remotes commits are brought in from (`pull fork main`), `""` for the
    /// branch's own.
    pub pulls: Vec<String>,
    /// Remotes fetched from (`""` for the branch's own, `*` for all), so a
    /// name may stand for commits that aren't here yet.
    pub fetches: Vec<String>,
    /// One can't be followed: a folder in a variable, a patch applied with
    /// `git am`. The scan is partial.
    pub unread: bool,
}

impl ShellPlan {
    /// The scan reads changes that aren't staged yet (the card says so).
    pub fn covers_uncommitted(&self) -> bool {
        self.commit == Some(true)
    }

    /// The command brings in commits before it sends any: fetched in a
    /// command of their own first, the scan can read them.
    pub fn fetches_first(&self) -> bool {
        !self.before.fetches.is_empty() || !self.before.pulls.is_empty()
    }
}

/// Where a `git push` naming its remote sends: `git push origin
/// HEAD:release` is `{ remote: "origin", src: "HEAD", dst: "release" }`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushTarget {
    /// `""` for the branch's own remote (`git push --tags`).
    pub remote: String,
    /// The refspec's source, `None` with no refspec (the current branch),
    /// `""` for a deletion (`:old`, `--delete old`), a glob for `--all`,
    /// `--tags` and `--mirror`.
    pub src: Option<String>,
    /// The refspec's destination when it has one (`src:dst`); otherwise the
    /// source's name.
    pub dst: Option<String>,
}

/// `git push`'s long options that take a value, given as `--opt=value` or as
/// the next argument.
const PUSH_VALUE_OPTIONS: [&str; 5] = ["repo", "receive-pack", "exec", "push-option", "recurse-submodules"];

/// Its other long options: an abbreviation git accepts (`--rep`) names one
/// option only, and `--re` is refused as ambiguous.
const PUSH_FLAG_OPTIONS: [&str; 23] = [
    "verbose", "quiet", "all", "branches", "mirror", "delete", "tags", "dry-run", "porcelain", "force",
    "force-with-lease", "force-if-includes", "thin", "set-upstream", "progress", "prune", "no-verify",
    "verify", "follow-tags", "signed", "atomic", "ipv4", "ipv6",
];

/// The option a long option's name (`rep` in `--rep=fork`) stands for,
/// abbreviations included as git reads them; `None` for an unknown name or an
/// ambiguous abbreviation.
fn push_option(name: &str) -> Option<&'static str> {
    let all = || PUSH_VALUE_OPTIONS.into_iter().chain(PUSH_FLAG_OPTIONS);
    if let Some(o) = all().find(|o| *o == name) {
        return Some(o);
    }
    let mut named = all().filter(|o| !name.is_empty() && o.starts_with(name));
    match (named.next(), named.next()) {
        (Some(o), None) => Some(o),
        _ => None,
    }
}

/// A source no ref can have, for a push whose refspecs can't be told.
const UNTOLD: &str = "{}";

/// How a command spells the branch it is on, for the shell to fill in.
static CURRENT_BRANCH: LazyLock<Regex> = LazyLock::new(|| {
    let git = r"\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+(?:-q\s+)?--short\s+HEAD)\s*";
    Regex::new(&format!(r"\$\({git}\)|`{git}`")).unwrap()
});

/// The targets of `git push`'s arguments (after `push`), or none when it
/// names neither a remote nor what to send. Options are skipped, those that
/// take a value with it. As in git, a positional repository is the remote and
/// `--repo` only counts without one (#1883, #1887): `git push --repo=fork
/// origin feat` goes to origin. `fed` when `xargs` adds arguments of its own.
fn push_targets(args: &[&str], fed: bool) -> Vec<PushTarget> {
    let mut positional: Vec<&str> = Vec::new();
    let mut repo_opt = None;
    let mut deletes = false;
    let mut globs = Vec::new();
    let mut i = 0;
    while let Some(&t) = args.get(i) {
        i += 1;
        if t == "--" {
            positional.extend(&args[i..]);
            break;
        }
        if let Some(long) = t.strip_prefix("--") {
            let (name, attached) = match long.split_once('=') {
                Some((n, v)) => (n, Some(v)),
                None => (long, None),
            };
            match push_option(name) {
                Some("delete") => deletes = true,
                Some("all" | "branches") => globs.push("refs/heads/*"),
                Some("mirror") => globs.push("refs/*"),
                Some("tags") => globs.push("refs/tags/*"),
                Some(opt) if PUSH_VALUE_OPTIONS.contains(&opt) => {
                    let value = attached.or_else(|| {
                        i += 1;
                        args.get(i - 1).copied()
                    });
                    if opt == "repo" {
                        repo_opt = value;
                    }
                }
                _ => {}
            }
        } else if let Some(short) = t.strip_prefix('-') {
            // A cluster of short flags (`-fu`); `-o` takes the rest of it as
            // its value, or the next argument when it ends the cluster.
            let flags = short.split('o').next().unwrap_or(short);
            deletes |= flags.contains('d');
            i += usize::from(flags.len() + 1 == short.len());
        } else {
            positional.push(t);
        }
    }
    // `--no-delete` takes `--delete` back.
    deletes &= !args.iter().any(|a| a.starts_with("--no-d"));
    let (remote, refspecs) = match positional.split_first() {
        Some((r, rest)) => (Some(*r), rest),
        None => (repo_opt, &[][..]),
    };
    let remote = remote.filter(|r| !r.is_empty());
    let to = |src: Option<&str>, dst: Option<&str>| PushTarget {
        remote: remote.unwrap_or_default().to_string(),
        src: src.map(str::to_string),
        dst: dst.map(str::to_string),
    };
    let mut out: Vec<PushTarget> = globs.into_iter().map(|g| to(Some(g), None)).collect();
    // The shell fills it in: it may bring refspecs with it.
    if fed || remote.is_some_and(|r| r.contains(['$', '`', '{', '*'])) {
        let mut any = to(Some(UNTOLD), None);
        if remote.is_none() {
            any.remote = UNTOLD.into();
        }
        out.push(any);
    }
    if refspecs.is_empty() {
        out.extend(remote.map(|_| to(None, None)));
    }
    let mut specs = refspecs.iter();
    while let Some(spec) = specs.next() {
        let spec = CURRENT_BRANCH.replace_all(spec.strip_prefix('+').unwrap_or(spec), "HEAD");
        // `tag v1` is `refs/tags/v1`.
        if let Some(name) = (spec == "tag").then(|| specs.next()).flatten() {
            out.push(to(Some(&format!("refs/tags/{name}")), None));
            continue;
        }
        // git splits on the last colon.
        out.push(match spec.rsplit_once(':') {
            // Whatever the shell fills in, it is deleted.
            _ if deletes => to(Some(""), Some(if filled_in(&spec) { UNTOLD } else { &spec })),
            Some((src, dst)) => to(Some(src), Some(dst).filter(|d| !d.is_empty())),
            None => to(Some(&spec), None),
        });
    }
    out
}

/// `git` or a path to it (`/usr/bin/git`).
fn is_bin(tok: &str, name: &str) -> bool {
    tok == name || tok.strip_suffix(name).is_some_and(|p| p.ends_with('/'))
}

/// The subcommand after `git`'s global options (`git -C dir commit`).
fn git_subcommand<'a>(rest: &[&'a str]) -> Option<(&'a str, usize)> {
    let mut i = 0;
    while i < rest.len() {
        let t = rest[i];
        if matches!(t, "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace") {
            i += 2;
        } else if t.starts_with('-') {
            i += 1;
        } else {
            return Some((t, i));
        }
    }
    None
}

/// Git subcommands that leave every branch, and the one HEAD is on, where
/// they were. `commit` adds to HEAD only what the commit scan reads, and
/// what a merge in progress brings ([`shell_push_files`]).
const KEEPS_BRANCHES: [&str; 40] = [
    "add", "archive", "blame", "cat-file", "check-ignore", "clean", "commit", "config", "count-objects", "describe",
    "diff", "for-each-ref", "fsck", "gc", "grep", "help", "init", "lfs", "log", "ls-files", "ls-remote", "ls-tree",
    "maintenance", "merge-base", "mv", "notes", "push", "reflog", "rev-list", "rev-parse", "rm", "shortlog",
    "show", "show-ref", "stage", "status", "submodule", "var", "version", "whatchanged",
];

/// Git subcommands that give a branch, or HEAD, only commits it had and those
/// of what they name.
const MOVES_TO_NAMED: [&str; 10] =
    ["branch", "checkout", "cherry-pick", "merge", "rebase", "reset", "revert", "switch", "symbolic-ref", "update-ref"];

/// Whether `git <sub> <args>` leaves every branch, and the one HEAD is on,
/// where they were. A name it doesn't know, such as an alias, may not.
fn keeps_branches(sub: &str, args: &[&str]) -> bool {
    let starts = |flags: &[&str]| args.iter().any(|a| flags.iter().any(|f| a.starts_with(f)));
    let short = |letters: &[char]| args.iter().any(|a| a.starts_with('-') && !a.starts_with("--") && a.contains(letters));
    let first = args.iter().find(|a| !a.starts_with('-') || **a == "--").copied();
    match sub {
        "remote" => !matches!(args.first(), Some(&("add" | "set-url" | "update"))),
        // Listing, deleting and setting an upstream.
        "branch" => {
            !short(&['f', 'm', 'M', 'c', 'C'])
                && !starts(&["--forc", "--mo", "--cop"])
                && (args.is_empty() || short(&['d', 'D', 'l', 'a', 'r', 'v', 'u']) || starts(&["--"]))
        }
        "tag" => first.is_none() || short(&['d', 'l', 'n', 'v']) || starts(&["--delete", "--list", "--verify"]),
        // Putting files back.
        "checkout" => matches!(first, Some("--" | ".")),
        "restore" => !starts(&["-s", "--so"]),
        "reset" => matches!(first, None | Some("HEAD" | "--")),
        "stash" => first != Some("branch"),
        "symbolic-ref" => args.iter().filter(|a| !a.starts_with('-')).count() < 2 && !starts(&["-d", "--d"]),
        "worktree" => first != Some("add"),
        _ => KEEPS_BRANCHES.contains(&sub),
    }
}

/// The branch or tag `git <sub> <args>` makes, and the revision it starts at
/// when it names one: `checkout -b topic`, `switch -c topic main`,
/// `branch topic`, `branch -m topic` (the current one under a new name),
/// `tag -m "…" v1`.
fn made_branch(sub: &str, args: &[&str]) -> Option<(String, Option<String>)> {
    let mut makes = matches!(sub, "branch" | "tag");
    let mut renames = false;
    let mut names = Vec::new();
    let mut it = args.iter().copied();
    while let Some(a) = it.next() {
        match (sub, a) {
            ("checkout", "-b" | "-B" | "--orphan") | ("switch", "-c" | "-C" | "--create" | "--force-create" | "--orphan") => makes = true,
            ("branch", "-m" | "-M" | "--move" | "-c" | "-C" | "--copy") => renames = true,
            ("tag", "-m" | "-am" | "-sm" | "-F" | "-u" | "--message" | "--file" | "--local-user") => {
                it.next();
            }
            ("tag", "-a" | "-s" | "-f" | "--annotate" | "--sign" | "--force") => {}
            ("tag", a) if a.starts_with("--message=") => {}
            (_, "-q" | "--quiet" | "--track" | "-t" | "--no-track") => {}
            (_, a) if a.starts_with('-') || filled_in(a) => return None,
            (_, a) => names.push(a.to_string()),
        }
    }
    let mut names = names.into_iter();
    match (makes, names.next(), names.next(), names.next()) {
        (true, Some(from), Some(name), None) if renames => Some((name, Some(from))),
        (true, Some(name), start, None) => Some((name, start)),
        _ => None,
    }
}

/// The words of `git <sub> <args>` that can name a commit: no option, and
/// nothing one of `valued` takes, abbreviated or not. Any other option's
/// `=value` may (`rebase --onto=topic`).
fn commit_words<'a>(sub: &str, args: &[&'a str]) -> Vec<&'a str> {
    let valued: &[&str] = match sub {
        "merge" => &["-m", "-F", "-X", "-s", "--message", "--file", "--strategy", "--strategy-option", "--cleanup", "--into-name"],
        "rebase" => &["-X", "-s", "-C", "-x", "--exec", "--strategy", "--strategy-option", "--whitespace", "--empty"],
        "cherry-pick" | "revert" => &["-m", "-X", "--mainline", "--strategy", "--strategy-option", "--cleanup", "--empty"],
        "checkout" | "switch" => &["--conflict"],
        _ => &[],
    };
    let mut out = Vec::new();
    let mut it = args.iter().copied().take_while(|a| *a != "--");
    while let Some(a) = it.next() {
        if valued.contains(&a) {
            it.next();
        } else if let Some((option, value)) = a.split_once('=').filter(|_| a.starts_with("--")) {
            if !valued.iter().any(|v| v.starts_with(option)) {
                out.push(value);
            }
        } else if !a.starts_with('-') {
            out.push(a);
        }
    }
    out
}

/// What `git commit <args>` records beside the index: every change to a
/// tracked file (`-a`, `-p`), or the files its paths name.
fn commit_records(args: &[&str]) -> (bool, Vec<String>) {
    const VALUED: [&str; 11] = [
        "message", "file", "reuse-message", "reedit-message", "fixup", "squash", "author", "date", "template", "cleanup", "trailer",
    ];
    let (mut all, mut paths) = (false, Vec::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if *a == "--" {
            paths.extend(it.by_ref().map(|p| p.to_string()));
        } else if let Some(long) = a.strip_prefix("--") {
            let name = long.split('=').next().unwrap_or(long);
            all |= ["all", "patch", "interactive", "pathspec-from-file"].iter().any(|o| o.starts_with(name));
            if !long.contains('=') && VALUED.iter().any(|o| o.starts_with(name)) {
                it.next();
            }
        } else if let Some(short) = a.strip_prefix('-') {
            // A cluster: `-am "…"`, `-mfix`. One that takes a value ends it.
            let end = short.find(['m', 'F', 'C', 'c', 't', 'S', 'u']).unwrap_or(short.len());
            all |= short[..end].contains(['a', 'p']);
            if end + 1 == short.len() && !short.ends_with(['S', 'u']) {
                it.next();
            }
        } else {
            paths.push(a.to_string());
        }
    }
    (all, paths)
}

/// Whether `git <sub> <args>` goes on after a conflict, which records what
/// was resolved as a commit.
fn goes_on(sub: &str, args: &[&str]) -> bool {
    matches!(sub, "merge" | "rebase" | "cherry-pick" | "revert" | "am") && args.iter().any(|a| a.starts_with("--cont") || *a == "--resolved")
}

/// Whether `git rebase <args>` runs a command after each commit (`-x`, `-ix`,
/// `--exec`).
fn runs_steps(args: &[&str]) -> bool {
    args.iter().any(|a| a.starts_with("--ex") || (a.starts_with('-') && !a.starts_with("--") && a.contains('x')))
}

/// `git pull`'s and `git fetch`'s options that take the next word.
const FETCH_VALUE_OPTIONS: [&str; 14] = [
    "-s", "-X", "-j", "-o", "--strategy", "--strategy-option", "--jobs", "--server-option", "--depth", "--deepen",
    "--shallow-since", "--shallow-exclude", "--refmap", "--upload-pack",
];

/// Words of the shell's own before the command it runs.
const SHELL_LEADS: [&str; 13] =
    ["{", "!", "if", "then", "elif", "else", "while", "until", "do", "time", "builtin", "command", "exec"];

/// Where the command `words` run is among them, past the shell's own words
/// and assignments.
fn program(words: &[&str]) -> Option<usize> {
    let assigns = |w: &str| w.split_once('=').is_some_and(|(n, _)| n.bytes().all(|b| b == b'_' || b.is_ascii_alphanumeric()));
    words.iter().position(|w| !SHELL_LEADS.contains(w) && !assigns(w))
}

/// How many folders one command can go into before the scan stops following.
const MAX_DIRS: usize = 32;

/// Reads the parts of a command for what each can change about a later push.
#[derive(Default)]
struct Moves {
    before: Before,
    /// Where the shell stands, from the workspace; `None` once that can't be
    /// told (`cd -`).
    cwd: Option<PathBuf>,
}

impl Moves {
    fn read(&mut self, words: &[&str]) {
        for dir in words.iter().filter_map(|w| w.strip_prefix("GIT_DIR=")) {
            self.go(self.cwd.clone(), dir);
        }
        let mut run = words[program(words).unwrap_or(words.len())..].iter().copied();
        match run.next() {
            Some("cd" | "chdir" | "pushd") => {
                self.cwd = match run.find(|w| !w.starts_with('-') || *w == "-") {
                    Some("-") => None,
                    dir => self.go(self.cwd.clone(), dir.unwrap_or("~")),
                };
            }
            Some("popd") => self.cwd = None,
            _ => {}
        }
        if let Some(at) = words.iter().position(|t| is_bin(t, "gh")) {
            self.before.moves |= matches!(words[at + 1..], ["pr", "checkout", ..] | ["repo", "sync", ..]);
        }
        if let Some(at) = words.iter().position(|t| is_bin(t, "git")) {
            self.git(&words[at + 1..], fed(&words[..at]));
        }
    }

    /// Goes into `dir` from `from`: where that is.
    fn go(&mut self, from: Option<PathBuf>, dir: &str) -> Option<PathBuf> {
        const HERE: [&str; 4] = ["$PWD", "${PWD}", "$(pwd)", "`pwd`"];
        const TOP: [&str; 2] = ["$(git rev-parse --show-toplevel)", "`git rev-parse --show-toplevel`"];
        let after = |spelled: &[&str]| {
            let rest = spelled.iter().find_map(|s| dir.strip_prefix(s))?;
            (rest.is_empty() || rest.starts_with('/')).then(|| rest.trim_start_matches('/'))
        };
        let (from, dir) = match (after(&HERE), after(&TOP)) {
            (Some(rest), _) => (from, rest),
            (_, Some(rest)) => (Some(PathBuf::new()), rest),
            _ => (from, dir),
        };
        if filled_in(dir) || self.before.dirs.len() == MAX_DIRS {
            self.before.unread = true;
            return None;
        }
        let dir = PathBuf::from(crate::commands::expand_tilde(dir));
        let at = if dir.is_absolute() { Some(dir) } else { from.map(|f| f.join(dir)) };
        match &at {
            Some(at) => self.before.dirs.push(at.clone()),
            None => self.before.moves = true,
        }
        at
    }

    fn git(&mut self, rest: &[&str], fed: bool) {
        let Some((sub, si)) = git_subcommand(rest) else { return };
        let mut at = self.cwd.clone();
        for (i, t) in rest[..si].iter().enumerate() {
            let next = rest.get(i + 1).copied().unwrap_or_default();
            match t.split_once('=') {
                _ if *t == "-C" => at = self.go(at, next),
                _ if *t == "--git-dir" => drop(self.go(at.clone(), next)),
                Some(("--git-dir", dir)) => drop(self.go(at.clone(), dir)),
                _ => {}
            }
        }
        let args = &rest[si + 1..];
        let before = &mut self.before;
        if matches!(sub, "pull" | "fetch") {
            let mut words = Vec::new();
            let mut it = args.iter();
            while let Some(a) = it.next() {
                if FETCH_VALUE_OPTIONS.contains(a) {
                    it.next();
                } else if !a.starts_with('-') {
                    words.push(a.to_string());
                }
            }
            let all = args.iter().any(|a| matches!(*a, "--all" | "--multiple"));
            let mut words = words.into_iter();
            let from = if all { "*".into() } else { words.next().unwrap_or_default() };
            let refs: Vec<String> = words.collect();
            if from == "." {
                // Local branches, by the source of each refspec.
                before.names.extend(refs.iter().map(|r| r.trim_start_matches('+').split(':').next().unwrap_or(r).to_string()));
            } else if sub == "pull" || refs.iter().any(|r| r.contains(':')) {
                // A plain fetch moves remote-tracking refs only.
                before.pulls.push(from.clone());
            }
            before.fetches.push(from);
            return;
        }
        if keeps_branches(sub, args) {
            return;
        }
        let words = commit_words(sub, args);
        if sub == "remote" {
            before.fetches.push(if words[0] == "update" { "*" } else { words.get(1).copied().unwrap_or("*") }.into());
            return;
        }
        // A patch, and another repository's commits.
        before.unread |= sub == "am" || (sub == "subtree" && !matches!(words.first(), Some(&("split" | "push")))) || fed;
        if let Some((name, start)) = made_branch(sub, args) {
            before.names.extend(start);
            before.made.push(name);
            return;
        }
        if words.is_empty() && matches!(sub, "merge" | "rebase") && args.iter().any(|a| matches!(*a, "--continue" | "--abort" | "--quit" | "--skip")) {
            // A merge's other side is read from the merge itself; a rebase
            // goes on with, or back to, the branch it started from.
            before.names.extend((sub == "rebase").then(|| REBASED.to_string()));
            return;
        }
        before.moves |= words.is_empty() || (sub == "rebase" && runs_steps(args)) || args.contains(&"-") || !MOVES_TO_NAMED.contains(&sub);
        before.names.extend(words.into_iter().map(str::to_string));
    }
}

/// The branch a rebase in progress started from, as a revision.
const REBASED: &str = "rebase-merge/orig-head";

/// Whether `xargs` or `parallel`, among the words before a command, gives it
/// arguments the text doesn't show.
fn fed(lead: &[&str]) -> bool {
    lead.iter().any(|t| is_bin(t, "xargs") || is_bin(t, "parallel"))
}

/// Where a shell line's text comes from.
#[derive(Clone, Copy)]
struct Said {
    /// `false` for the start of a quoted text, up to its first separator:
    /// it may only be text, so it counts for what it could move and never as
    /// a commit, a push or a pull request.
    sends: bool,
    /// A here-document's body: it counts when the command may run it.
    body: bool,
}

/// One simple command of a shell line, its words as the command gets them.
struct Part {
    words: Vec<String>,
    said: Said,
}

/// How many quoted texts inside one another are read.
const MAX_QUOTED: usize = 8;

/// Where the words of a git or gh command are only text to it (a message, a
/// title, a body): from its subcommand on. `None` for any other command,
/// which may run a text it is given.
fn text_from(words: &[&str]) -> Option<usize> {
    let at = program(words)?;
    let rest = &words[at + 1..];
    if is_bin(words[at], "gh") {
        return matches!(rest.first(), Some(&("pr" | "issue" | "release"))).then_some(at + 2);
    }
    let (sub, si) = git_subcommand(rest).filter(|_| is_bin(words[at], "git"))?;
    matches!(sub, "commit" | "tag" | "merge" | "notes" | "stash").then_some(at + si + 2)
}

/// Shells, which run a text they are given.
const SHELLS: [&str; 6] = ["sh", "bash", "zsh", "dash", "ksh", "fish"];

/// The simple commands of `text`, in order, read as bash words
/// (`chat_engine::command_words`): quotes keep a separator in its word, and a
/// redirection is no argument, however it is written. A `$(…)` runs commands
/// of its own, and so may a quoted text (`bash -c "npm test; git push"`), so
/// what each holds is read as parts before the one it is in. In a message
/// given to git or gh ([`text_from`]) only a `$(…)` can.
fn shell_parts(text: &str, said: Said, depth: usize, out: &mut Vec<Part>) {
    let deepest = depth == MAX_QUOTED;
    let (text, bodies) = if deepest { (unquoted(text), Vec::new()) } else { lift_heredocs(text) };
    // `<(…)` runs its commands as `$(…)` does; the word reader skips it.
    let words = crate::chat_engine::command_words(&text.replace("<(", "$(").replace(">(", "$("));
    for seg in words.chunk_by(|a, b| a.segment == b.segment) {
        let argument = |w: &crate::chat_engine::CommandWord| !w.redirect && w.role != crate::chat_engine::WordRole::Data;
        let own: Vec<&str> = seg.iter().filter(|w| argument(w)).map(|w| w.word.as_str()).collect();
        let text_from = text_from(&own).unwrap_or(usize::MAX);
        // `eval` and `echo` put their words back together.
        let says = program(&own).filter(|&i| matches!(own[i], "eval" | "echo" | "printf"));
        let runs = says.map_or_else(|| own.iter().any(|w| SHELLS.iter().any(|s| is_bin(w, s))), |i| own[i] == "eval");
        let read = |text: &str, out: &mut Vec<Part>| {
            if deepest || !text.contains(char::is_whitespace) {
                return;
            }
            if runs {
                return shell_parts(text, said, depth + 1, out);
            }
            let (head, rest) = text.split_at(text.find([';', '|', '&', '\n']).unwrap_or(text.len()));
            shell_parts(&head.replace("$(", " ").replace('`', " "), Said { sends: false, ..said }, depth + 1, out);
            shell_parts(rest, said, depth + 1, out);
        };
        // The arguments, but for what the shell runs in them.
        let mut texts = Vec::new();
        for w in seg {
            let message = argument(w) && texts.len() >= text_from;
            let marks = w.word.split(MARK).skip(1).step_by(2).filter_map(|n| n.parse::<usize>().ok());
            for body in marks.filter_map(|n| bodies.get(n)) {
                // Neither what the command gets on its input nor inside a
                // `$(…)`, it opened in a comment or in quotes and is no
                // here-document: its lines are the shell's.
                let before = w.word.split(MARK).next().unwrap_or_default();
                let count = |c: char| before.matches(c).count();
                let inside = w.unmodeled && (count('(') > count(')') || count('`') % 2 == 1);
                let real = w.role == crate::chat_engine::WordRole::Data || inside;
                shell_parts(&body.text, Said { body: said.body || (body.ends && real), ..said }, depth + 1, out);
                for run in &body.runs {
                    shell_parts(run, said, depth + 1, out);
                }
            }
            let (rest, spans) = if w.unmodeled && !deepest { split_spans(&w.pattern, false) } else { Default::default() };
            for span in &spans {
                shell_parts(span, said, depth + 1, out);
            }
            let text = if spans.is_empty() { w.word.clone() } else { crate::talk_guard::unescape(&rest) };
            if !(argument(w) && (says.is_some() || message)) {
                read(&text, out);
            }
            texts.extend(argument(w).then_some(text));
        }
        if let Some(i) = says {
            read(&texts[i + 1..].join(" "), out);
        }
        out.push(Part { words: own.into_iter().map(str::to_string).collect(), said });
    }
}

/// `text` with every mark that can hide a separator (a quote, an expansion,
/// a comment, a here-document) blanked out, so each one in it counts. What a
/// `$(…)` or a backtick span fills in is [`FILLED`].
fn unquoted(text: &str) -> String {
    let text = text.replace("$(", "\u{2}(").replace('`', "\u{2};");
    text.replace(['\'', '"', '$', '\\', '#'], " ").replace("<<", " ").replace('\u{2}', FILLED)
}

/// What stands for a `$(…)` or a backtick span taken out of a text: a word
/// the shell fills in ([`filled_in`]).
const FILLED: &str = "${_}";

/// What stands for a lifted here-document in its command: its number between
/// two of these.
const MARK: char = '\u{1}';

/// A here-document's body, lifted out of a command.
struct HereDoc {
    text: String,
    /// The commands bash runs to fill it in (`$(…)`), when its delimiter isn't
    /// quoted.
    runs: Vec<String>,
    /// Its closing line is there, and it doesn't open in quotes. Otherwise it
    /// may be no here-document at all, so its text counts as commands.
    ends: bool,
}

/// Where the quoted text, `$(…)`, `${…}` or backtick span at the start of
/// `text` ends, with those inside it. `None` when it is left open, or when its
/// end can't be told: a `)` in a `case` closes nothing, and a `'` in a quoted
/// `${…}` may or may not open anything.
fn closes(text: &[u8]) -> Option<usize> {
    // What is open, by the byte that opened it; a `${` in double quotes is `}`.
    let mut open: Vec<u8> = Vec::new();
    // The byte before, unless a backslash hides it.
    let mut last = None;
    let mut i = 0;
    while let Some(&c) = text.get(i) {
        let top = open.last().copied();
        let before = last.replace(c);
        let quoted = matches!(top, Some(b'"' | b'}'));
        // A word of a command starts here, so a comment or a `case` can.
        let starts = matches!(top, Some(b'(' | b'`')) && before.is_none_or(|b| b.is_ascii_whitespace() || b";&|(`".contains(&b));
        i += 1;
        match c {
            b'$' if open.is_empty() => continue,
            b'\\' => {
                last = None;
                i += 1;
            }
            b'\'' if top == Some(b'}') => return None,
            b'\'' if !quoted => {
                while *text.get(i)? != b'\'' {
                    i += if before == Some(b'$') && text[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'"' | b'`' if top == Some(c) => drop(open.pop()),
            b'"' | b'`' => open.push(c),
            b'(' if top == Some(b'(') || before == Some(b'$') => open.push(c),
            b')' if top == Some(b'(') => drop(open.pop()),
            b'{' if before == Some(b'$') => open.push(if quoted { b'}' } else { b'{' }),
            b'}' if matches!(top, Some(b'{' | b'}')) => drop(open.pop()),
            // A comment: up to its newline, or to the backtick that closes.
            b'#' if starts => {
                let ticked = open.contains(&b'`');
                i += text[i..].iter().position(|&b| b == b'\n' || (ticked && b == b'`'))?;
            }
            b'c' if starts && text[i..].starts_with(b"ase") && text.get(i + 3).is_some_and(u8::is_ascii_whitespace) => return None,
            _ => {}
        }
        if open.is_empty() {
            return Some(i);
        }
    }
    None
}

/// `text` with its quoted texts and its `$(…)`, `${…}` and backtick spans blanked
/// out, byte for byte: what is left is the shell's own, separators included.
/// `None` when that can't be told.
fn outside(text: &str) -> Option<String> {
    let mut out = text.as_bytes().to_vec();
    let mut i = 0;
    while i < out.len() {
        let len = match &text.as_bytes()[i..] {
            [b'\\', ..] => 2,
            span @ ([b'\'' | b'"' | b'`', ..] | [b'$', b'(' | b'{' | b'\'', ..]) => closes(span)?,
            _ => {
                i += 1;
                continue;
            }
        };
        let end = (i + len).min(out.len());
        out[i..end].fill(BLANK);
        i = end;
    }
    String::from_utf8(out).ok()
}

/// What [`outside`] blanks a byte out with: no space, separator or letter.
const BLANK: u8 = 2;

/// `text` with [`FILLED`] for its `$(…)` and backtick spans, and the commands
/// in each. One that is only the current branch's name stays as it is; one
/// whose end can't be told is read to the end of `text`, every separator in it
/// counting. `escapes`: `text` is as written, where a backslash hides the
/// next character.
fn split_spans(text: &str, escapes: bool) -> (String, Vec<String>) {
    let (mut rest, mut spans) = (String::new(), Vec::new());
    let (mut at, mut kept) = (0, 0);
    while let Some(from) = text[at..].find(|c| matches!(c, '`' | '$') || (escapes && c == '\\')).map(|i| at + i) {
        let span = &text[from..];
        if let Some(hidden) = span.strip_prefix('\\') {
            at = from + 1 + hidden.chars().next().map_or(0, char::len_utf8);
            continue;
        }
        if span.starts_with('$') && !span.starts_with("$(") {
            at = from + 1;
            continue;
        }
        rest.push_str(&text[kept..from]);
        match closes(span.as_bytes()) {
            Some(end) => {
                let branch = CURRENT_BRANCH.find(&span[..end]).is_some_and(|m| m.len() == end);
                rest.push_str(if branch { &span[..end] } else { FILLED });
                let run = &span[..end - 1];
                spans.push(run.strip_prefix("$(").map_or_else(|| unticked(&run[1..]), str::to_string));
                at = from + end;
            }
            None => {
                spans.push(unquoted(span));
                rest.push_str(&spans[spans.len() - 1]);
                at = text.len();
            }
        }
        kept = at;
    }
    rest.push_str(&text[kept..]);
    (rest, spans)
}

/// What bash runs for the text between two backticks: there a backslash
/// hides a `$`, a backtick or another backslash once more.
fn unticked(text: &str) -> String {
    static HIDDEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\([$`\\])").unwrap());
    HIDDEN.replace_all(text, "$1").into_owned()
}

/// `text` with the body of each here-document replaced by a mark, and the
/// bodies: a quote or a paren in one, such as an apostrophe in a commit
/// message, would otherwise be read as the shell's.
fn lift_heredocs(text: &str) -> (String, Vec<HereDoc>) {
    static OPENS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?:^|[^<])<<-?[ \t]*(?:'([^']+)'|"([^"]+)"|\\([\w.+-]+)|([\w.+-]+))"#).unwrap());
    if !text.contains("<<") {
        return (text.to_string(), Vec::new());
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let mut at: std::collections::HashMap<&str, Vec<usize>> = std::collections::HashMap::new();
    for (i, l) in lines.iter().enumerate() {
        at.entry(l.trim_start_matches('\t')).or_default().push(i);
    }
    let (mut out, mut bodies) = (Vec::new(), Vec::new());
    // Whether the next here-document may be in a backtick span, or in a quoted
    // text a shell reads later: a mark of one stands before it, or a line that
    // leaves a quote open.
    let mut nested = false;
    let marks = |text: &str| ["`", "\\\"", "\\$("].iter().any(|mark| text.contains(mark));
    let odd = |text: &str| text.matches('"').count() % 2 == 1;
    let mut i = 0;
    while let Some(line) = lines.get(i) {
        out.push(line.to_string());
        i += 1;
        for c in OPENS.captures_iter(line) {
            let Some(delimiter) = (1..5).find_map(|n| c.get(n)) else { continue };
            // `"… <<EOF"`: in quotes, it opens nothing.
            if c.get(4).is_some() && line[delimiter.end()..].starts_with(['"', '\'']) {
                continue;
            }
            // Nor does it further on in a quoted text, but for a `$(…)` in it.
            let before = c.get(0).map_or("", |m| &line[..m.start() + m.as_str().find('<').unwrap_or(0)]);
            let in_quotes = ['"', '\''].iter().any(|q| {
                before.matches(*q).count() % 2 == 1 && before.rsplit(*q).next().is_some_and(|text| !text.contains(['$', '`']))
            });
            let ends = at.get(delimiter.as_str()).map(Vec::as_slice).unwrap_or_default();
            let end = ends.get(ends.partition_point(|&e| e < i)).copied();
            let body = lines[i..end.unwrap_or(lines.len())].join("\n");
            out.push(format!("{MARK}{}{MARK}", bodies.len()));
            let mut runs = if c.get(4).is_some() { split_spans(&body, true).1 } else { Vec::new() };
            // In a quoted text, but not in a `$(…)` of it.
            let quoted = || {
                let last = before.rsplit('"').next().unwrap_or_default();
                odd(before) && last.matches("$(").count() <= last.matches(')').count()
            };
            if c.get(4).is_some() && body.contains('\\') && (nested || in_quotes || marks(before) || quoted()) {
                // There bash takes a level of escapes out of the body first.
                let mut read = Cow::Borrowed(&body);
                for _ in 0..MAX_QUOTED {
                    let next = unticked(&read.replace("\\\"", "\""));
                    if next == *read {
                        break;
                    }
                    runs.extend(split_spans(&next, true).1);
                    read = Cow::Owned(next);
                }
            }
            bodies.push(HereDoc {
                runs,
                // Without an end every separator counts.
                text: match end {
                    Some(_) if c.get(4).is_some() => unticked(&body),
                    Some(_) => body,
                    None => unquoted(&body),
                },
                ends: end.is_some() && !in_quotes,
            });
            out.extend(end.map(|e| lines[e].to_string()));
            i = end.map_or(lines.len(), |e| e + 1);
        }
        nested |= marks(line) || odd(line);
    }
    (out.join("\n"), bodies)
}

/// Programs that write, move or show text and never run it.
const NEVER_RUNS_TEXT: [&str; 38] = [
    ":", "[", "basename", "cat", "cd", "chmod", "cp", "cut", "date", "diff", "dirname", "echo", "false", "fi", "gh", "git",
    "grep", "head", "ln", "ls", "mkdir", "mv", "popd", "printf", "pushd", "pwd", "realpath", "rm", "sed", "set", "sleep",
    "tail", "tee", "test", "touch", "true", "wc", "}",
];

/// Whether the command `text` may run a text it holds: true unless every
/// program in it, those inside `$(…)`, backticks and process substitutions
/// too, is one of [`NEVER_RUNS_TEXT`]. A program it doesn't know, or one only
/// the shell can name, may.
fn runs_text(text: &str, depth: usize) -> bool {
    if depth == MAX_QUOTED {
        return true;
    }
    let (text, bodies) = lift_heredocs(text);
    let words = crate::chat_engine::command_words(&text.replace("<(", "$(").replace(">(", "$("));
    // `pattern` keeps each `$(…)` as written, backslashes too.
    let within = |w: &crate::chat_engine::CommandWord| w.unmodeled && split_spans(&w.pattern, false).1.iter().any(|run| runs_text(run, depth + 1));
    bodies.iter().any(|b| !b.ends || b.runs.iter().any(|run| runs_text(run, depth + 1)))
        || words.iter().any(within)
        || words.chunk_by(|a, b| a.segment == b.segment).any(|seg| {
            let own = seg.iter().filter(|w| !w.redirect && w.role != crate::chat_engine::WordRole::Data);
            // What git runs by itself: a hook, or what its settings name.
            let git_runs = |w: &str| [".git/", ".gitconfig", "hooks", ".husky"].iter().any(|place| w.contains(place));
            seg.iter().any(|w| git_runs(&w.word) && !w.word.contains(char::is_whitespace))
                || part_runs_text(&own.map(|w| w.word.as_str()).collect::<Vec<_>>())
        })
}

/// [`runs_text`] for the words of one simple command.
fn part_runs_text(words: &[&str]) -> bool {
    /// `sed`'s `e` command and flag, which run a line.
    static SED_RUNS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|[^A-Za-z\\])[gIimpMw0-9]*e[gIimpMw0-9]*(?:[\s;}]|$)").unwrap());
    let at = program(words);
    // `PATH=…`, `GIT_EDITOR=…` and the like name what a later program runs.
    let names = |w: &&str| w.starts_with("GIT_") || ["PATH=", "ENV=", "EDITOR=", "VISUAL=", "PAGER="].iter().any(|v| w.contains(v));
    if words[..at.unwrap_or(words.len())].iter().any(|w| names(w) || *w == "exec") {
        return true;
    }
    let Some(at) = at else { return false };
    let (folder, name) = words[at].rsplit_once('/').unwrap_or(("", words[at]));
    let args = &words[at + 1..];
    let starts = |options: &[&str]| args.iter().any(|a| options.iter().any(|o| a.starts_with(o)));
    if !matches!(folder, "" | "/bin" | "/usr/bin") || !NEVER_RUNS_TEXT.contains(&name) {
        return true;
    }
    match name {
        "sed" => {
            // `s` with a letter between its parts: `sxaxaxe`.
            let lettered = |s: &str| {
                let parts = s.trim().strip_prefix('s').and_then(|s| Some(s.split(s.chars().next()?).collect::<Vec<_>>()));
                parts.is_some_and(|p| p.len() == 4 && p[3].contains('e'))
            };
            let runs = |script: &str| SED_RUNS.is_match(script) || lettered(script);
            args.iter().any(|a| match a.strip_prefix('-') {
                Some(option) => option.contains(['f', '=']) || option.split_once('e').is_some_and(|(_, script)| runs(script)),
                None => runs(a),
            })
        }
        "gh" => !matches!(args.first(), None | Some(&("pr" | "issue" | "release"))),
        "git" => match git_subcommand(args) {
            Some((sub, si)) => {
                let known = KEEPS_BRANCHES.contains(&sub) || MOVES_TO_NAMED.contains(&sub);
                let known = known || matches!(sub, "fetch" | "pull" | "remote" | "restore" | "stash" | "tag" | "worktree");
                !known
                    || matches!(sub, "config" | "grep" | "submodule")
                    || args[..si].iter().any(|a| *a == "-c" || a.starts_with("--e") || a.starts_with("--config"))
                    || starts(&["--ex", "--rec", "--upl", "--up=", "--u="])
                    || args.iter().any(|a| matches!(*a, "--up" | "--u"))
                    || (sub == "rebase" && runs_steps(args))
            }
            None => false,
        },
        _ => false,
    }
}

/// Commands that can set a variable the text doesn't show being set.
const SETTERS: [&str; 17] = [
    ".", "alias", "declare", "eval", "export", "getopts", "let", "local", "mapfile", "printf", "read", "readarray", "readonly",
    "source", "trap", "typeset", "unset",
];

/// How many variables of one command are followed.
const MAX_VARIABLES: usize = 16;

/// `command` with each variable it sets once, to a plain word or to the
/// branch it is on, written out where it is used: `B=topic; git push origin
/// "$B"`. Left as it is when a use can run without the set: one that comes
/// first, or a set after `||`, in a command with an `if`, a `case`, a loop, a
/// group or a function, or in a text. A set after `&&` counts while only `&&`
/// leads from it to every use: what skips it skips them too. Left as it is
/// too with anything that could set it out of sight.
fn written_out(command: &str) -> Cow<'_, str> {
    static SETS: LazyLock<Regex> = LazyLock::new(|| {
        let word = r#"(?:"([\w./@-]+)"|'([\w./@-]+)'|([\w./@-]+))"#;
        let branch = CURRENT_BRANCH.as_str();
        Regex::new(&format!(r#"(?:^|;|&&|\n)[ \t]*([A-Za-z_]\w*)=(?:{word}|"?({branch})"?)[ \t]*(?:;|&&|\n)"#)).unwrap()
    });
    static HIDES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:if|case|for|while|until|select|function|eval|source|read|unset|declare|typeset|local|export|printf|mapfile|readarray|getopts|let|trap|alias)\b|(?:^|[;&|\n{]|\b(?:then|do|else)\s)\s*\.\s|\(\)|(?:^|[^$])[({]|(?:^|[\s;&|])#").unwrap()
    });
    // Where a list of commands ends: at a `;`, a newline or a `&`.
    static ENDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r";|[^&|\s]\s*\n|[^&<>|]&(?:[^&>]|$)").unwrap());
    let mut out = Cow::Borrowed(command);
    if !SETS.is_match(command) {
        return out;
    }
    let (text, bodies) = lift_heredocs(command);
    let Some(own) = outside(&text).filter(|own| !HIDES.is_match(own) && bodies.iter().all(|b| b.ends)) else { return out };
    // The same by the words bash gets: `HIDES` can't read a quoted `source`.
    let words = crate::chat_engine::command_words(&text);
    let sets = |seg: &[crate::chat_engine::CommandWord]| {
        let own: Vec<_> = seg.iter().filter(|w| !w.redirect && w.role != crate::chat_engine::WordRole::Data).collect();
        let at = program(&own.iter().map(|w| w.word.as_str()).collect::<Vec<_>>());
        at.is_some_and(|i| own[i].unmodeled || SETTERS.contains(&own[i].word.as_str()))
    };
    if words.chunk_by(|a, b| a.segment == b.segment).any(sets) {
        return out;
    }
    let mut at = 0;
    for _ in 0..MAX_VARIABLES {
        let Some(c) = SETS.captures_at(&text, at) else { break };
        let (Some(set), Some(name), Some(value)) = (c.get(0), c.get(1), (2..6).find_map(|i| c.get(i))) else { break };
        let start = name.start();
        at = name.end();
        // In a quoted text it only looks like a set.
        if own[set.start()..at] != text[set.start()..at] || own.as_bytes()[set.end() - 1] == BLANK {
            continue;
        }
        let name = name.as_str();
        let used = Regex::new(&format!(r"\$\{{{name}\}}|\${name}\b")).unwrap();
        // Named anywhere else than to use it, it may be set there.
        let named = Regex::new(&format!(r"\b{name}\b")).unwrap().find_iter(command).count();
        if named != used.find_iter(command).count() + 1 {
            continue;
        }
        // Where it is used, first and last: a here-document counts at its mark.
        let reading: Vec<usize> = (0..bodies.len()).filter(|&n| used.is_match(&bodies[n].text)).collect();
        let marks = [reading.first(), reading.last()].into_iter().flatten().filter_map(|n| text.find(&format!("{MARK}{n}{MARK}")));
        let uses = used.find_iter(&text).map(|m| m.start()).chain(marks);
        let (first, last) = uses.fold((usize::MAX, at), |(first, last), u| (first.min(u), last.max(u)));
        let (before, end) = (own[..start].trim_end(), ENDS.find(&own[at..]));
        let sure = match before.strip_suffix("&&") {
            Some(_) => end.is_none_or(|e| last <= at + e.start()) && !own[at..last].contains("||"),
            None => !before.ends_with(['&', '|']),
        };
        // A list that ends in `&` sets it in a shell of its own.
        let apart = end.is_some_and(|e| e.as_str().contains('&'));
        // Set past where a here-document opens, it comes after that is read.
        let late = text[..start].rsplit('\n').next().is_some_and(|line| line.contains("<<"));
        // In a `[[ … ]]` it is a word of the test.
        let tested = own[..start].matches("[[").count() > own[..start].matches("]]").count();
        if first < at || !sure || apart || late || tested {
            continue;
        }
        let filled = used.replace_all(&out, regex::NoExpand(value.as_str())).into_owned();
        out = Cow::Owned(filled);
    }
    out
}

/// The [`ShellPlan`] of `command`, or `None` when it neither commits, pushes
/// nor opens a pull request. Continued lines are joined first
/// (`chat_engine::bash_joined`), then each simple command is read on its own
/// ([`shell_parts`]); a `git add` in any of them makes a commit cover
/// uncommitted changes, and what the ones before the last push, commit or
/// pull request can change is kept with them ([`Before`]; in a loop or a
/// function, what any of them can). A heuristic over the text, not a shell
/// parser: it errs towards scanning.
pub fn shell_plan(command: &str) -> Option<ShellPlan> {
    let joined = crate::chat_engine::bash_joined(command);
    let text = written_out(joined.as_deref().unwrap_or(command));
    let all = Said { sends: true, body: false };
    let mut parts = Vec::new();
    shell_parts(&text, all, 0, &mut parts);
    // What is left is in single quotes, for another shell to join, or where
    // the join can't be followed: it is read joined as well.
    if text.contains("\\\n") {
        shell_parts(&text.replace("\\\n", ""), all, 0, &mut parts);
    }
    if parts.iter().any(|p| p.said.body) && !runs_text(&text, 0) {
        parts.retain(|p| !p.said.body);
    }
    let parts: Vec<(Vec<&str>, bool)> = parts.iter().map(|p| (p.words.iter().map(String::as_str).collect(), p.said.sends)).collect();
    let mut plan = ShellPlan::default();
    let (mut commits, mut stages) = (false, false);
    let mut last = None;
    for (n, (tokens, sends)) in parts.iter().enumerate() {
        if let Some(gi) = tokens.iter().position(|t| is_bin(t, "git")) {
            let rest = &tokens[gi + 1..];
            match git_subcommand(rest) {
                Some(("add" | "stage", _)) => stages = true,
                Some(("commit", si)) if *sends => {
                    let (all, paths) = commit_records(&rest[si + 1..]);
                    stages |= all;
                    plan.commit_paths.extend(paths);
                    commits = true;
                    last = Some(n);
                }
                Some(("push", si)) if *sends => {
                    let targets = push_targets(&rest[si + 1..], fed(&tokens[..gi]));
                    plan.push |= targets.iter().all(|t| t.remote.is_empty());
                    plan.push_to.extend(targets);
                    last = Some(n);
                }
                Some((sub, si)) if *sends && goes_on(sub, &rest[si + 1..]) => {
                    commits = true;
                    last = Some(n);
                }
                _ => {}
            }
        }
        if let Some(hi) = tokens.iter().position(|t| is_bin(t, "gh")) {
            if *sends && tokens.get(hi + 1) == Some(&"pr") && tokens.get(hi + 2) == Some(&"create") {
                let args = &tokens[hi + 3..];
                let base = args.iter().enumerate().find_map(|(i, t)| match *t {
                    "--base" | "-B" => args.get(i + 1).map(|b| b.to_string()),
                    _ => t.strip_prefix("--base=").map(str::to_string),
                });
                plan.pr = Some(base.filter(|b| !b.is_empty()));
                last = Some(n);
            }
        }
    }
    let last = last?;
    if commits {
        plan.commit = Some(stages);
    }
    // In a loop or a function, a later part can run before the push.
    let looped = text.contains("()") || parts.iter().any(|(w, _)| w.iter().take(3).any(|t| matches!(*t, "for" | "while" | "until" | "function")));
    let mut moves = Moves { cwd: Some(PathBuf::new()), ..Moves::default() };
    for (words, _) in parts.iter().take(if looped { parts.len() } else { last + 1 }) {
        moves.read(words);
    }
    plan.before = moves.before;
    Some(plan)
}

/// The checkouts `dirs` (folders a command goes into) add to the
/// workspace's, and whether the shell may be in one this can't name: a folder
/// that isn't there (yet), or a path from where the shell stands, which may
/// not be the workspace.
fn places(path: &Path, dirs: &[PathBuf]) -> AppResult<(Vec<PathBuf>, bool)> {
    let mut places = vec![path.to_path_buf()];
    let mut left = false;
    if dirs.is_empty() {
        return Ok((places, left));
    }
    let here = crate::git_ops::open_repo(path)?;
    for dir in dirs {
        let there = Repository::discover(path.join(dir)).ok();
        if there.as_ref().is_some_and(|r| r.path() == here.path()) {
            continue;
        }
        left |= there.is_none() || dir.is_relative();
        let at = there.map(|r| r.workdir().unwrap_or(r.path()).to_path_buf());
        places.extend(at.filter(|at| !places.contains(at)));
    }
    Ok((places, left))
}

/// Everything `plan` would send out of `path`, as one scan: the staged diff
/// (or every uncommitted change) for a commit, the unpushed commits for a
/// push, and the pull request's commits for `gh pr create` (onto its
/// `--base`, else the repo's default branch). A command that goes into
/// another checkout or repository is read there too.
pub fn shell_files(path: &Path, plan: &ShellPlan) -> AppResult<Collected> {
    let (places, left) = places(path, &plan.before.dirs)?;
    let mut parts = Vec::new();
    for at in &places {
        match plan.commit {
            Some(true) => parts.push(uncommitted_files(at, &[])?),
            Some(false) => parts.push(staged_files(at)?),
            None => {}
        }
        if plan.commit == Some(false) && !plan.commit_paths.is_empty() {
            parts.push(uncommitted_files(at, &plan.commit_paths)?);
        }
        if plan.push || !plan.push_to.is_empty() || plan.pr.is_some() {
            parts.push(shell_push_files(at, plan, left)?);
        }
        if let Some(base) = &plan.pr {
            match base.clone().or_else(|| crate::git_ops::repo_default_branch(at)) {
                Some(b) => parts.push(pr_files(at, &b)?),
                None => parts.push(shell_push_files(at, &ShellPlan { push: true, ..ShellPlan::default() }, false)?),
            }
        }
    }
    let mut out = Collected { scope: "shell", partial: plan.before.unread, ..Collected::default() };
    for c in parts {
        out.files.extend(c.files);
        out.partial |= c.partial;
        out.unscanned.extend(c.unscanned);
    }
    Ok(out)
}

// ─── Enforcement ───────────────────────────────────────────────────────

/// Block when the report needs confirmation (a finding, or a partial scan)
/// unless `allow` is exactly the fingerprint of THIS report — the one the
/// dialog showed. A stale or mismatched fingerprint gets the new findings.
pub fn enforce(report: ScanReport, allow: Option<&str>) -> AppResult<()> {
    if !report.needs_confirmation() || allow == Some(report.fingerprint.as_str()) {
        return Ok(());
    }
    Err(AppError::SecretsFound {
        findings: report.findings,
        total: report.total,
        partial: report.partial,
        fingerprint: report.fingerprint,
    })
}

/// The commands' entry point: when the guard is on, collect with `collect`
/// on a blocking thread, rescan, and block unless `allow_findings` matches
/// the fresh fingerprint. A scan that fails asks like one that finds
/// something: nothing was checked.
pub async fn guard<F>(allow_findings: Option<String>, collect: F) -> AppResult<()>
where
    F: FnOnce() -> AppResult<Collected> + Send + 'static,
{
    match guarded_scan(collect).await {
        Some(report) => enforce(report, allow_findings.as_deref()),
        None => Ok(()),
    }
}

/// The guard's scan of what `collect` gathers when the guard is on, `None`
/// only when it is off. A scan that fails is logged without any diff content
/// and is a partial report ([`ScanReport::unread`]), never a clean one. The
/// caller decides what a report that [`ScanReport::needs_confirmation`]
/// means.
pub async fn guarded_scan<F>(collect: F) -> Option<ScanReport>
where
    F: FnOnce() -> AppResult<Collected> + Send + 'static,
{
    let settings = crate::settings::load_settings().unwrap_or_default();
    if !guard_enabled(&settings) {
        return None;
    }
    let known = known_secrets_from(&settings);
    let scanned = tokio::task::spawn_blocking(move || {
        collect().map(|c| scan_collected(&c, &known))
    })
    .await
    .unwrap_or_else(|e| Err(AppError::Other(format!("secret scan stopped: {e}"))));
    Some(scanned.unwrap_or_else(|e| {
        tracing::warn!("secret guard couldn't finish, so it asks: {e}");
        ScanReport::unread()
    }))
}

/// What the guard would say about a change, for a surface that shows it
/// before the action (the Review Companion's verdict). No fingerprint: a
/// preview can't stand in for the confirm.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanPreview {
    pub findings: Vec<SecretFinding>,
    pub total: usize,
    pub partial: bool,
}

impl From<ScanReport> for ScanPreview {
    fn from(r: ScanReport) -> Self {
        ScanPreview { findings: r.findings, total: r.total, partial: r.partial }
    }
}

/// Scan what `collect` gathers without enforcing anything; `None` when the
/// guard is off. The action itself still rescans when it runs.
pub async fn preview<F>(collect: F) -> AppResult<Option<ScanPreview>>
where
    F: FnOnce() -> AppResult<Collected> + Send + 'static,
{
    if !guard_enabled(&crate::settings::load_settings().unwrap_or_default()) {
        return Ok(None);
    }
    scan_now(collect).await.map(Some)
}

/// One block of text Talk is about to attach to a message (#1046): a file or
/// its line range, a folder listing, a Run session's output, a diff.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextBlock {
    /// What a finding names: the file's path, or the `@token` of the block.
    pub label: String,
    pub text: String,
    /// The line number of the text's first line (a range starts mid-file).
    #[serde(default)]
    pub first_line: Option<u32>,
    /// The block is a whole file, so a name like `id_rsa` is a finding too.
    #[serde(default)]
    pub whole_file: bool,
}

/// Talk's blocks as what the scan reads: every line of each, numbered from
/// its first line. Nothing is left unscanned (each block is capped at 64k).
pub fn text_files(blocks: Vec<TextBlock>) -> Collected {
    let files = blocks
        .into_iter()
        .map(|b| {
            let first = b.first_line.unwrap_or(1).max(1);
            AddedFile {
                path: b.label,
                is_new: b.whole_file,
                lines: b.text.split('\n').enumerate().map(|(i, l)| (first + i as u32, l.to_string())).collect(),
                ..AddedFile::default()
            }
        })
        .collect();
    Collected { files, partial: false, scope: "talk", unscanned: Vec::new() }
}

/// Scan what `collect` gathers, on a blocking thread, whatever the guard's
/// switch says: for a scan the user asked for (#820). Enforces nothing.
pub async fn scan_now<F>(collect: F) -> AppResult<ScanPreview>
where
    F: FnOnce() -> AppResult<Collected> + Send + 'static,
{
    let known = known_secrets_from(&crate::settings::load_settings().unwrap_or_default());
    let report = tokio::task::spawn_blocking(move || collect().map(|c| scan_collected(&c, &known)))
        .await
        .unwrap_or_else(|e| Err(AppError::Other(format!("secret scan stopped: {e}"))))?;
    Ok(report.into())
}

/// A Direct stage held by the guard, persisted on `run_stages.secret_hold`.
/// `acknowledged` flips when the director approves the held stage: the
/// stage may then start once past exactly these findings (same fingerprint).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretHold {
    pub acknowledged: bool,
    pub fingerprint: String,
    /// The first [`MAX_FINDINGS`] findings.
    pub findings: Vec<SecretFinding>,
    /// Every finding, including those past the cap.
    #[serde(default)]
    pub total: usize,
    /// The scan couldn't finish: part of the change wasn't checked.
    #[serde(default)]
    pub partial: bool,
    /// The worktree couldn't be read at all: nothing was checked.
    #[serde(default)]
    pub unreadable: bool,
}

/// The fingerprint of a hold whose worktree couldn't be read.
pub const UNREADABLE_FINGERPRINT: &str = "unreadable";

impl SecretHold {
    /// The hold for `r`. It is persisted with the run, so its findings keep
    /// no masked preview.
    pub fn from_report(r: ScanReport) -> Self {
        SecretHold {
            acknowledged: false,
            fingerprint: r.fingerprint,
            findings: r.findings.into_iter().map(SecretFinding::without_preview).collect(),
            total: r.total,
            partial: r.partial,
            unreadable: false,
        }
    }

    pub fn unreadable() -> Self {
        SecretHold {
            acknowledged: false,
            fingerprint: UNREADABLE_FINGERPRINT.into(),
            findings: Vec::new(),
            total: 0,
            partial: false,
            unreadable: true,
        }
    }

    /// "Anthropic API key in a.ts:3 and 2 more", or why nothing was checked.
    pub fn summary(&self) -> String {
        if self.unreadable {
            return "couldn't read the worktree's changes, so nothing was checked".into();
        }
        refusal_summary(&self.findings, self.total.max(self.findings.len()), self.partial)
    }
}

/// The journal line for a held stage: "Held before the pull request: possible
/// secret · Anthropic API key in tests/fixtures.ts:12".
pub fn hold_notice(stage_label: &str, hold: &SecretHold) -> String {
    if hold.unreadable {
        return format!("Held before {stage_label}: the secret guard {}", hold.summary());
    }
    let total = hold.total.max(hold.findings.len());
    let what = match total {
        0 => "secret scan incomplete",
        1 => "possible secret",
        _ => "possible secrets",
    };
    format!("Held before {stage_label}: {what} · {}", hold.summary())
}
