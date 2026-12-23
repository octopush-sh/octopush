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
use git2::{Delta, Diff, DiffOptions, Oid, Repository};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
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
    Regex::new(
        r"^(?:sk-ant-|sk-(?:proj|svcacct|admin)-|sk-or-v1-|sk-|github_pat_|gh[pousr]_|(?:sk|rk)_live_|xox[abprs]-|xapp-|AIza|xai-|gsk_|hf_|glpat-|npm_|AKIA|ASIA)",
    )
    .unwrap()
});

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

fn rule(id: &'static str, kind: &'static str, pattern: &str, fixed_len: bool) -> TokenRule {
    TokenRule { id, kind, re: Regex::new(pattern).expect("secret rule compiles"), fixed_len }
}

static TOKEN_RULES: LazyLock<Vec<TokenRule>> = LazyLock::new(|| {
    vec![
        rule("anthropic-key", "Anthropic API key", r"\bsk-ant-[A-Za-z0-9_\-]{40,}", false),
        rule("openai-key", "OpenAI API key", r"\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_\-]{40,}", false),
        rule("openai-key", "OpenAI API key", r"\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}", true),
        rule("openai-key", "OpenAI API key", r"\bsk-[A-Za-z0-9]{48}", true),
        rule("github-token", "GitHub token", r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}", true),
        rule("github-token", "GitHub token", r"\bgithub_pat_[A-Za-z0-9_]{80,}", false),
        rule("stripe-key", "Stripe live key", r"\b(?:sk|rk)_live_[A-Za-z0-9]{24,}", false),
        rule("slack-token", "Slack token", r"\bxox[abprs]-[0-9]{6,}-[A-Za-z0-9\-]{10,}", false),
        rule("google-api-key", "Google API key", r"\bAIza[0-9A-Za-z_\-]{35}", true),
        // Formats per TruffleHog's detectors (openrouter, xai, groq) and
        // gitleaks' rules (huggingface-access-token, gitlab-pat[-routable],
        // npm-access-token, slack-app-token; Slack's lengths tightened).
        rule("openrouter-key", "OpenRouter API key", r"\bsk-or-v1-[0-9a-f]{64}", true),
        rule("xai-key", "xAI API key", r"\bxai-[0-9A-Za-z_]{80}", true),
        rule("groq-key", "Groq API key", r"\bgsk_[A-Za-z0-9]{52}", true),
        rule("huggingface-token", "Hugging Face token", r"\bhf_[A-Za-z]{34}", true),
        rule("gitlab-token", "GitLab token", r"\bglpat-[A-Za-z0-9_\-]{20,}", false),
        rule("npm-token", "npm token", r"\bnpm_[A-Za-z0-9]{36}", true),
        rule("slack-token", "Slack app token", r"(?i)\bxapp-[0-9]-[A-Z0-9]{8,}-[0-9]{8,}-[a-z0-9]{32,}", false),
    ]
});

static AWS_KEY_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b").unwrap());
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
        let next = CHAR_ESCAPE.replace_all(&out, |c: &regex::Captures| {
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
            match code.filter(|c| *c < 0x80).and_then(char::from_u32) {
                Some(ch) => ch.to_string(),
                None => c[0].to_string(),
            }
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

/// A `"NAME": "value"` pair with an UPPER_SNAKE name: the shape of an entry
/// in an MCP server's `env` block.
static MCP_ENV_PAIR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#""([A-Z][A-Z0-9_]*)"\s*:\s*"([^"]*)""#).unwrap()
});

static GENERIC_ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)\b[A-Za-z0-9_.\-]*(?:api[_\-]?key|apikey|secret|access[_\-]?token|auth[_\-]?token|passw(?:or)?d)[A-Za-z0-9_.\-]*["']?\s*(?::|=|:=|=>)\s*["']([^"'\s]{20,})["']"#,
    )
    .unwrap()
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

/// An obvious stand-in rather than a real credential: docs and examples say
/// `xxxx`, `your-key-here`, `<token>`, `EXAMPLE`, or repeat one character.
pub fn is_placeholder(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "example", "xxxx", "your_", "your-", "yourkey", "placeholder", "dummy", "redacted",
        "changeme", "change_me", "fake", "sample", "<", ">", "...", "****", "${", "{{", "%(",
        "000000", "123456", "abcdef",
    ];
    if MARKERS.iter().any(|m| lower.contains(m)) {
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
/// construction, so it gets its own path.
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
}

impl AddedFile {
    /// The end (exclusive) of the diff's lines holding `lines[idx]`.
    fn segment_end(&self, idx: usize) -> usize {
        self.segments.iter().copied().find(|&s| s > idx).unwrap_or(self.lines.len())
    }
}

type SeenKey = (String, Option<u32>, String, [u8; 32]);

