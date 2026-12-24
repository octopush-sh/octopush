//! Run-mode usage from Claude Code's own OpenTelemetry events (#1304): a
//! receiver for OTLP/HTTP JSON logs that listens on loopback only.
//!
//! Claude Code documents an OpenTelemetry export
//! (code.claude.com/docs/en/monitoring-usage): with
//! `CLAUDE_CODE_ENABLE_TELEMETRY=1` and an OTLP logs exporter, it sends a
//! `claude_code.api_request` event for every API request, carrying the
//! model, the token counts by class (input, output, cache reads, cache
//! writes and their 1-hour share), `speed` and the API `request_id`. This
//! module is the receiving end and nothing more: [`Receiver`] listens,
//! [`check_head`] decides which requests get in, [`read_body`] reads one and
//! [`parse_logs`] picks the usage out of it. Starting it, what a Run
//! terminal is given to reach it and how a [`UsageEvent`] becomes a ledger
//! row belong to the caller.
//!
//! What gets in, and nothing else:
//! - A TCP connection to `127.0.0.1`, the only address it binds, from a
//!   loopback peer.
//! - `POST /v1/logs` over HTTP/1.0 or 1.1 with a `Host` naming this server
//!   (`127.0.0.1:<port>` or `localhost:<port>`, so a page can't reach it
//!   through a name that resolves here), no `Origin` (a browser page sends
//!   one), a Run terminal's id in [`TERMINAL_HEADER`] and that terminal's own
//!   token in [`TOKEN_HEADER`] ([`Receiver::token_for`]: a keyed hash of the
//!   id under the receiver's random secret, compared in constant time),
//!   `Content-Type: application/json` and no content coding. A request
//!   without its terminal's token is answered 401 before its method, path or
//!   body is looked at. A terminal's token says nothing about another's, so
//!   one terminal can't book usage as another.
//! - A body of at most [`MAX_BODY`] bytes, sized by `Content-Length` or sent
//!   chunked, never both.
//! - One request per connection, at most [`MAX_CONNECTIONS`] at once, each
//!   read whole within [`REQUEST_DEADLINE`].
//!
//! What is read: `api_request` records only, and from each only the model,
//! its provider-neutral name (`canonical_model`, Claude Code 2.1.345 and
//! later; optional), the token counts, `speed` (fast mode is priced apart), `request_id` (the
//! key the transcript ingester books the same request under, so the two
//! can never count it twice), `client_request_id` (Claude Code's own id for
//! the try, there when a reply broke before its headers brought a
//! `request_id`, #1735), `request_status` (whether the reply ended early, so
//! its output count may be an estimate), `session.id` and the record's
//! time. The terminal is the one the request's headers authenticated, never
//! one the payload names. Every other record (prompt, tool and error events) and
//! every other attribute (account, organisation, e-mail, Claude Code's own
//! cost estimate) is dropped: never kept, never logged. Nothing about a
//! request, its headers, its body, a token or the secret is written to the
//! log.
//!
//! Std, serde_json, chrono, uuid and sha2 (the secret guard's HMAC) only: no
//! new dependency.

use serde_json::Value;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The one path served: OTLP/HTTP's logs path.
pub const LOGS_PATH: &str = "/v1/logs";
/// The header that carries a terminal's token (lower case, as compared).
pub const TOKEN_HEADER: &str = "x-octopush-token";
/// The header that names the Run terminal a Claude Code process runs in.
pub const TERMINAL_HEADER: &str = "x-octopush-terminal";
/// The most a request's head may hold.
pub const MAX_HEAD: usize = 16 * 1024;
/// The most a request's body may hold. Claude Code exports in batches every
/// few seconds; a batch over this is refused (413) and its requests stay
/// metered by the transcripts.
pub const MAX_BODY: usize = 4 * 1024 * 1024;
/// Connections served at once; past it a new one is closed unanswered.
pub const MAX_CONNECTIONS: usize = 8;
/// How long a connection has to send its whole request.
pub const REQUEST_DEADLINE: Duration = Duration::from_secs(15);
/// The most one token count may be: far above any request, low enough that
/// no sum of counts overflows the ledger.
pub const MAX_TOKENS: u64 = 100_000_000;
/// How long one read may block (within [`REQUEST_DEADLINE`]).
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a write may block.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
/// The most a chunk-size line of a chunked body may hold.
const MAX_LINE: usize = 1024;
/// The most a request id, session id or terminal id may hold.
const MAX_ID_LEN: usize = 128;
/// The most a model id may hold.
const MAX_MODEL_LEN: usize = 200;

/// One API request's usage, as a `claude_code.api_request` event reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UsageEvent {
    /// The Run terminal the request authenticated as ([`TERMINAL_HEADER`]).
    /// [`parse_logs`] leaves it `None`: a payload never names a terminal.
    pub terminal_id: Option<String>,
    /// Claude Code's session id (`session.id`, the transcript file's stem).
    pub session_id: Option<String>,
    /// The API request id (`request_id`, `req_…`): there when the reply's
    /// headers carried one. Each try of a retried request has its own.
    pub request_id: Option<String>,
    /// Claude Code's own id for the try (`client_request_id`, the UUID it
    /// sends as `x-client-request-id`): there even when the reply broke
    /// before its headers arrived. `None` beside a `request_id` in another
    /// shape than ids have, so it can't stand in for the id the transcript
    /// may know the request by.
    pub client_request_id: Option<String>,
    /// `request_status` says the reply ended early (`cancelled`: Claude Code
    /// stopped reading it; `failed`: its stream broke), so `output_tokens`
    /// may be Claude Code's estimate.
    pub ended_early: bool,
    /// When the request was made (RFC3339 UTC), from `event.timestamp` or
    /// the record's `timeUnixNano`; `None` when neither reads.
    pub ts_utc: Option<String>,
    /// The model as Claude Code was given it (a gateway alias, a Bedrock id).
    pub model: String,
    /// `canonical_model`: the same model named the same way on every
    /// provider (`claude-sonnet-5-5` for `gateway/claude-sonnet-5-5`). Any id
    /// that holds a Claude name gets that name; one Claude Code can't place
    /// comes back unchanged. `None` before 2.1.345.
    pub canonical_model: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    /// Every cache write, whatever its lifetime.
    pub cache_creation_tokens: u64,
    /// The part of `cache_creation_tokens` written with a 1-hour lifetime.
    pub cache_creation_1h_tokens: u64,
    /// `speed` (`"fast"` or `"normal"`), when reported.
    pub speed: Option<String>,
}

/// A body that isn't an OTLP logs document: not JSON, not an object, or a
/// `resourceLogs` that isn't a list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Malformed;

/// How a request's body is sized.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framing {
    /// `Content-Length` bytes.
    Length(usize),
    /// `Transfer-Encoding: chunked`.
    Chunked,
}

/// A request head that passed [`check_head`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Head {
    pub framing: Framing,
    /// The client waits for `100 Continue` before it sends the body.
    pub expect_continue: bool,
    /// The Run terminal the request authenticated as.
    pub terminal_id: String,
}

/// A fresh random secret: two v4 UUIDs (244 random bits).
pub fn new_secret() -> [u8; 32] {
    let mut secret = [0u8; 32];
    secret[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    secret[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    secret
}

/// The token of Run terminal `terminal_id` under `secret`: the hex
/// HMAC-SHA256 of the id, 64 characters. `None` for an id in another shape
/// than terminal ids have. Pure.
pub fn terminal_token(secret: &[u8; 32], terminal_id: &str) -> Option<String> {
    if !valid_id(terminal_id) {
        return None;
    }
    let mac = crate::secret_scan::hmac_sha256(secret, terminal_id.as_bytes());
    Some(mac.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `given` is `expected`, in time that depends only on `expected`'s
/// length. An empty `expected` matches nothing. Pure.
pub fn same_token(given: &[u8], expected: &[u8]) -> bool {
    let mut diff = given.len() ^ expected.len();
    for (i, e) in expected.iter().enumerate() {
        let g = given.get(i).copied().unwrap_or(0);
        diff |= usize::from(g ^ *e);
    }
    diff == 0 && !expected.is_empty()
}

/// A character allowed in a header name (RFC 9110 `tchar`).
fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
}

/// Headers that decide who gets in or how the body is read: each may be
/// sent once at most.
const SINGLE_HEADERS: [&str; 9] = [
    "host",
    "origin",
    TOKEN_HEADER,
    TERMINAL_HEADER,
    "content-type",
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "expect",
];

/// Check a request's head (up to, not including, the blank line) against
/// this receiver on `port`, where `token_for` gives a terminal's token: the
/// [`Head`] to read the body by, or the status the request gets instead. In
/// order: a malformed head 400, another `Host` 421, an `Origin` 403, no
/// terminal, one in another shape, or a token that isn't that terminal's
/// 401, a method other than `POST` 405, another path 404, a body that isn't
/// plain JSON 415, an unsized body 411, an oversized one 413, an unknown
/// transfer coding 501. Pure.
pub fn check_head(head: &str, port: u16, token_for: impl Fn(&str) -> Option<String>) -> Result<Head, u16> {
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (Some(method), Some(target), Some(version), None) = (first.next(), first.next(), first.next(), first.next()) else {
        return Err(400);
    };
    if !matches!(version, "HTTP/1.1" | "HTTP/1.0") || target.is_empty() {
        return Err(400);
    }
    let mut headers: Vec<(String, &str)> = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else { return Err(400) };
        if name.is_empty() || !name.bytes().all(is_token_char) {
            return Err(400);
        }
        headers.push((name.to_ascii_lowercase(), value.trim_matches(|c: char| c == ' ' || c == '\t')));
    }
    for name in SINGLE_HEADERS {
        if headers.iter().filter(|(n, _)| n.as_str() == name).count() > 1 {
            return Err(400);
        }
    }
    let get = |name: &str| headers.iter().find(|(n, _)| n.as_str() == name).map(|(_, v)| *v);
    let ours = |h: &str| h.eq_ignore_ascii_case(&format!("127.0.0.1:{port}")) || h.eq_ignore_ascii_case(&format!("localhost:{port}"));
    if !get("host").is_some_and(ours) {
        return Err(421);
    }
    if get("origin").is_some() {
        return Err(403);
    }
    let terminal = get(TERMINAL_HEADER).filter(|t| valid_id(t));
    let expected = terminal.and_then(&token_for);
    let authorised = match (expected, get(TOKEN_HEADER)) {
        (Some(want), Some(given)) => same_token(given.as_bytes(), want.as_bytes()),
        _ => false,
    };
    let Some(terminal) = terminal.filter(|_| authorised) else { return Err(401) };
    if method != "POST" {
        return Err(405);
    }
    if target != LOGS_PATH {
        return Err(404);
    }
    let media = get("content-type").and_then(|v| v.split(';').next()).map(str::trim);
    if !media.is_some_and(|m| m.eq_ignore_ascii_case("application/json")) {
        return Err(415);
    }
    if get("content-encoding").is_some_and(|e| !e.eq_ignore_ascii_case("identity")) {
        return Err(415);
    }
    let framing = match (get("transfer-encoding"), get("content-length")) {
        (Some(_), Some(_)) => return Err(400),
        (Some(te), None) if te.eq_ignore_ascii_case("chunked") => Framing::Chunked,
        (Some(_), None) => return Err(501),
        (None, Some(len)) => {
            if len.is_empty() || !len.bytes().all(|b| b.is_ascii_digit()) {
                return Err(400);
            }
            match len.parse::<usize>() {
                Ok(n) if n <= MAX_BODY => Framing::Length(n),
                _ => return Err(413),
            }
        }
        (None, None) => return Err(411),
    };
    let expect_continue = get("expect").is_some_and(|e| e.eq_ignore_ascii_case("100-continue"));
    Ok(Head { framing, expect_continue, terminal_id: terminal.to_string() })
}

/// One CRLF-ended line of at most `cap` bytes, without its CRLF; 400 when
/// the line is longer, cut short or not UTF-8.
fn read_line(r: &mut impl BufRead, cap: usize) -> Result<String, u16> {
    let mut line = Vec::new();
    let limit = u64::try_from(cap).unwrap_or(u64::MAX).saturating_add(2);
    let n = r.by_ref().take(limit).read_until(b'\n', &mut line).map_err(|_| 400u16)?;
    if n == 0 || !line.ends_with(b"\r\n") {
        return Err(400);
    }
    line.truncate(line.len() - 2);
    String::from_utf8(line).map_err(|_| 400)
}

/// Read a request's head, up to and including the blank line that ends it,
/// leaving the body in `r`. The head comes back with each line ended by
/// CRLF and without the blank line. 431 past [`MAX_HEAD`].
pub fn read_head(r: &mut impl BufRead) -> Result<String, u16> {
    let mut head = String::new();
    loop {
        let line = read_line(r, MAX_HEAD)?;
        if line.is_empty() {
            return if head.is_empty() { Err(400) } else { Ok(head) };
        }
        head.push_str(&line);
        head.push_str("\r\n");
        if head.len() > MAX_HEAD {
            return Err(431);
        }
    }
}

/// Read a body framed as `framing` from `r`: 400 when it is cut short or
/// malformed, 413 past [`MAX_BODY`], 431 when a chunked body's trailers run
/// past [`MAX_HEAD`]. A chunked body's extensions and trailers are skipped.
pub fn read_body(r: &mut impl BufRead, framing: Framing) -> Result<Vec<u8>, u16> {
    match framing {
        Framing::Length(n) => {
            if n > MAX_BODY {
                return Err(413);
            }
            let mut body = vec![0u8; n];
            r.read_exact(&mut body).map_err(|_| 400u16)?;
            Ok(body)
        }
        Framing::Chunked => {
            let mut body = Vec::new();
            loop {
                let line = read_line(r, MAX_LINE)?;
                let size = line.split(';').next().unwrap_or("").trim();
                if size.is_empty() || size.len() > 8 || !size.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(400);
                }
                let size = usize::from_str_radix(size, 16).map_err(|_| 400u16)?;
                if size == 0 {
                    break;
                }
                if body.len().saturating_add(size) > MAX_BODY {
                    return Err(413);
                }
                let start = body.len();
                body.resize(start + size, 0);
                r.read_exact(&mut body[start..]).map_err(|_| 400u16)?;
                if !read_line(r, 0)?.is_empty() {
                    return Err(400);
                }
            }
            let mut trailers = 0usize;
            loop {
                let line = read_line(r, MAX_HEAD)?;
                if line.is_empty() {
                    return Ok(body);
                }
                trailers += line.len() + 2;
                if trailers > MAX_HEAD {
                    return Err(431);
                }
            }
        }
    }
}

/// An attribute's `value` in an OTLP `KeyValue` list; the first wins when a
/// key repeats.
fn attr<'a>(attrs: &'a [Value], key: &str) -> Option<&'a Value> {
    attrs
        .iter()
        .find(|a| a.get("key").and_then(Value::as_str) == Some(key))
        .and_then(|a| a.get("value"))
}

/// An `AnyValue`'s string.
fn text(v: &Value) -> Option<&str> {
    v.get("stringValue").and_then(Value::as_str)
}