/// Record a hit unless this file, line, rule and value were already recorded
/// (two different values on one line are two findings). `shown: false`
/// hashes the value into the fingerprint without listing it again.
fn push_hit(out: &mut Vec<Hit>, seen: &mut HashSet<SeenKey>, finding: SecretFinding, value: &str, shown: bool) {
    let tag = value_tag(value);
    if seen.insert((finding.file.clone(), finding.line, finding.rule.clone(), tag)) {
        out.push(Hit { finding, tag, shown });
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
            // Judge randomness on the part after the fixed prefix.
            let body = token.splitn(3, ['-', '_']).last().unwrap_or(token);
            if is_placeholder(body) || shannon_entropy(body) < 3.0 {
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

fn aws_secret_on(line: &str) -> bool {
    AWS_SECRET_NAMED.captures_iter(line).any(|c| {
        let v = c.get(1).map(|m| m.as_str()).unwrap_or("");
        !is_placeholder(v) && shannon_entropy(v) >= 3.5
    })
}

fn aws_bare_secret_on(line: &str) -> bool {
    AWS_SECRET_BARE.captures_iter(line).any(|c| {
        let v = c.get(1).map(|m| m.as_str()).unwrap_or("");
        !is_placeholder(v)
            && shannon_entropy(v) >= 3.5
            && v.chars().any(|c| c.is_ascii_lowercase())
            && v.chars().any(|c| c.is_ascii_uppercase())
    })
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
    let mut seen = HashSet::new();
    for file in files {
        let path = file.path.as_str();
        if let Some((rule, kind)) = sensitive_file(path).filter(|(r, _)| file.is_new && !(*r == "key-file" && file.zip)) {
            let body: String = file.lines.iter().map(|(_, l)| l.as_str()).collect::<Vec<_>>().join("\n");
            push_hit(&mut out, &mut seen, SecretFinding {
                file: path.into(), line: None, rule: rule.into(), kind: kind.into(), yours: false, preview: None,
            }, &body, true);
        }
        let env_file = is_env_file(path);
        let mcp_config = is_mcp_config(path);
        let doc_file = is_doc_file(path);
        let generic_ok = !is_test_path(path) && !is_lockfile(path);
        // AWS needs the key id AND a secret within a few lines of it:
        // (line number, index into `file.lines`), sorted. `range_files`
        // appends lines from several commits, so the numbers aren't monotonic.
        let mut aws_secret_lines: Vec<(u32, usize)> = file
            .lines
            .iter()
            .enumerate()
            .filter(|(_, (_, l))| aws_secret_on(l))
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
            // Every rule runs on every line and every value it flags is hashed
            // into the fingerprint, so editing any of them asks again. A value
            // inside a span already reported here is hashed but not listed twice.
            let mut claimed = Spans::default();

            for k in known.iter() {
                let mut found = false;
                for (at_byte, v) in line.match_indices(k.value.as_str()) {
                    found = true;
                    claimed.claim(at_byte, at_byte + v.len());
                }
                if found {
                    let f = at("your-credential", k.label.clone(), true).masked_tail(&k.value);
                    push_hit(&mut out, &mut seen, f, &k.value, true);
                }
            }
            for (r, start, end, shown) in token_hits(line, public_web_value, &mut claimed) {
                let token = &line[start..end];
                push_hit(&mut out, &mut seen, at(r.id, r.kind.into(), false).masked(token), token, shown);
            }
            if let Some(m) = AWS_KEY_ID.find(line) {
                let window = window_of(&aws_secret_lines, *n, 5);
                let near = !window.is_empty() || aws_bare_secret_on(line);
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
                    push_hit(&mut out, &mut seen, f, &v, true);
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
                    push_hit(&mut out, &mut seen, at("private-key", "private key".into(), false), &v, true);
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
                        push_hit(&mut out, &mut seen, f, value, shown);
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
                        push_hit(&mut out, &mut seen, f, m.as_str(), shown);
                    }
                }
            }
            if generic_ok && !public_web_value {
                for c in GENERIC_ASSIGN.captures_iter(head) {
                    let Some(m) = c.get(1) else { continue };
                    let v = m.as_str();
                    let name = c.get(0).map(|all| &head[all.start()..m.start()]).unwrap_or("");
                    let plausible = !is_placeholder(v)
                        && (shannon_entropy(v) > 4.0 || (is_hex_secret(v) && !names_a_digest(name)))
                        && v.chars().any(|c| c.is_ascii_digit())
                        && v.chars().any(|c| c.is_ascii_alphabetic())
                        && !v.contains("://")
                        // An example JWT in prose docs is an illustration.
                        && !(doc_file && JWT.is_match(v));
                    if plausible {
                        let shown = claimed.claim(m.start(), m.end());
                        push_hit(&mut out, &mut seen, at("generic-secret", "hard-coded secret".into(), false).masked_tail(v), v, shown);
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

/// `NAME=value` anywhere on a line (a command's inline env), quoted or not.
static INLINE_ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\b([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s"']+)"#).unwrap()
});
/// A bearer token (`Authorization: Bearer …`, `curl -H "…Bearer …"`).
static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bbearer\s+([A-Za-z0-9._~+/=\-]{8,})").unwrap());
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
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for k in known.iter().filter(|k| !k.value.is_empty()) {
        spans.extend(line.match_indices(k.value.as_str()).map(|(at, v)| (at, at + v.len())));
    }
    for r in TOKEN_RULES.iter() {
        spans.extend(r.re.find_iter(line).map(|m| (m.start(), m.end())));
    }
    spans.extend(AWS_KEY_ID.find_iter(line).map(|m| (m.start(), m.end())));
    for c in INLINE_ASSIGN.captures_iter(line) {
        let (Some(name), Some(v)) = (c.get(1), c.get(2)) else { continue };
        let value = v.as_str().trim_matches(['"', '\'']);
        if ENV_CREDENTIAL_NAME.is_match(name.as_str()) && !value.is_empty() && !value.starts_with('$') {
            spans.push((v.start(), v.end()));
        }
    }
    for re in [&*GENERIC_ASSIGN, &*BEARER, &*URL_PASSWORD] {
        spans.extend(re.captures_iter(line).filter_map(|c| c.get(1)).map(|m| (m.start(), m.end())));
    }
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

/// Collect the added lines of `diff`, appending to `files` (keyed by path).
/// `budget` counts down the scanned bytes across one scan.
///
/// A blob past `max_size` is never loaded: git flags it binary and no line
/// callback runs. In a tree-to-tree diff `new_file().size()` is still 0 when
/// the deltas are listed (libgit2 reads it only while generating the patch),
/// so the size is checked in the per-file callback, where it is known, and a
/// binary-flagged blob whose size is still unknown has it read from the
/// object database's header. Either way such a file marks the scan partial.
fn collect_added(repo: &Repository, diff: &Diff, files: &mut Vec<AddedFile>, budget: &mut Budget) -> AppResult<()> {
    let mut index: std::collections::HashMap<String, usize> =
        files.iter().enumerate().map(|(i, f)| (f.path.clone(), i)).collect();
    let path_of = |d: &git2::DiffDelta| d.new_file().path().map(|p| p.to_string_lossy().replace('\\', "/"));
    // Every delta in foreach order: (path, new blob id, newly added), None
    // for a deletion.
    let mut order: Vec<Option<(String, Oid, bool)>> = Vec::new();
    // Register every delta first so a newly added empty or binary file is
    // still seen (its name alone can be the finding).
    for delta in diff.deltas() {
        if matches!(delta.status(), Delta::Deleted) {
            order.push(None);
            continue;
        }
        let Some(path) = path_of(&delta) else {
            order.push(None);
            continue;
        };
        let id = delta.new_file().id();
        let is_new = matches!(delta.status(), Delta::Added | Delta::Untracked);
        order.push(Some((path.clone(), id, is_new)));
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
                files.push(AddedFile { path, is_new, zip, ..Default::default() });
            }
        }
    }
    // Where this diff's lines start in each file (`range_files` appends).
    let starts: Vec<usize> = files.iter().map(|f| f.lines.len()).collect();
    // The bytes this diff's added lines of each file took off the budget.
    let mut charged = vec![0usize; files.len()];
    let odb = repo.odb().ok();
    // How many file callbacks have run: the delta being read is `pos - 1`.
    let mut pos = 0usize;
    let mut stopped = false;
    let mut oversized: Vec<String> = Vec::new();
    let result = {
        let stopped = &mut stopped;
        let pos = &mut pos;
        let oversized = &mut oversized;
        let budget = &mut *budget;
        let files = &mut *files;
        let charged = &mut charged;
        diff.foreach(
            &mut |delta, _| {
                *pos += 1;
                if matches!(delta.status(), Delta::Deleted) {
                    return true;
                }
                let new = delta.new_file();
                let mut size = new.size();
                if size == 0 && new.is_binary() && !new.id().is_zero() {
                    size = odb
                        .as_ref()
                        .and_then(|o| o.read_header(new.id()).ok())
                        .map(|(len, _)| len as u64)
                        .unwrap_or(0);
                }
                if size > MAX_SCAN_BYTES as u64 {
                    // Too large to read as text: the scan didn't see it.
                    let p = path_of(&delta).unwrap_or_default();
                    oversized.push(unscanned_entry(repo, &p, new.id()));
                }
                true
            },
            None,
            None,
            Some(&mut |delta, _hunk, line| {
                if line.origin() != '+' {
                    return true;
                }
                if budget.left == 0 {
                    budget.exhausted = true;
                    *stopped = true;
                    return false;
                }
                let Some(n) = line.new_lineno() else { return true };
                let Some(path) = path_of(&delta) else { return true };
                let content = line.content();
                budget.left = budget.left.saturating_sub(content.len());
                let text = String::from_utf8_lossy(content).trim_end_matches(['\n', '\r']).to_string();
                if let Some(&i) = index.get(&path) {
                    files[i].lines.push((n, text));
                    charged[i] += content.len();
                }
                true
            }),
        )
    };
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
    for (path, id, is_new) in order.iter().flatten() {
        let Some(&i) = index.get(path) else { continue };
        if *is_new || !read.insert(i) {
            continue;
        }
        let from = starts.get(i).copied().unwrap_or(0);
        let added = &files[i].lines[from..];
        if !pem_needs_new_side(added) {
            continue;
        }
        let counted = charged.get(i).copied().unwrap_or(0);
        let limit = budget.left.saturating_add(counted).min(MAX_SCAN_BYTES);
        let content = match new_side(repo, path, *id, limit) {
            NewSide::Read(bytes) => bytes,
            NewSide::TooLarge => {
                budget.exhausted = true;
                budget.unscanned.push(unscanned_entry(repo, path, *id));
                continue;
            }
            NewSide::Missing => continue,
        };
        budget.left = budget.left.saturating_sub(content.len().saturating_sub(counted));
        let fills = pem_unchanged(added, &String::from_utf8_lossy(&content));
        files[i].unchanged.extend(fills.into_iter().map(|(j, v)| (j + from, v)));
    }
    if !oversized.is_empty() {
        budget.exhausted = true;
        budget.unscanned.extend(oversized);
    }
    if stopped {
        // The file being read when the budget ran out, and every one after it.
        for (p, id, _) in order.into_iter().skip(pos.saturating_sub(1)).flatten() {
            budget.unscanned.push(unscanned_entry(repo, &p, id));
        }
    }
    match result {
        Ok(()) => Ok(()),
        // Our own callback stopped it: the byte budget ran out.
        Err(e) if e.code() == git2::ErrorCode::User => Ok(()),
        Err(e) => Err(AppError::Other(format!("secret scan: reading the diff failed: {e}"))),
    }
}

fn tree_of(repo: &Repository, oid: Oid) -> AppResult<git2::Tree<'_>> {
    repo.find_commit(oid)
        .and_then(|c| c.tree())
        .map_err(|e| AppError::Other(format!("secret scan: {e}")))
}

/// The staged change a commit would record (HEAD → index).
pub fn staged_files(path: &Path) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let head = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    let index = repo.index().map_err(|e| AppError::Other(format!("secret scan: index: {e}")))?;
    let diff = repo
        .diff_tree_to_index(head.as_ref(), Some(&index), Some(&mut opts()))
        .map_err(|e| AppError::Other(format!("secret scan: staged diff: {e}")))?;
    let mut files = Vec::new();
    let mut budget = Budget::new();
    collect_added(&repo, &diff, &mut files, &mut budget)?;
    Ok(budget.into_collected(files, "commit"))
}

/// Where a range starts: after one commit already on the remote, or — when
/// nothing marks the remote's side — after every remote-tracking ref the
/// glob matches: `refs/remotes/*` (`git log HEAD --not --remotes`), or one
/// remote's `refs/remotes/origin/*` (`--remotes=origin`). `Root` when the
/// destination is known to hold nothing (a URL, a path, a remote never
/// fetched): every commit is new to it.
#[derive(Clone)]
enum RangeBase {
    After(Oid),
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
/// its commits would read as nothing to scan.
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
            RangeBase::After(h) => walk.hide(*h).map_err(failed)?,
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
        let commit = hist.find_commit(oid).map_err(failed)?;
        let mut o = opts();
        if commit.parent_count() > 1 {
            // Merged in as it was on a parent: that parent's own commits are
            // in the range, or on the remote already.
            if let Some(changed) = merge_changes(repo, &commit) {
                if changed.is_empty() {
                    continue;
                }
                o.disable_pathspec_match(true);
                for path in changed {
                    o.pathspec(path);
                }
            }
        }
        let to = repo.find_tree(commit.tree_id()).map_err(failed)?;
        let from = commit.parent_id(0).ok().and_then(|p| tree_of(repo, p).ok());
        let diff = repo.diff_tree_to_tree(from.as_ref(), Some(&to), Some(&mut o)).map_err(failed)?;
        collect_added(repo, &diff, &mut files, budget)?;
    }
    Ok(files)
}

/// The files a merge commit leaves unlike they were on every parent past the
/// first, the only ones where it can hold a line none of those parents had.
/// `None` when a parent can't be read: the whole merge is scanned then.
fn merge_changes(repo: &Repository, merge: &git2::Commit) -> Option<Vec<PathBuf>> {
    let to = repo.find_tree(merge.tree_id()).ok()?;
    let mut changed: Option<HashSet<PathBuf>> = None;
    for parent in merge.parent_ids().skip(1) {
        let from = tree_of(repo, parent).ok()?;
        let diff = repo.diff_tree_to_tree(Some(&from), Some(&to), Some(&mut opts())).ok()?;
        let paths: HashSet<_> = diff.deltas().filter_map(|d| d.new_file().path().map(Path::to_path_buf)).collect();
        changed = Some(match changed {
            Some(c) => c.intersection(&paths).cloned().collect(),
            None => paths,
        });
    }
    changed.map(|c| c.into_iter().collect())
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

/// Everything `remote` is known to hold: every commit one of its own refs
/// has (#1033). `None` when `remote` isn't a remote name (a URL, a path) or
/// has no remote-tracking ref at all (never fetched).
fn held_by(repo: &Repository, remote: &str) -> Option<RangeBase> {
    // Control bytes first: `is_valid_name` panics on an interior NUL.
    if remote.is_empty()
        || remote.bytes().any(|b| b < 0x20 || b == 0x7f)
        || !git2::Reference::is_valid_name(&format!("refs/remotes/{remote}/HEAD"))
    {
        return None;
    }
    let glob = format!("refs/remotes/{remote}/*");
    has_refs(repo, &glob).then_some(RangeBase::NotOn(glob))
}

/// Where a push of `head` to `<remote>/<branch>` starts, read from that
/// remote's own refs only (#1033): after the merge base with
/// `<remote>/<branch>`, else — the branch isn't on the remote yet, HEAD is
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
    let held = held_by(repo, remote)?;
    let tracked = branch
        .and_then(|b| repo.find_reference(&format!("refs/remotes/{remote}/{b}")).ok())
        .and_then(|r| r.peel_to_commit().ok())
        .and_then(|tip| merge_base(repo, tip.id(), head));
    Some(tracked.map_or(held, RangeBase::After))
}

/// The fallback base when the pushed-to ref doesn't exist yet (and the
/// base of a PR or crew scan whose own base can't be resolved): the
/// branch's upstream, else the remote's default branch. `None` when neither
/// exists (the range then is every commit not on any remote ref).
fn push_base(repo: &Repository, head: Oid) -> Option<Oid> {
    let upstream = head_branch(repo)
        .and_then(|b| repo.find_branch(&b, git2::BranchType::Local).ok())
        .and_then(|b| b.upstream().ok())
        .and_then(|u| u.get().target());
    let candidates = upstream.into_iter().chain(
        ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]
            .iter()
            .filter_map(|r| repo.revparse_single(r).ok().and_then(|o| o.peel_to_commit().ok()).map(|c| c.id())),
    );
    candidates.into_iter().find_map(|c| merge_base(repo, c, head))
}