/// The trimmed, non-empty string of attribute `key` in `attrs`.
fn own_text<'a>(attrs: &'a [Value], key: &str) -> Option<&'a str> {
    attr(attrs, key).and_then(text).map(str::trim).filter(|s| !s.is_empty())
}

/// An `AnyValue` as a token count: an `intValue` (a JSON number, or a
/// decimal string as OTLP/JSON writes 64-bit integers), a decimal
/// `stringValue`, or a whole `doubleValue`. `None` for anything else,
/// negative, fractional or above [`MAX_TOKENS`].
fn count(v: &Value) -> Option<u64> {
    let n = if let Some(i) = v.get("intValue") {
        match i {
            Value::String(s) => s.trim().parse::<u64>().ok()?,
            Value::Number(n) => n.as_u64()?,
            _ => return None,
        }
    } else if let Some(s) = v.get("stringValue").and_then(Value::as_str) {
        s.trim().parse::<u64>().ok()?
    } else {
        let d = v.get("doubleValue").and_then(Value::as_f64)?;
        if !(0.0..=MAX_TOKENS as f64).contains(&d) || d.fract() != 0.0 {
            return None;
        }
        d as u64
    };
    (n <= MAX_TOKENS).then_some(n)
}

/// An id in the shape request, session and terminal ids have: 1 to
/// [`MAX_ID_LEN`] ASCII letters, digits, `-`, `_` or `.`.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_LEN && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// A model id worth booking: printable, not empty, not too long, and not a
/// `<synthetic>` placeholder (an interrupted turn bills nothing).
fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= MAX_MODEL_LEN && !m.starts_with('<') && !m.chars().any(char::is_control)
}

/// A record's time: `event.timestamp` (ISO 8601) or else `timeUnixNano`,
/// as RFC3339 UTC.
fn record_time(record: &Value, attrs: &[Value]) -> Option<String> {
    if let Some(t) = attr(attrs, "event.timestamp").and_then(text) {
        if let Ok(d) = chrono::DateTime::parse_from_rfc3339(t.trim()) {
            return Some(d.with_timezone(&chrono::Utc).to_rfc3339());
        }
    }
    let nanos = match record.get("timeUnixNano")? {
        Value::String(s) => s.trim().parse::<u64>().ok()?,
        Value::Number(n) => n.as_u64()?,
        _ => return None,
    };
    if nanos == 0 {
        return None;
    }
    let secs = i64::try_from(nanos / 1_000_000_000).ok()?;
    let sub = u32::try_from(nanos % 1_000_000_000).ok()?;
    chrono::DateTime::from_timestamp(secs, sub).map(|d| d.to_rfc3339())
}

/// The usage one log record reports, if it is an `api_request` event with a
/// model and at least one token. It may carry neither id: the caller decides
/// what it can be booked under. `resource` is its resource's attributes,
/// read for `session.id` when the record itself doesn't carry it.
fn usage_of(record: &Value, resource: &[Value]) -> Option<UsageEvent> {
    let attrs = record.get("attributes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let name = attr(attrs, "event.name").and_then(text);
    let body = record.get("body").and_then(text);
    let is_usage = match name {
        Some(n) => n == "api_request" || n == "claude_code.api_request",
        None => body == Some("claude_code.api_request"),
    };
    if !is_usage {
        return None;
    }
    let model = attr(attrs, "model").and_then(text).map(str::trim).filter(|m| valid_model(m))?.to_string();
    // Optional: one that doesn't read is left out, never a reason to drop.
    let canonical_model = attr(attrs, "canonical_model")
        .and_then(text)
        .map(str::trim)
        .filter(|m| valid_model(m))
        .map(str::to_string);
    let raw_request_id = own_text(attrs, "request_id");
    let request_id = raw_request_id.filter(|r| valid_id(r)).map(str::to_string);
    // A request id in another shape: the transcript may book the request
    // under it, so no other key may stand in for it.
    let client_request_id = match raw_request_id {
        Some(r) if !valid_id(r) => None,
        _ => own_text(attrs, "client_request_id").filter(|c| valid_id(c)).map(str::to_string),
    };
    let ended_early =
        own_text(attrs, "request_status").is_some_and(|s| s.eq_ignore_ascii_case("cancelled") || s.eq_ignore_ascii_case("failed"));
    // Absent counts are zero; a count that is present but doesn't read
    // drops the event rather than booking a guess.
    let tokens = |key: &str| -> Option<u64> {
        match attr(attrs, key) {
            None => Some(0),
            Some(v) => count(v),
        }
    };
    let input_tokens = tokens("input_tokens")?;
    let output_tokens = tokens("output_tokens")?;
    let cache_read_tokens = tokens("cache_read_tokens")?;
    let cache_5m = tokens("cache_creation_5m_tokens")?;
    let cache_1h = tokens("cache_creation_1h_tokens")?;
    let cache_creation_tokens = match attr(attrs, "cache_creation_tokens") {
        Some(v) => count(v)?,
        None => cache_5m + cache_1h,
    };
    if input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens == 0 {
        return None;
    }
    let speed = attr(attrs, "speed")
        .and_then(text)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 16 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .map(str::to_string);
    let id_of = |key: &str| {
        attr(attrs, key)
            .or_else(|| attr(resource, key))
            .and_then(text)
            .map(str::trim)
            .filter(|s| valid_id(s))
            .map(str::to_string)
    };
    Some(UsageEvent {
        terminal_id: None,
        session_id: id_of("session.id"),
        request_id,
        client_request_id,
        ended_early,
        ts_utc: record_time(record, attrs),
        model,
        canonical_model,
        input_tokens,
        output_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        cache_creation_1h_tokens: cache_1h.min(cache_creation_tokens),
        speed,
    })
}

/// The usage in an OTLP/JSON `ExportLogsServiceRequest`: one
/// [`UsageEvent`] per `api_request` record with usage, in order, each try of
/// a retried request its own (an event with neither id included: the
/// caller tallies it rather than books it).
/// Every other record is skipped. [`Malformed`] when the body isn't a JSON
/// object or its `resourceLogs` isn't a list; a body with no `resourceLogs`
/// holds nothing. Pure.
pub fn parse_logs(body: &[u8]) -> Result<Vec<UsageEvent>, Malformed> {
    let doc: Value = serde_json::from_slice(body).map_err(|_| Malformed)?;
    let root = doc.as_object().ok_or(Malformed)?;
    let mut out = Vec::new();
    let Some(resource_logs) = root.get("resourceLogs") else { return Ok(out) };
    for rl in resource_logs.as_array().ok_or(Malformed)? {
        let resource = rl
            .get("resource")
            .and_then(|r| r.get("attributes"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let scopes = rl.get("scopeLogs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        for scope in scopes {
            let records = scope.get("logRecords").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            out.extend(records.iter().filter_map(|r| usage_of(r, resource)));
        }
    }
    Ok(out)
}

fn reason(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        421 => "Misdirected Request",
        431 => "Request Header Fields Too Large",
        501 => "Not Implemented",
        _ => "Error",
    }
}

/// Answer `status` and close: 200 with the empty JSON object OTLP reads as
/// "every record accepted", any other status with no body. 4xx statuses
/// are ones an OTLP exporter doesn't retry.
fn respond(w: &mut impl Write, status: u16) -> io::Result<()> {
    let (content_type, body) = if status == 200 { ("application/json", "{}") } else { ("text/plain; charset=utf-8", "") };
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
        reason(status),
        body.len()
    );
    if status == 405 {
        head.push_str("Allow: POST\r\n");
    }
    head.push_str("\r\n");
    head.push_str(body);
    w.write_all(head.as_bytes())?;
    w.flush()
}

/// What the receiver hands the usage it reads to.
pub type Sink = Arc<dyn Fn(Vec<UsageEvent>) + Send + Sync>;

/// A reader that fails once its deadline has passed, so a client that sends
/// a byte at a time can't hold a connection past [`REQUEST_DEADLINE`].
struct Deadline<R> {
    inner: R,
    until: Instant,
}

impl<R: Read> Read for Deadline<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if Instant::now() >= self.until {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "request deadline passed"));
        }
        self.inner.read(buf)
    }
}

/// Answer one connection: one request, then close. The sink gets the usage,
/// each event naming the terminal the request authenticated as, after the
/// client has its answer.
fn handle(stream: TcpStream, port: u16, secret: &[u8; 32], sink: &Sink) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(READ_TIMEOUT))?;
    stream.set_write_timeout(Some(WRITE_TIMEOUT))?;
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(Deadline { inner: stream, until: Instant::now() + REQUEST_DEADLINE });
    let head = match read_head(&mut reader) {
        Ok(h) => h,
        Err(status) => return respond(&mut writer, status),
    };
    let checked = match check_head(&head, port, |t| terminal_token(secret, t)) {
        Ok(h) => h,
        Err(status) => return respond(&mut writer, status),
    };
    if checked.expect_continue {
        writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
        writer.flush()?;
    }
    let body = match read_body(&mut reader, checked.framing) {
        Ok(b) => b,
        Err(status) => return respond(&mut writer, status),
    };
    let mut events = match parse_logs(&body) {
        Ok(e) => e,
        Err(Malformed) => return respond(&mut writer, 400),
    };
    for e in &mut events {
        e.terminal_id = Some(checked.terminal_id.clone());
    }
    drop(body);
    respond(&mut writer, 200)?;
    if !events.is_empty() {
        (**sink)(events);
    }
    Ok(())
}

/// Holds one of the [`MAX_CONNECTIONS`] slots until dropped.
struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Accept connections until `stop`, each on a thread of its own.
fn accept_loop(listener: TcpListener, port: u16, secret: Arc<[u8; 32]>, sink: Sink, stop: Arc<AtomicBool>) {
    let live = Arc::new(AtomicUsize::new(0));
    for conn in listener.incoming() {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let Ok(stream) = conn else {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        };
        let loopback = stream.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false);
        if !loopback || live.load(Ordering::SeqCst) >= MAX_CONNECTIONS {
            continue;
        }
        live.fetch_add(1, Ordering::SeqCst);
        let slot = Slot(Arc::clone(&live));
        let (secret, sink) = (Arc::clone(&secret), Arc::clone(&sink));
        // A thread that can't be spawned drops its closure, and the slot with it.
        let _ = std::thread::Builder::new().name("octopush-otel-conn".into()).spawn(move || {
            let _slot = slot;
            let _ = handle(stream, port, &secret, &sink);
        });
    }
}

/// A running receiver. Dropping it stops it and frees its port.
pub struct Receiver {
    port: u16,
    secret: Arc<[u8; 32]>,
    stop: Arc<AtomicBool>,
}

// By hand, so the secret never reaches a log through `{:?}`.
impl std::fmt::Debug for Receiver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Receiver").field("port", &self.port).finish_non_exhaustive()
    }
}