fn base_or_unpushed(base: Option<Oid>) -> RangeBase {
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

/// The remote `branch`'s upstream is on, when that remote was ever fetched.
fn upstream_remote(repo: &Repository, branch: &str) -> Option<String> {
    let name = repo.branch_upstream_remote(&format!("refs/heads/{branch}")).ok()?;
    let name = name.as_str().ok()?.to_string();
    held_by(repo, &name).is_some().then_some(name)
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
    // Where it starts, when that isn't HEAD, is one of `before.names`.
    if before.made.iter().any(|made| made == name) { Source::Head } else { Source::Unknown }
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
/// the push brings in from another remote can't be read yet, so they make
/// the scan partial.
fn shell_push_files(path: &Path, plan: &ShellPlan, left: bool) -> AppResult<Collected> {
    let mut repo = crate::git_ops::open_repo(path)?;
    let before = &plan.before;
    let mut budget = Budget::new();
    let mut merging = Vec::new();
    if plan.commit.is_some() || *before != Before::default() {
        // A merge in progress: the commit that ends it brings these in.
        let read = repo.mergehead_foreach(|oid| {
            merging.push(*oid);
            true
        });
        if read.is_err_and(|e| e.code() != git2::ErrorCode::NotFound) {
            budget.miss("MERGE_HEAD");
        }
    }
    let repo = repo;
    let head = head_commit(&repo)?;
    let upstream = head_branch(&repo).and_then(|b| upstream_remote(&repo, &b));
    // `@{u}` and `-` depend on the branch the command is on by then, and a
    // bare pull without a remote upstream may merge a local branch.
    let mut moves = left || before.moves || (upstream.is_none() && before.pulls.iter().any(String::is_empty));
    let own = upstream.unwrap_or_else(|| PUSH_REMOTE.into());
    let mut others = merging;
    for name in &before.names {
        let named = named_commits(&repo, name);
        moves |= named.is_empty() || name.contains("@{");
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
        for from in &before.pulls {
            let from = if from.is_empty() { own.as_str() } else { from.as_str() };
            if from != "." && from != remote {
                budget.miss(format!("commits from {from}"));
            }
        }
        for name in before.names.iter().filter(|_| before.fetched) {
            if repo.find_reference(&format!("refs/remotes/{name}")).is_ok() && !name.starts_with(&format!("{remote}/")) {
                budget.miss(format!("commits from {name}"));
            }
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
/// `pr_target`'s remote ref first, then the local name).
fn pr_merge_base(repo: &Repository, base: &str, head: Oid) -> Option<Oid> {
    let branch = crate::git_ops::current_branch(repo).unwrap_or_default();
    let target = crate::git_ops::pr_target(repo, base, &branch);
    let mut refs: Vec<String> =
        target.base_remote.iter().map(|r| format!("{r}/{}", target.base_branch)).collect();
    refs.push(target.base_branch.clone());
    refs.push(base.to_string());
    refs.iter()
        .find_map(|r| repo.revparse_single(r).ok().and_then(|o| o.peel_to_commit().ok()))
        .and_then(|c| merge_base(repo, c.id(), head))
}

/// The commits a pull request from HEAD onto `base` contains.
pub fn pr_files(path: &Path, base: &str) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let Some(head) = head_commit(&repo)? else {
        return Ok(Budget::new().into_collected(Vec::new(), "pr"));
    };
    let mb = pr_merge_base(&repo, base, head).or_else(|| push_base(&repo, head));
    let mut budget = Budget::new();
    let range = Range { base: base_or_unpushed(mb), tips: vec![head] };
    let files = range_files(&repo, &[range], Some(MAX_RANGE_COMMITS), &mut budget)?;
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
    let files = range_files(&repo, &[Range { base: RangeBase::After(mb), tips: vec![head] }], None, &mut budget)?;
    Ok(budget.into_collected(files, "history"))
}

/// Everything a crew's Action stage could commit and push: the branch's
/// commits since `base` (or the remote's default branch) plus the worktree's
/// uncommitted changes, staged or not, untracked files included (ignored files
/// excluded, as `git add -A` would).
pub fn worktree_files(path: &Path, base: Option<&str>) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let mut budget = Budget::new();
    let head = head_commit(&repo)?;
    let mut files = match head {
        Some(h) => {
            let mb = base.and_then(|b| pr_merge_base(&repo, b, h)).or_else(|| push_base(&repo, h));
            let range = Range { base: base_or_unpushed(mb), tips: vec![h] };
            range_files(&repo, &[range], Some(MAX_RANGE_COMMITS), &mut budget)?
        }
        None => Vec::new(),
    };
    let head_tree = head.map(|h| tree_of(&repo, h)).transpose()?;
    let mut o = opts();
    o.include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(true);
    let diff = repo
        .diff_tree_to_workdir_with_index(head_tree.as_ref(), Some(&mut o))
        .map_err(|e| AppError::Other(format!("secret scan: worktree diff: {e}")))?;
    collect_added(&repo, &diff, &mut files, &mut budget)?;
    Ok(budget.into_collected(files, "worktree"))
}

/// Every uncommitted change, staged or not, untracked files included
/// (ignored files excluded): what a command that stages and then commits
/// (`git add -A && git commit`, `git commit -a`) could record (#819).
pub fn uncommitted_files(path: &Path) -> AppResult<Collected> {
    let repo = crate::git_ops::open_repo(path)?;
    let head_tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
    let mut o = opts();
    o.include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(true);
    let diff = repo
        .diff_tree_to_workdir_with_index(head_tree.as_ref(), Some(&mut o))
        .map_err(|e| AppError::Other(format!("secret scan: worktree diff: {e}")))?;
    let mut files = Vec::new();
    let mut budget = Budget::new();
    collect_added(&repo, &diff, &mut files, &mut budget)?;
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
    /// uncommitted change; `Some(false)` scans the staged diff only.
    pub commit: Option<bool>,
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
    /// A `git fetch` ran, so `fork/main` may name commits that aren't here yet.
    pub fetched: bool,
    /// One can't be followed: a folder in a variable, a patch applied with
    /// `git am`. The scan is partial.
    pub unread: bool,
}

impl ShellPlan {
    /// The scan reads changes that aren't staged yet (the card says so).
    pub fn covers_uncommitted(&self) -> bool {
        self.commit == Some(true)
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
const KEEPS_BRANCHES: [&str; 41] = [
    "add", "archive", "blame", "cat-file", "check-ignore", "clean", "commit", "config", "count-objects", "describe",
    "diff", "for-each-ref", "fsck", "gc", "grep", "help", "init", "lfs", "log", "ls-files", "ls-remote", "ls-tree",
    "maintenance", "merge-base", "mv", "notes", "push", "reflog", "remote", "rev-list", "rev-parse", "rm", "shortlog",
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
/// `branch topic`, `tag -m "…" v1`.
fn made_branch(sub: &str, args: &[&str]) -> Option<(String, Option<String>)> {
    let mut makes = matches!(sub, "branch" | "tag");
    let mut names = Vec::new();
    let mut it = args.iter().copied();
    while let Some(a) = it.next() {
        match (sub, a) {
            ("checkout", "-b" | "-B") | ("switch", "-c" | "-C" | "--create" | "--force-create") => makes = true,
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
        (true, Some(name), start, None) => Some((name, start)),
        _ => None,
    }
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
    /// Remotes fetched from, for a later `FETCH_HEAD`.
    fetches: Vec<String>,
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
            let mut words = words.into_iter();
            let from = words.next().unwrap_or_default();
            let refs: Vec<String> = words.collect();
            // A plain fetch moves remote-tracking refs only.
            if sub == "fetch" && !refs.iter().any(|r| r.contains(':')) {
                before.fetched = true;
                self.fetches.push(from);
            } else if from == "." {
                // Local branches, by the source of each refspec.
                before.names.extend(refs.iter().map(|r| r.trim_start_matches('+').split(':').next().unwrap_or(r).to_string()));
            } else {
                before.pulls.push(from);
            }
            return;
        }
        if keeps_branches(sub, args) {
            before.fetched |= sub == "remote" && args.first() == Some(&"update");
            return;
        }
        before.unread |= sub == "am" || fed;
        if let Some((name, start)) = made_branch(sub, args) {
            before.names.extend(start);
            before.made.push(name);
            return;
        }
        let mut named = false;
        for a in args {
            let name = if a.starts_with('-') { a.split_once('=').map_or("", |(_, v)| v) } else { a };
            named |= !name.is_empty();
            if name == "FETCH_HEAD" && !self.fetches.is_empty() {
                before.pulls.append(&mut self.fetches);
            } else if !name.is_empty() {
                before.names.push(name.to_string());
            }
        }
        before.moves |= !named || args.contains(&"-") || !MOVES_TO_NAMED.contains(&sub);
    }
}

/// Whether `xargs` or `parallel`, among the words before a command, gives it
/// arguments the text doesn't show.
fn fed(lead: &[&str]) -> bool {
    lead.iter().any(|t| is_bin(t, "xargs") || is_bin(t, "parallel"))
}

/// One simple command of a shell line, its words as the command gets them.
struct Part {
    words: Vec<String>,
    /// `false` for the start of a quoted text, up to its first separator:
    /// it may only be text, so it counts for what it could move and never as
    /// a commit, a push or a pull request.
    sends: bool,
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

/// The simple commands of `text`, in order, read as bash words
/// (`chat_engine::command_words`): quotes keep a separator in its word, and a
/// redirection is no argument, however it is written. A quoted text or a
/// `$(…)` may run commands of its own (`bash -c "npm test; git push"`), so
/// what it holds is read as parts before the one it is in; a message given
/// to git or gh is only text ([`text_from`]).
fn shell_parts(text: &str, sends: bool, depth: usize, out: &mut Vec<Part>) {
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
        let read = |text: &str, out: &mut Vec<Part>| {
            if deepest || !text.contains(char::is_whitespace) {
                return;
            }
            let inner = text.replace("$(", " ").replace('`', " ");
            let (head, rest) = inner.split_at(inner.find([';', '|', '&', '\n']).unwrap_or(inner.len()));
            shell_parts(head, false, depth + 1, out);
            shell_parts(rest, sends, depth + 1, out);
        };
        if let Some(i) = says {
            read(&own[i + 1..].join(" "), out);
        }
        let mut at = 0;
        for w in seg {
            let message = argument(w) && at >= text_from;
            at += usize::from(argument(w));
            let marks = w.word.split(MARK).skip(1).step_by(2).filter_map(|n| n.parse::<usize>().ok());
            for (n, body) in marks.filter_map(|n| Some((n, bodies.get(n)?))) {
                let to_git = if argument(w) { message && in_cat(&w.word, n) } else { body.alone && text_from != usize::MAX };
                if !(to_git && body.only_text) {
                    shell_parts(&body.text, sends, depth + 1, out);
                }
            }
            if !(argument(w) && (says.is_some() || message && !w.unmodeled)) {
                read(&w.word, out);
            }
        }
        out.push(Part { words: own.into_iter().map(str::to_string).collect(), sends });
    }
}

/// `text` with every mark that can hide a separator (a quote, an expansion,
/// a comment, a here-document) blanked out, so each one in it counts.
fn unquoted(text: &str) -> String {
    text.replace(['\'', '"', '`', '$', '\\', '#'], " ").replace("<<", " ")
}

/// What stands for a lifted here-document in its command: its number between
/// two of these.
const MARK: char = '\u{1}';

/// A here-document's body, lifted out of a command.
struct HereDoc {
    text: String,
    /// Nothing in it runs, and nothing else on its line gets it: it is the
    /// line's only one, bash expands nothing in it (its delimiter is quoted,
    /// or it holds no expansion) and no pipe follows.
    only_text: bool,
    /// The line it opens on is one command.
    alone: bool,
}

/// Whether `word` holds here-document `n` as `$(cat <<…)`, the way to write a
/// long message.
fn in_cat(word: &str, n: usize) -> bool {
    let before = word.find(&format!("{MARK}{n}{MARK}")).map_or("", |i| &word[..i]);
    before.rfind("<<").is_some_and(|i| before[..i].trim_end().ends_with("$(cat"))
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
    let mut i = 0;
    while let Some(line) = lines.get(i) {
        out.push(line.to_string());
        i += 1;
        let only = line.matches("<<").count() == 1;
        let separates = |s: &str| s.contains([';', '|', '&']);
        let alone = !separates(line);
        for c in OPENS.captures_iter(line) {
            let Some(delimiter) = (1..5).find_map(|n| c.get(n)) else { continue };
            // `"… <<EOF"`: in quotes, it opens nothing.
            if c.get(4).is_some() && line[delimiter.end()..].starts_with(['"', '\'']) {
                continue;
            }
            let ends = at.get(delimiter.as_str()).map(Vec::as_slice).unwrap_or_default();
            let end = ends.get(ends.partition_point(|&e| e < i)).copied();
            let body = lines[i..end.unwrap_or(lines.len())].join("\n");
            out.push(format!("{MARK}{}{MARK}", bodies.len()));
            bodies.push(HereDoc {
                only_text: only && end.is_some() && (c.get(4).is_none() || !filled_in(&body)) && !separates(&line[delimiter.end()..]),
                alone,
                // One that never ends may not be one: every separator counts.
                text: if end.is_some() { body } else { unquoted(&body) },
            });
            out.extend(end.map(|e| lines[e].to_string()));
            i = end.map_or(lines.len(), |e| e + 1);
        }
    }
    (out.join("\n"), bodies)
}

/// The [`ShellPlan`] of `command`, or `None` when it neither commits, pushes
/// nor opens a pull request. Continued lines are joined first
/// (`chat_engine::bash_joined`), then each simple command is read on its own
/// ([`shell_parts`]); a `git add` in any of them makes a commit cover
/// uncommitted changes, and what the ones before the last push, commit or
/// pull request can change is kept with them ([`Before`]; in a loop or a
/// function, what any of them can). A heuristic over the text, not a shell parser: it errs
/// towards scanning.
pub fn shell_plan(command: &str) -> Option<ShellPlan> {
    let joined = crate::chat_engine::bash_joined(command);
    let text = joined.as_deref().unwrap_or(command);
    let mut parts = Vec::new();
    shell_parts(text, true, 0, &mut parts);
    // What is left is in single quotes, for another shell to join, or where
    // the join can't be followed: it is read joined as well.
    if text.contains("\\\n") {
        shell_parts(&text.replace("\\\n", ""), true, 0, &mut parts);
    }
    let parts: Vec<(Vec<&str>, bool)> = parts.iter().map(|p| (p.words.iter().map(String::as_str).collect(), p.sends)).collect();
    let mut plan = ShellPlan::default();
    let (mut commits, mut stages) = (false, false);
    let mut last = None;
    for (n, (tokens, sends)) in parts.iter().enumerate() {
        if let Some(gi) = tokens.iter().position(|t| is_bin(t, "git")) {
            let rest = &tokens[gi + 1..];
            match git_subcommand(rest) {
                Some(("add" | "stage", _)) => stages = true,
                Some(("commit", si)) if *sends => {
                    commits = true;
                    last = Some(n);
                    stages |= rest[si + 1..].iter().any(|t| {
                        *t == "--all" || (t.starts_with('-') && !t.starts_with("--") && t.contains('a'))
                    });
                }
                Some(("push", si)) if *sends => {
                    let targets = push_targets(&rest[si + 1..], fed(&tokens[..gi]));
                    plan.push |= targets.iter().all(|t| t.remote.is_empty());
                    plan.push_to.extend(targets);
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
            Some(true) => parts.push(uncommitted_files(at)?),
            Some(false) => parts.push(staged_files(at)?),
            None => {}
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