impl Receiver {
    /// Listen on `127.0.0.1`, on `preferred_port` when it is free (the port
    /// an earlier start used, so a Claude Code process still holding that
    /// address reaches this receiver and is refused for its old token rather
    /// than reaching whatever else took the port), else on a port the OS
    /// picks, with a fresh [`new_secret`]. Every booked event goes to `sink`.
    pub fn start(preferred_port: Option<u16>, sink: Sink) -> io::Result<Self> {
        let preferred = preferred_port
            .filter(|p| *p != 0)
            .and_then(|p| TcpListener::bind((Ipv4Addr::LOCALHOST, p)).ok());
        let listener = match preferred {
            Some(l) => l,
            None => TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?,
        };
        let port = listener.local_addr()?.port();
        let secret = Arc::new(new_secret());
        let stop = Arc::new(AtomicBool::new(false));
        let (thread_secret, thread_stop) = (Arc::clone(&secret), Arc::clone(&stop));
        std::thread::Builder::new()
            .name("octopush-otel-receiver".into())
            .spawn(move || accept_loop(listener, port, thread_secret, sink, thread_stop))?;
        Ok(Self { port, secret, stop })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// The token a request from Run terminal `terminal_id` must carry in
    /// [`TOKEN_HEADER`], beside the id in [`TERMINAL_HEADER`]; `None` for an
    /// id in another shape. Secret: never log it.
    pub fn token_for(&self, terminal_id: &str) -> Option<String> {
        terminal_token(&self.secret, terminal_id)
    }

    /// The full logs URL, for `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`.
    pub fn endpoint(&self) -> String {
        format!("http://127.0.0.1:{}{LOGS_PATH}", self.port)
    }

    /// Stop accepting and free the port. Idempotent.
    pub fn stop(&self) {
        if !self.stop.swap(true, Ordering::SeqCst) {
            // The accept loop blocks: one connection wakes it to see the flag.
            let at = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
            let _ = TcpStream::connect_timeout(&at, Duration::from_millis(250));
        }
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::Mutex;

    /// A synthetic export in the documented shape (see the fixture's README).
    const FIXTURE: &str = include_str!("../tests/fixtures/claude-code/2.1.332/otel/logs-api-request.json");
    const SECRET: [u8; 32] = [7u8; 32];

    /// Terminal `t`'s token under the tests' secret.
    fn tok(t: &str) -> String {
        terminal_token(&SECRET, t).unwrap()
    }

    fn head(lines: &[&str]) -> String {
        let mut h = String::new();
        for l in lines {
            h.push_str(l);
            h.push_str("\r\n");
        }
        h
    }

    fn good(extra: &[&str]) -> Vec<String> {
        let mut lines = vec![
            "POST /v1/logs HTTP/1.1".to_string(),
            "Host: 127.0.0.1:4318".to_string(),
            "X-Octopush-Terminal: term-1".to_string(),
            format!("X-Octopush-Token: {}", tok("term-1")),
            "Content-Type: application/json".to_string(),
        ];
        lines.extend(extra.iter().map(|s| s.to_string()));
        lines
    }

    fn check(lines: &[String]) -> Result<Head, u16> {
        let refs: Vec<&str> = lines.iter().map(String::as_str).collect();
        check_head(&head(&refs), 4318, |t| terminal_token(&SECRET, t))
    }

    fn head_of(framing: Framing, expect_continue: bool) -> Result<Head, u16> {
        Ok(Head { framing, expect_continue, terminal_id: "term-1".into() })
    }

    fn without(lines: Vec<String>, prefix: &str) -> Vec<String> {
        lines.into_iter().filter(|l| !l.to_ascii_lowercase().starts_with(prefix)).collect()
    }

    #[test]
    fn a_terminals_token_is_long_hex_keyed_by_the_secret_and_compared_whole() {
        let (a, b) = (tok("term-1"), tok("term-2"));
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b, "each terminal has its own token");
        assert_eq!(a, tok("term-1"), "the same secret and id give the same token");
        assert_ne!(terminal_token(&new_secret(), "term-1").unwrap(), a, "every start draws its own secret");
        assert_ne!(new_secret(), new_secret());
        let long = "t".repeat(129);
        for odd in ["", "a b", "term/1", "t,x-octopush-terminal=t2", long.as_str()] {
            assert_eq!(terminal_token(&SECRET, odd), None, "{odd:?}");
        }
        assert!(same_token(a.as_bytes(), a.as_bytes()));
        assert!(!same_token(b.as_bytes(), a.as_bytes()));
        assert!(!same_token(&a.as_bytes()[..63], a.as_bytes()), "a prefix is not the token");
        assert!(!same_token(format!("{a}0").as_bytes(), a.as_bytes()), "nor is a longer value");
        assert!(!same_token(b"", a.as_bytes()));
        assert!(!same_token(b"", b""), "an empty token admits nobody");
    }

    #[test]
    fn a_well_formed_export_gets_in() {
        assert_eq!(check(&good(&["Content-Length: 12"])), head_of(Framing::Length(12), false));
        assert_eq!(check(&good(&["Transfer-Encoding: chunked", "Expect: 100-continue"])), head_of(Framing::Chunked, true));
        // Names are case-insensitive; a charset parameter is fine; localhost names it too.
        let lines = vec![
            "POST /v1/logs HTTP/1.0".to_string(),
            "host: LOCALHOST:4318".to_string(),
            "x-octopush-terminal:term-1".to_string(),
            format!("x-octopush-token:{}", tok("term-1")),
            "content-type: Application/JSON; charset=utf-8".to_string(),
            "content-encoding: identity".to_string(),
            "content-length: 0".to_string(),
        ];
        assert_eq!(check(&lines), head_of(Framing::Length(0), false));
    }

    #[test]
    fn a_request_without_the_token_is_refused_before_anything_else_is_read() {
        let no_token = without(good(&["Content-Length: 2"]), "x-octopush-token");
        assert_eq!(check(&no_token), Err(401));
        let mut wrong = no_token.clone();
        wrong.push(format!("X-Octopush-Token: {}", &tok("term-1")[..63]));
        assert_eq!(check(&wrong), Err(401));
        let mut other = no_token.clone();
        other.push(format!("X-Octopush-Token: {}", terminal_token(&new_secret(), "term-1").unwrap()));
        assert_eq!(check(&other), Err(401), "another receiver's token for the same terminal");
        // One terminal's token can't speak for another terminal.
        let mut borrowed = without(no_token.clone(), "x-octopush-terminal");
        borrowed.push("X-Octopush-Terminal: term-2".to_string());
        borrowed.push(format!("X-Octopush-Token: {}", tok("term-1")));
        assert_eq!(check(&borrowed), Err(401));
        // No terminal, or one in another shape, admits nobody.
        let unnamed = without(good(&["Content-Length: 2"]), "x-octopush-terminal");
        assert_eq!(check(&unnamed), Err(401));
        let mut odd = without(no_token.clone(), "x-octopush-terminal");
        odd.push("X-Octopush-Terminal: term 1".to_string());
        odd.push(format!("X-Octopush-Token: {}", tok("term-1")));
        assert_eq!(check(&odd), Err(401));
        // A tokenless GET, a tokenless other path: 401 too, never 405 or 404.
        let mut get = without(no_token.clone(), "post ");
        get.insert(0, "GET /v1/logs HTTP/1.1".to_string());
        assert_eq!(check(&get), Err(401));
        let mut elsewhere = without(no_token, "post ");
        elsewhere.insert(0, "POST /v1/traces HTTP/1.1".to_string());
        assert_eq!(check(&elsewhere), Err(401));
        // The token is not a query parameter.
        let mut in_query = without(good(&["Content-Length: 2"]), "x-octopush-token");
        in_query[0] = format!("POST /v1/logs?token={} HTTP/1.1", tok("term-1"));
        assert_eq!(check(&in_query), Err(401));
    }

    #[test]
    fn another_host_or_a_browser_page_is_refused() {
        let mut lines = without(good(&["Content-Length: 2"]), "host");
        assert_eq!(check(&lines), Err(421), "no Host");
        lines.push("Host: evil.example:4318".to_string());
        assert_eq!(check(&lines), Err(421), "a name that resolves here (DNS rebinding)");
        let mut other_port = without(good(&["Content-Length: 2"]), "host");
        other_port.push("Host: 127.0.0.1:9999".to_string());
        assert_eq!(check(&other_port), Err(421));
        assert_eq!(check(&good(&["Content-Length: 2", "Origin: http://127.0.0.1:4318"])), Err(403));
        assert_eq!(check(&good(&["Content-Length: 2", "Origin: null"])), Err(403));
    }

    #[test]
    fn only_a_post_of_plain_json_to_the_logs_path_is_read() {
        let mut get = without(good(&["Content-Length: 2"]), "post ");
        get.insert(0, "GET /v1/logs HTTP/1.1".to_string());
        assert_eq!(check(&get), Err(405));
        let mut options = without(good(&["Content-Length: 2"]), "post ");
        options.insert(0, "OPTIONS /v1/logs HTTP/1.1".to_string());
        assert_eq!(check(&options), Err(405));
        for path in ["/v1/traces", "/v1/metrics", "/v1/logs/", "/v1/logs?x=1", "/"] {
            let mut lines = without(good(&["Content-Length: 2"]), "post ");
            lines.insert(0, format!("POST {path} HTTP/1.1"));
            assert_eq!(check(&lines), Err(404), "{path}");
        }
        let protobuf = without(good(&["Content-Length: 2", "Content-Type: application/x-protobuf"]), "content-type: application/json");
        assert_eq!(check(&protobuf), Err(415));
        let untyped = without(good(&["Content-Length: 2"]), "content-type");
        assert_eq!(check(&untyped), Err(415));
        assert_eq!(check(&good(&["Content-Length: 2", "Content-Encoding: gzip"])), Err(415));
    }

    #[test]
    fn the_body_must_be_sized_once_and_within_the_cap() {
        assert_eq!(check(&good(&[])), Err(411));
        let at_cap = format!("Content-Length: {MAX_BODY}");
        assert_eq!(check(&good(&[at_cap.as_str()])).map(|h| h.framing), Ok(Framing::Length(MAX_BODY)));
        let over_cap = format!("Content-Length: {}", MAX_BODY + 1);
        assert_eq!(check(&good(&[over_cap.as_str()])), Err(413));
        assert_eq!(check(&good(&["Content-Length: 99999999999999999999999999"])), Err(413));
        assert_eq!(check(&good(&["Content-Length: -1"])), Err(400));
        assert_eq!(check(&good(&["Content-Length: 1e3"])), Err(400));
        assert_eq!(check(&good(&["Content-Length: 2", "Content-Length: 2"])), Err(400));
        assert_eq!(check(&good(&["Content-Length: 2", "Transfer-Encoding: chunked"])), Err(400));
        assert_eq!(check(&good(&["Transfer-Encoding: gzip, chunked"])), Err(501));
    }

    #[test]
    fn a_malformed_head_is_a_bad_request() {
        let any = |t: &str| terminal_token(&SECRET, t);
        assert_eq!(check_head("", 4318, any), Err(400));
        assert_eq!(check_head("POST /v1/logs\r\n", 4318, any), Err(400));
        assert_eq!(check_head("POST /v1/logs HTTP/2\r\n", 4318, any), Err(400));
        assert_eq!(check(&good(&["Content-Length: 2", "no colon here"])), Err(400));
        assert_eq!(check(&good(&["Content-Length: 2", "Bad Name: x"])), Err(400));
        let again = format!("X-Octopush-Token: {}", tok("term-1"));
        let doubled = good(&["Content-Length: 2", again.as_str()]);
        assert_eq!(check(&doubled), Err(400), "a header that decides entry is sent once");
        let two_terminals = good(&["Content-Length: 2", "X-Octopush-Terminal: term-1"]);
        assert_eq!(check(&two_terminals), Err(400));
        assert_eq!(check_head("POST /v1/logs HTTP/1.1\r\n", 4318, |_| None), Err(421));
    }

    #[test]
    fn the_head_is_read_to_its_blank_line_and_the_body_left_behind() {
        let raw = b"POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n{}rest";
        let mut r = Cursor::new(&raw[..]);
        assert_eq!(read_head(&mut r), Ok("POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:1\r\n".to_string()));
        assert_eq!(read_body(&mut r, Framing::Length(2)), Ok(b"{}".to_vec()));
        assert_eq!(read_head(&mut Cursor::new(&b"\r\n"[..])), Err(400));
        assert_eq!(read_head(&mut Cursor::new(&b"POST / HTTP/1.1\r\nHost: x"[..])), Err(400), "cut short");
        let huge = format!("POST / HTTP/1.1\r\n{}\r\n\r\n", "X-Pad: a\r\n".repeat(MAX_HEAD / 10 + 1).trim_end());
        assert_eq!(read_head(&mut Cursor::new(huge.as_bytes())), Err(431));
    }

    #[test]
    fn a_body_is_read_by_its_length_or_its_chunks() {
        assert_eq!(read_body(&mut Cursor::new(&b"{}"[..]), Framing::Length(2)), Ok(b"{}".to_vec()));
        assert_eq!(read_body(&mut Cursor::new(&b"{"[..]), Framing::Length(2)), Err(400), "cut short");
        assert_eq!(read_body(&mut Cursor::new(&b""[..]), Framing::Length(MAX_BODY + 1)), Err(413));
        let chunked = b"4;ext=1\r\n{\"re\r\n3\r\nsou\r\n0\r\nX-Trailer: t\r\n\r\n";
        assert_eq!(read_body(&mut Cursor::new(&chunked[..]), Framing::Chunked), Ok(b"{\"resou".to_vec()));
        let bad_size = b"zz\r\nabc\r\n0\r\n\r\n";
        assert_eq!(read_body(&mut Cursor::new(&bad_size[..]), Framing::Chunked), Err(400));
        let no_crlf = b"3\r\nabcX0\r\n\r\n";
        assert_eq!(read_body(&mut Cursor::new(&no_crlf[..]), Framing::Chunked), Err(400));
        let unended = b"3\r\nabc\r\n";
        assert_eq!(read_body(&mut Cursor::new(&unended[..]), Framing::Chunked), Err(400));
        let over = format!("{:x}\r\n", MAX_BODY + 1);
        assert_eq!(read_body(&mut Cursor::new(over.as_bytes()), Framing::Chunked), Err(413));
        let oversized_line = format!("1;{}\r\na\r\n0\r\n\r\n", "x".repeat(MAX_LINE + 1));
        assert_eq!(read_body(&mut Cursor::new(oversized_line.as_bytes()), Framing::Chunked), Err(400));
    }

    fn sample(request_id: &str) -> UsageEvent {
        UsageEvent {
            terminal_id: None,
            session_id: Some("5f0c2a8e-0000-4000-8000-000000000001".into()),
            request_id: Some(request_id.into()),
            client_request_id: None,
            ended_early: false,
            ts_utc: Some("2026-12-09T10:00:00+00:00".into()),
            model: "claude-sonnet-5".into(),
            canonical_model: None,
            input_tokens: 1200,
            output_tokens: 340,
            cache_read_tokens: 18000,
            cache_creation_tokens: 2500,
            cache_creation_1h_tokens: 2000,
            speed: Some("normal".into()),
        }
    }

    #[test]
    fn the_fixture_yields_its_api_requests_and_nothing_else() {
        let events = parse_logs(FIXTURE.as_bytes()).expect("the fixture parses");
        assert_eq!(events.len(), 3, "{events:#?}");
        assert_eq!(events[0], sample("req_011SAMPLE0000000000000001"));
        // OTLP/JSON's other integer spelling (a JSON number), a fast-mode
        // request and a time from `timeUnixNano`.
        let second = &events[1];
        assert_eq!(second.request_id.as_deref(), Some("req_011SAMPLE0000000000000002"));
        assert_eq!(second.model, "claude-opus-5");
        assert_eq!((second.input_tokens, second.output_tokens, second.cache_read_tokens), (40, 900, 30000));
        assert_eq!((second.cache_creation_tokens, second.cache_creation_1h_tokens), (0, 0));
        assert_eq!(second.speed.as_deref(), Some("fast"));
        assert_eq!(second.ts_utc.as_deref(), Some("2026-12-09T10:00:05+00:00"));
        // A model no price table knows is still booked (as unpriced, by the caller).
        assert_eq!(events[2].model, "sample-local-model");
        assert!(events.iter().all(|e| e.terminal_id.is_none()), "the terminal comes from the request, never the payload");
    }

    #[test]
    fn nothing_but_usage_is_kept_from_an_event() {
        // The fixture's records also carry an e-mail, an organisation, a cost
        // estimate, prompt and tool events: none of it can reach a UsageEvent.
        let events = parse_logs(FIXTURE.as_bytes()).unwrap();
        let shown = format!("{events:?}");
        for secret in ["sample-user@example.com", "org-sample", "0.0421", "prompt", "Bash", "git status"] {
            assert!(!shown.contains(secret), "{secret} leaked into {shown}");
        }
    }

    /// A real 2.1.358 export of a request on a gateway alias (see the
    /// fixture's README).
    const FIXTURE_358: &str = include_str!("../tests/fixtures/claude-code/2.1.358/otel/logs-api-request.json");

    #[test]
    fn a_2_1_358_request_carries_the_provider_neutral_name_beside_the_reported_one() {
        let events = parse_logs(FIXTURE_358.as_bytes()).expect("the recording parses");
        assert_eq!(events.len(), 1, "{events:#?}");
        let e = &events[0];
        assert_eq!(e.model, "gateway/claude-sonnet-5-5", "the model stays as reported");
        assert_eq!(e.canonical_model.as_deref(), Some("claude-sonnet-5-5"));
        assert_eq!((e.request_id.as_deref(), e.session_id.as_deref()), (Some("req_sample"), Some("sample-session-id")));
        assert_eq!((e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_creation_tokens), (12, 3, 0, 0));
        assert_eq!(e.speed.as_deref(), Some("normal"));
        assert_eq!(e.ts_utc.as_deref(), Some("2026-12-24T04:18:50.840+00:00"));
        // Its cost estimate, user, prompt and provider stay out.
        let shown = format!("{events:?}");
        for dropped in ["sample-user-id", "sample-prompt-id", "5.4e-05", "firstParty", "medium", "cold", "sdk"] {
            assert!(!shown.contains(dropped), "{dropped} leaked into {shown}");
        }
    }

    #[test]
    fn a_canonical_model_is_optional_and_never_drops_the_event() {
        assert_eq!(parse_one(&[])[0].canonical_model, None, "before 2.1.345");
        assert_eq!(parse_one(&[("canonical_model", s(" claude-opus-5-5 "))])[0].canonical_model.as_deref(), Some("claude-opus-5-5"));
        let long = "m".repeat(MAX_MODEL_LEN + 1);
        for odd in [s(""), s("<synthetic>"), s("bad\u{7}model"), s(&long), serde_json::json!({"intValue": 5})] {
            let got = parse_one(&[("canonical_model", odd.clone())]);
            assert_eq!(got.len(), 1, "{odd}");
            assert_eq!(got[0].canonical_model, None, "{odd}");
        }
    }

    fn one(attrs: Value) -> Value {
        serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": [{"attributes": attrs}]}]}]})
    }

    fn kv<K: AsRef<str>>(pairs: &[(K, Value)]) -> Value {
        Value::Array(pairs.iter().map(|(k, v)| serde_json::json!({"key": k.as_ref(), "value": v})).collect())
    }

    fn s(v: &str) -> Value {
        serde_json::json!({"stringValue": v})
    }

    fn base(extra: &[(&str, Value)]) -> Vec<(String, Value)> {
        let mut pairs: Vec<(String, Value)> = [
            ("event.name", s("api_request")),
            ("model", s("claude-sonnet-5")),
            ("request_id", s("req_1")),
            ("input_tokens", s("10")),
            ("output_tokens", s("5")),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
        for (k, v) in extra {
            pairs.retain(|(existing, _)| existing.as_str() != *k);
            pairs.push((k.to_string(), v.clone()));
        }
        pairs
    }

    fn parse_one(extra: &[(&str, Value)]) -> Vec<UsageEvent> {
        let body = one(kv(&base(extra))).to_string();
        parse_logs(body.as_bytes()).unwrap()
    }

    #[test]
    fn every_integer_spelling_reads_and_nothing_else_does() {
        for v in [s("10"), serde_json::json!({"intValue": "10"}), serde_json::json!({"intValue": 10}), serde_json::json!({"doubleValue": 10.0})] {
            assert_eq!(parse_one(&[("input_tokens", v.clone())])[0].input_tokens, 10, "{v}");
        }
        for v in [
            s("-3"),
            s("ten"),
            s("1.5"),
            serde_json::json!({"intValue": -3}),
            serde_json::json!({"doubleValue": 1.5}),
            serde_json::json!({"doubleValue": -1.0}),
            serde_json::json!({"boolValue": true}),
            s(&(MAX_TOKENS + 1).to_string()),
            s(&u64::MAX.to_string()),
        ] {
            assert!(parse_one(&[("input_tokens", v.clone())]).is_empty(), "a count that doesn't read drops the event: {v}");
        }
    }

    #[test]
    fn an_event_that_cant_be_booked_safely_is_skipped() {
        assert!(parse_one(&[("event.name", s("user_prompt"))]).is_empty());
        assert!(parse_one(&[("event.name", s("tool_result"))]).is_empty());
        assert!(parse_one(&[("model", s(""))]).is_empty());
        assert!(parse_one(&[("model", s("<synthetic>"))]).is_empty());
        assert!(parse_one(&[("model", s("bad\u{7}model"))]).is_empty());
        assert!(parse_one(&[("model", s(&"m".repeat(MAX_MODEL_LEN + 1)))]).is_empty());
        assert!(parse_one(&[("input_tokens", s("0")), ("output_tokens", s("0"))]).is_empty(), "nothing billed");
    }

    #[test]
    fn a_request_is_known_by_its_request_id_else_its_client_request_id_else_by_neither() {
        let client = ("client_request_id", s("0b6e1c2a-0000-4000-8000-00000000c001"));
        let both = parse_one(&[client.clone()]);
        assert_eq!(both[0].request_id.as_deref(), Some("req_1"));
        assert_eq!(both[0].client_request_id.as_deref(), Some("0b6e1c2a-0000-4000-8000-00000000c001"));
        let mut no_id = base(&[client.clone()]);
        no_id.retain(|(k, _)| k.as_str() != "request_id");
        let body = one(kv(&no_id)).to_string();
        let only_client = parse_logs(body.as_bytes()).unwrap();
        assert_eq!((only_client[0].request_id.as_deref(), only_client[0].client_request_id.as_deref()), (None, Some("0b6e1c2a-0000-4000-8000-00000000c001")));
        // An empty request id is no id; one in another shape keeps the client
        // id from standing in for it, since the transcript may know the
        // request by it.
        let empty = parse_one(&[("request_id", s("")), client.clone()]);
        assert_eq!(empty[0].client_request_id.as_deref(), Some("0b6e1c2a-0000-4000-8000-00000000c001"));
        let odd = parse_one(&[("request_id", s("req 1; DROP")), client]);
        assert_eq!((odd[0].request_id.as_deref(), odd[0].client_request_id.as_deref()), (None, None));
        let odd_client = parse_one(&[("request_id", s("")), ("client_request_id", s("a b"))]);
        assert_eq!((odd_client[0].request_id.as_deref(), odd_client[0].client_request_id.as_deref()), (None, None));
        // With neither, the event still comes through, for the caller to tally.
        let mut neither = base(&[]);
        neither.retain(|(k, _)| k.as_str() != "request_id");
        let body = one(kv(&neither)).to_string();
        let unkeyed = parse_logs(body.as_bytes()).unwrap();
        assert_eq!(unkeyed.len(), 1);
        assert_eq!((unkeyed[0].request_id.as_deref(), unkeyed[0].client_request_id.as_deref()), (None, None));
    }

    #[test]
    fn a_reply_that_ended_early_is_marked_so() {
        assert!(!parse_one(&[])[0].ended_early, "no request_status: a whole reply");
        for status in ["cancelled", "failed", " Failed "] {
            assert!(parse_one(&[("request_status", s(status))])[0].ended_early, "{status}");
        }
        for status in ["success", "completed", ""] {
            assert!(!parse_one(&[("request_status", s(status))])[0].ended_early, "{status}");
        }
    }

    /// The 2.1.349 synthetic export (see that fixture's README).
    const TRIES_FIXTURE: &str = include_str!("../tests/fixtures/claude-code/2.1.349/otel/logs-api-request-tries.json");

    #[test]
    fn the_2_1_349_export_yields_every_try_and_the_early_ended_and_unkeyed_replies() {
        let events = parse_logs(TRIES_FIXTURE.as_bytes()).expect("the fixture parses");
        assert_eq!(events.len(), 5, "{events:#?}");
        let ids: Vec<Option<&str>> = events.iter().map(|e| e.request_id.as_deref()).collect();
        assert_eq!(
            ids,
            [Some("req_011SAMPLE0000000000000011"), Some("req_011SAMPLE0000000000000012"), Some("req_011SAMPLE0000000000000013"), None, None],
            "three tries of one request, each with its own request id"
        );
        assert!(events[..2].iter().all(|e| e.ended_early), "the two broken tries");
        assert!(!events[2].ended_early, "the try that answered");
        let cancelled = &events[3];
        assert_eq!(cancelled.client_request_id.as_deref(), Some("7d1f4b9e-0000-4000-8000-00000000c004"));
        assert!(cancelled.ended_early);
        assert_eq!(cancelled.output_tokens, 12);
        assert_eq!((events[4].request_id.as_deref(), events[4].client_request_id.as_deref()), (None, None), "neither id");
        let shown = format!("{events:?}");
        for secret in ["sample-user@example.com", "org-sample", "0.0187"] {
            assert!(!shown.contains(secret), "{secret} leaked into {shown}");
        }
    }

    #[test]
    fn cache_writes_add_up_and_the_one_hour_share_never_exceeds_them() {
        let split = parse_one(&[("cache_creation_5m_tokens", s("300")), ("cache_creation_1h_tokens", s("700"))]);
        assert_eq!((split[0].cache_creation_tokens, split[0].cache_creation_1h_tokens), (1000, 700));
        let total = parse_one(&[("cache_creation_tokens", s("500")), ("cache_creation_1h_tokens", s("900"))]);
        assert_eq!((total[0].cache_creation_tokens, total[0].cache_creation_1h_tokens), (500, 500));
    }

    #[test]
    fn ids_in_another_shape_are_dropped_not_trusted() {
        let odd = parse_one(&[("session.id", s("a b")), ("speed", s("fast; x"))]);
        assert_eq!((odd[0].session_id.as_deref(), odd[0].speed.as_deref()), (None, None));
        // The record's own session wins over the resource's; a terminal the
        // payload names, anywhere, is never taken.
        let body = serde_json::json!({"resourceLogs": [{
            "resource": {"attributes": kv(&[("octopush.terminal_id", s("term-resource")), ("session.id", s("sess-r"))])},
            "scopeLogs": [{"logRecords": [{"attributes": kv(&base(&[("octopush.terminal_id", s("term-record"))]))}]}]
        }]})
        .to_string();
        let both = parse_logs(body.as_bytes()).unwrap();
        assert_eq!((both[0].terminal_id.as_deref(), both[0].session_id.as_deref()), (None, Some("sess-r")));
        let own = parse_one(&[("session.id", s("sess-own"))]);
        assert_eq!(own[0].session_id.as_deref(), Some("sess-own"));
    }

    #[test]
    fn the_event_is_known_by_its_name_or_else_its_body() {
        let mut no_name = base(&[]);
        no_name.retain(|(k, _)| k.as_str() != "event.name");
        let named_by_body = serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": [
            {"body": s("claude_code.api_request"), "attributes": kv(&no_name)},
            {"body": s("claude_code.user_prompt"), "attributes": kv(&no_name)},
            {"attributes": kv(&no_name)}
        ]}]}]})
        .to_string();
        assert_eq!(parse_logs(named_by_body.as_bytes()).unwrap().len(), 1);
        assert_eq!(parse_one(&[("event.name", s("claude_code.api_request"))]).len(), 1);
        // A name that says otherwise wins over the body.
        let contradicts = serde_json::json!({"resourceLogs": [{"scopeLogs": [{"logRecords": [
            {"body": s("claude_code.api_request"), "attributes": kv(&base(&[("event.name", s("api_error"))]))}
        ]}]}]})
        .to_string();
        assert!(parse_logs(contradicts.as_bytes()).unwrap().is_empty());
    }

    #[test]
    fn a_body_that_isnt_an_otlp_document_is_malformed() {
        assert_eq!(parse_logs(b"not json"), Err(Malformed));
        assert_eq!(parse_logs(b"[]"), Err(Malformed));
        assert_eq!(parse_logs(b"{\"resourceLogs\": {}}"), Err(Malformed));
        assert_eq!(parse_logs(b""), Err(Malformed));
        assert_eq!(parse_logs(b"{}"), Ok(Vec::new()));
        assert_eq!(parse_logs(b"{\"resourceLogs\": [{\"scopeLogs\": \"x\"}, 3]}"), Ok(Vec::new()));
        // Deep nesting stops at serde_json's recursion limit, never the stack.
        let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        assert_eq!(parse_logs(deep.as_bytes()), Err(Malformed));
    }

    fn send(port: u16, request: &[u8]) -> String {
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        s.write_all(request).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    fn post(port: u16, terminal: &str, token: &str, body: &str) -> Vec<u8> {
        format!(
            "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{TERMINAL_HEADER}: {terminal}\r\n{TOKEN_HEADER}: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    fn collecting() -> (Sink, Arc<Mutex<Vec<UsageEvent>>>) {
        let got: Arc<Mutex<Vec<UsageEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let into = Arc::clone(&got);
        let sink: Sink = Arc::new(move |events: Vec<UsageEvent>| into.lock().unwrap().extend(events));
        (sink, got)
    }

    fn wait_for(got: &Arc<Mutex<Vec<UsageEvent>>>, n: usize) -> Vec<UsageEvent> {
        for _ in 0..200 {
            if got.lock().unwrap().len() >= n {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        got.lock().unwrap().clone()
    }

    #[test]
    fn the_receiver_books_an_export_on_loopback_as_its_terminal_and_refuses_the_rest() {
        let (sink, got) = collecting();
        let rx = Receiver::start(None, sink).unwrap();
        let port = rx.port();
        let token = rx.token_for("term-1").unwrap();
        assert_eq!(rx.endpoint(), format!("http://127.0.0.1:{port}/v1/logs"));
        assert!(!format!("{rx:?}").contains(&token), "Debug never shows a token");
        assert_eq!(rx.token_for("term 1"), None);

        let ok = send(port, &post(port, "term-1", &token, FIXTURE));
        assert!(ok.starts_with("HTTP/1.1 200 OK\r\n") && ok.ends_with("\r\n\r\n{}"), "{ok}");
        let booked = wait_for(&got, 3);
        assert_eq!(booked.len(), 3);
        assert!(booked.iter().all(|e| e.terminal_id.as_deref() == Some("term-1")), "each event names the terminal it authenticated as");

        let foreign = terminal_token(&new_secret(), "term-1").unwrap();
        assert!(send(port, &post(port, "term-1", &foreign, FIXTURE)).starts_with("HTTP/1.1 401 "));
        assert!(send(port, &post(port, "term-2", &token, FIXTURE)).starts_with("HTTP/1.1 401 "), "term-1's token can't book as term-2");
        let get = send(
            port,
            format!("GET /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{TERMINAL_HEADER}: term-1\r\n{TOKEN_HEADER}: {token}\r\n\r\n").as_bytes(),
        );
        assert!(get.starts_with("HTTP/1.1 405 ") && get.contains("Allow: POST"), "{get}");
        let oversize = format!(
            "POST /v1/logs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{TERMINAL_HEADER}: term-1\r\n{TOKEN_HEADER}: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY + 1
        );
        assert!(send(port, oversize.as_bytes()).starts_with("HTTP/1.1 413 "));
        assert!(send(port, &post(port, "term-1", &token, "{not json")).starts_with("HTTP/1.1 400 "));
        let token2 = rx.token_for("term-2").unwrap();
        let chunked = format!(
            "POST /v1/logs HTTP/1.1\r\nHost: localhost:{port}\r\n{TERMINAL_HEADER}: term-2\r\n{TOKEN_HEADER}: {token2}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n{:x}\r\n{FIXTURE}\r\n0\r\n\r\n",
            FIXTURE.len()
        );
        let answered = send(port, chunked.as_bytes());
        assert!(answered.starts_with("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\n"), "{answered}");
        let all = wait_for(&got, 6);
        assert_eq!(all.len(), 6, "only the two good exports were booked");
        assert!(all[3..].iter().all(|e| e.terminal_id.as_deref() == Some("term-2")));
    }

    #[test]
    fn the_receiver_answers_on_loopback_and_stops_when_dropped() {
        let (sink, _) = collecting();
        let rx = Receiver::start(None, sink).unwrap();
        let port = rx.port();
        assert!(send(port, b"\r\n").starts_with("HTTP/1.1 400 "), "it answers on 127.0.0.1");
        drop(rx);
        let mut freed = false;
        for _ in 0..100 {
            if TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok() {
                freed = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(freed, "a dropped receiver frees its port");
    }

    #[test]
    fn a_restart_takes_the_previous_port_when_it_is_free_with_a_new_token() {
        let (sink, _) = collecting();
        let first = Receiver::start(None, Arc::clone(&sink)).unwrap();
        let (port, old_token) = (first.port(), first.token_for("term-1").unwrap());
        drop(first);
        let mut second = None;
        for _ in 0..100 {
            let rx = Receiver::start(Some(port), Arc::clone(&sink)).unwrap();
            if rx.port() == port {
                second = Some(rx);
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let second = second.expect("the freed port is taken again");
        assert_ne!(second.token_for("term-1").unwrap(), old_token);
        assert!(send(port, &post(port, "term-1", &old_token, "{}")).starts_with("HTTP/1.1 401 "), "the old token is refused");
        // A port that is taken is not waited for.
        let busy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let busy_port = busy.local_addr().unwrap().port();
        let third = Receiver::start(Some(busy_port), sink).unwrap();
        assert_ne!(third.port(), busy_port);
    }
}
