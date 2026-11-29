//! The built-in preview server (#1310): a static site in a workspace, served
//! read-only on loopback so the default browser can show it.
//!
//! - It binds `127.0.0.1` only, on a port of the workspace's block (#1219).
//! - It answers `GET` and `HEAD` only, one request per connection, and lists
//!   no folder, runs nothing and writes nothing.
//! - It serves files under its folder only, and that folder must be inside
//!   the workspace. A path with `..`, a backslash, a NUL or a segment that
//!   starts with `.` (`.git`, `.env`, `.octopush`) is refused before the disk
//!   is touched. What a path names is resolved through every link and
//!   refused when it lands outside the folder or in a hidden folder. The file
//!   it opens is opened without following a last link and checked again by
//!   the path the OS gives the open file, so a link swapped in meanwhile
//!   serves nothing.
//! - It never serves a file whose name says it holds secrets or
//!   credentials, wherever it sits: an env file, a private key or
//!   certificate (`*.pem`, `*.key`, `*.p12`, `id_*`), `.npmrc`, `.netrc`
//!   and the like, by the secret guard's names (`secret_scan`) and Talk's
//!   credential names (`talk_guard`). The site's own page could fetch it.
//! - Every response says `nosniff`, and everything but a page or a script
//!   is served under a CSP that runs nothing (`default-src 'none'; sandbox`),
//!   so an SVG or a stray file opened directly can't run code.
//! - It refuses a `Host` other than `127.0.0.1:<port>` or `localhost:<port>`,
//!   so a page elsewhere can't reach it through a name that resolves here
//!   (DNS rebinding).
//! - A page asked for with [`WINDOW_QUERY`] (the result card's window, #1321)
//!   is first read whole and checked ([`window_hazard`], #1330): one that asks
//!   the browser to go or connect anywhere on its own (a meta refresh, a
//!   preconnect, prefetch or prerender link) isn't served into the window at
//!   all. One that passes is served under [`FRAMED_CSP`]: it runs no script and loads nothing but
//!   its own folder's styles, images, fonts and media, whatever frames it.
//!
//! Std only but for the two name lists, so its confinement can be tested on its own.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

/// The most a request's head may hold.
const MAX_HEAD: usize = 16 * 1024;
/// Connections served at once; past it a new one is closed.
const MAX_CONNECTIONS: usize = 64;
/// How long a connection may take to send its request.
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a write may block.
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

/// Why a path isn't served.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Not a path this server reads: `..`, a backslash, a NUL, bad escapes.
    BadRequest,
    /// A segment that starts with `.`, a name that holds secrets
    /// ([`secret_name`]), or a link into such a place.
    Hidden,
    /// It resolves outside the folder served.
    Outside,
    /// Nothing there.
    NotFound,
}

impl Refusal {
    fn status(self) -> u16 {
        match self {
            Refusal::BadRequest => 400,
            Refusal::Outside => 403,
            // A hidden file is answered like a missing one: nothing says it exists.
            Refusal::Hidden | Refusal::NotFound => 404,
        }
    }
}

/// What a path names: a file, or a folder's `index.html`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Found {
    File(PathBuf),
    Index(PathBuf),
}

impl Found {
    pub fn path(&self) -> &Path {
        match self {
            Found::File(p) | Found::Index(p) => p,
        }
    }
}

/// `%XX` escapes decoded, or `None` for a bad escape or text that isn't
/// UTF-8. Pure.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            let hex = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A segment as a URL carries it: unreserved characters as they are, the
/// rest escaped. Pure.
fn percent_encode(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Whether a file or folder name says it holds secrets or credentials: an
/// env file, a private key, a certificate or keystore (the secret guard's
/// names), or a credentials file or an SSH key's name (Talk's). Read
/// through `name_fold::fold`, the folding a case-insensitive volume, Talk's
/// guard and the sandbox use, so `SERVER.PEM`, `Deploy.Key`, `STORE.JKS`
/// and a `.key` spelled with the Kelvin sign all match. Pure.
pub fn secret_name(name: &str) -> bool {
    let folded = crate::name_fold::fold(name);
    crate::secret_scan::is_sensitive_name(&folded) || crate::talk_guard::credential_file_name(&folded)
}

/// Whether a path segment is never served: hidden, or [`secret_name`], by
/// the same folding.
fn withheld(segment: &str) -> bool {
    segment.starts_with('.') || crate::name_fold::fold(segment).starts_with('.') || secret_name(segment)
}

/// A request target's path, without its query or fragment.
fn path_of(target: &str) -> &str {
    target.split(['?', '#']).next().unwrap_or("")
}

/// The decoded segments of a request target's path, or why it isn't read:
/// it must start with `/`; `..`, a backslash, a NUL and a bad escape are
/// refused, and so is any segment that starts with `.`. Pure.
pub fn url_segments(target: &str) -> Result<Vec<String>, Refusal> {
    let path = path_of(target);
    if !path.starts_with('/') {
        return Err(Refusal::BadRequest);
    }
    let decoded = percent_decode(path).ok_or(Refusal::BadRequest)?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return Err(Refusal::BadRequest);
    }
    let mut out = Vec::new();
    for segment in decoded.split('/') {
        match segment {
            "" | "." => {}
            ".." => return Err(Refusal::BadRequest),
            s if withheld(s) => return Err(Refusal::Hidden),
            s => out.push(s.to_string()),
        }
    }
    Ok(out)
}

/// Whether `real` (canonical) is under `root` (canonical) and in no hidden
/// folder. Pure.
pub fn confined(root: &Path, real: &Path) -> Result<(), Refusal> {
    let rest = real.strip_prefix(root).map_err(|_| Refusal::Outside)?;
    for component in rest.components() {
        match component {
            Component::Normal(name) if withheld(&name.to_string_lossy()) => return Err(Refusal::Hidden),
            Component::Normal(_) => {}
            _ => return Err(Refusal::Outside),
        }
    }
    Ok(())
}

/// The file `segments` names under `root` (canonical), or why not. Every
/// link is followed, and where it lands must stay under `root` and out of
/// hidden folders; a folder serves its `index.html`.
pub fn resolve(root: &Path, segments: &[String]) -> Result<Found, Refusal> {
    let mut path = root.to_path_buf();
    for segment in segments {
        path.push(segment);
    }
    let real = std::fs::canonicalize(&path).map_err(|_| Refusal::NotFound)?;
    confined(root, &real)?;
    if real.is_dir() {
        let index = std::fs::canonicalize(real.join("index.html")).map_err(|_| Refusal::NotFound)?;
        confined(root, &index)?;
        return if index.is_file() { Ok(Found::Index(index)) } else { Err(Refusal::NotFound) };
    }
    if real.is_file() {
        Ok(Found::File(real))
    } else {
        Err(Refusal::NotFound)
    }
}

/// Open `real` without following a last link.
fn open_nofollow(real: &Path) -> io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(real)
}

/// The path the OS gives an open file, when it can say.
#[cfg(target_os = "macos")]
fn opened_path(file: &std::fs::File) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;
    let mut buf = vec![0u8; libc::PATH_MAX as usize + 1];
    // SAFETY: F_GETPATH writes at most MAXPATHLEN (PATH_MAX) bytes and a NUL
    // into the buffer, which holds more than that.
    let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) };
    if rc == -1 {
        return None;
    }
    let len = buf.iter().position(|b| *b == 0)?;
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(&buf[..len])))
}

/// The path the OS gives an open file, when it can say.
#[cfg(target_os = "linux")]
fn opened_path(file: &std::fs::File) -> Option<PathBuf> {
    use std::os::unix::io::AsRawFd;
    std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()
}

/// The path the OS gives an open file, when it can say.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn opened_path(_file: &std::fs::File) -> Option<PathBuf> {
    None
}

/// `real` opened, with its length, when what was opened is a file under
/// `root`: checked by the path of the open file, or, where the OS can't
/// say, by its identity against `real`'s.
fn open_confined(root: &Path, real: &Path) -> Option<(std::fs::File, u64)> {
    use std::os::unix::fs::MetadataExt;
    let file = open_nofollow(real).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    match opened_path(&file) {
        // Canonical again, so its spelling is the root's (a case-insensitive
        // volume may spell a name either way).
        Some(at) => confined(root, &std::fs::canonicalize(&at).unwrap_or(at)).ok()?,
        None => {
            let named = std::fs::metadata(real).ok()?;
            if (named.dev(), named.ino()) != (meta.dev(), meta.ino()) {
                return None;
            }
        }
    }
    Some((file, meta.len()))
}

/// The `Content-Type` a file is served with, by its extension. Pure.
pub fn content_type(path: &Path) -> &'static str {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "json" | "map" | "webmanifest" => "application/json",
        "txt" | "md" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// A request this server answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    /// `HEAD`: the headers, no body.
    pub head_only: bool,
    pub target: String,
    /// Asked for with [`WINDOW_QUERY`]: a page is served under [`FRAMED_CSP`].
    pub framed: bool,
}

/// The query the result card's window (#1321) asks for a page with. The page
/// is then served under [`FRAMED_CSP`], so the policy comes from this server,
/// not from the page or the frame around it.
pub const WINDOW_QUERY: &str = "octopush-window=1";

/// The policy a page is served under in the result card's window: the
/// response sandboxes itself (no scripts, forms, popups or navigation of
/// other frames; its own origin kept, so its own styles and images load past
/// `Cross-Origin-Resource-Policy: same-origin`), and it loads styles, images,
/// fonts and media from this server only. No script, fetch, frame, object,
/// worker or form target is allowed anywhere.
pub const FRAMED_CSP: &str = "sandbox allow-same-origin; default-src 'none'; style-src 'self' 'unsafe-inline'; \
     img-src 'self' data:; font-src 'self' data:; media-src 'self'; form-action 'none'; base-uri 'none'";

/// Why a page isn't shown in the result card's window (#1330), each said
/// after "The window doesn't show this page:". A CSP can't stop a
/// `<meta http-equiv="refresh">` from moving the frame (only the sandbox can,
/// and not in every WebKit), nor a preconnect link from opening a
/// connection, so a page that holds one isn't framed: it opens in the
/// browser instead.
pub const REFRESH_HAZARD: &str = "it asks to open another page on its own (a meta refresh)";
pub const PRELOAD_HAZARD: &str =
    "it asks to connect to or fetch something ahead of time (a preconnect, prefetch or prerender link)";
pub const ENCODING_HAZARD: &str = "it isn't plain UTF-8 text the window can check";
/// A `srcdoc` frame is a page inside the page, written with character
/// references (`&lt;link …&gt;`) the check doesn't decode, and an `about:`
/// document that no `frame-src` governs, so a page that says `srcdoc`
/// anywhere isn't framed.
pub const SRCDOC_HAZARD: &str = "it holds a page inside the page (a srcdoc frame) the window can't check";
pub const UNREADABLE_HAZARD: &str = "it holds a tag the window can't read to the end";
pub const SIZE_HAZARD: &str = "it is larger than the window checks (2 MB)";

/// The largest page the window reads and checks before framing it.
pub const MAX_WINDOW_PAGE: u64 = 2 * 1024 * 1024;
/// How far one `<meta>` or `<link>` tag is read before the page counts as
/// one the window can't check.
const MAX_TAG: usize = 64 * 1024;
/// How many `<meta>` and `<link>` tags a page may hold and still be checked.
const MAX_TAGS: usize = 2000;

/// HTML's whitespace, with CR, which the parser turns into LF first.
fn html_space(b: u8) -> bool {
    matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' ')
}

/// A tag's attributes: each name (lowercased) with its raw value.
type Attrs = Vec<(Vec<u8>, Vec<u8>)>;

/// A `<meta>` or `<link>` start tag, as the window's check reads it.
enum Tag {
    Meta(Attrs),
    Link(Attrs),
    /// It runs past [`MAX_TAG`].
    Unreadable,
}

/// The `<meta>` or `<link>` start tag at `lt` (its `<`), read the way the
/// HTML tokenizer reads a start tag (names lowercased, values raw,
/// character references not decoded), or `None` when no such tag starts
/// there. Pure.
fn meta_or_link_at(page: &[u8], lt: usize) -> Option<Tag> {
    let name = page.get(lt + 1..lt + 5)?.to_ascii_lowercase();
    let is_meta = name == b"meta";
    if !is_meta && name != b"link" {
        return None;
    }
    // The name ends here, or it is another tag (`<metadata>`, `<linked>`).
    if page.get(lt + 5).is_some_and(|&b| !html_space(b) && b != b'/' && b != b'>') {
        return None;
    }
    let end = page.len().min(lt + MAX_TAG);
    let mut i = lt + 5;
    let mut attrs = Vec::new();
    loop {
        // Before an attribute name: whitespace, and `/` not followed by `>`.
        while i < end && (html_space(page[i]) || page[i] == b'/') {
            i += 1;
        }
        if i >= end {
            break;
        }
        if page[i] == b'>' {
            return Some(if is_meta { Tag::Meta(attrs) } else { Tag::Link(attrs) });
        }
        // The name: a leading `=` is part of it, as are quotes and `<`.
        let start = i;
        i += 1;
        while i < end && !html_space(page[i]) && !matches!(page[i], b'/' | b'>' | b'=') {
            i += 1;
        }
        let name = page[start..i].to_ascii_lowercase();
        while i < end && html_space(page[i]) {
            i += 1;
        }
        let mut value = Vec::new();
        if i < end && page[i] == b'=' {
            i += 1;
            while i < end && html_space(page[i]) {
                i += 1;
            }
            match page.get(i).copied() {
                Some(q @ (b'"' | b'\'')) if i < end => {
                    i += 1;
                    let from = i;
                    while i < end && page[i] != q {
                        i += 1;
                    }
                    value = page[from..i.min(end)].to_vec();
                    if i < end {
                        i += 1;
                    }
                }
                Some(b'>') | None => {}
                Some(_) => {
                    let from = i;
                    while i < end && !html_space(page[i]) && page[i] != b'>' {
                        i += 1;
                    }
                    value = page[from..i].to_vec();
                }
            }
        }
        attrs.push((name, value));
    }
    // The page ended inside the tag: the parser drops it, but it is judged
    // on what it holds. Past the cap, it can't be read to the end.
    if end < page.len() {
        Some(Tag::Unreadable)
    } else if is_meta {
        Some(Tag::Meta(attrs))
    } else {
        Some(Tag::Link(attrs))
    }
}

/// Why `page` (an HTML page's bytes) isn't shown in the result card's
/// window, or `None`. Every `<` is looked at, whatever the parser would make
/// of the text around it (a comment, a script, an attribute value), so a tag
/// is never missed for being somewhere it doesn't count: a `<meta>` whose
/// `http-equiv` says `refresh`, or a `<link>` whose `rel` names
/// `preconnect`, `prefetch` (`dns-prefetch` too) or `prerender`, in any
/// case, or either attribute holding a character reference (`&#114;`),
/// which could spell one. A page that starts with a UTF-16 byte order mark
/// or holds a NUL byte isn't read as UTF-8 by the browser, so it isn't
/// checked and isn't framed. Pure.
pub fn window_hazard(page: &[u8]) -> Option<&'static str> {
    if page.starts_with(&[0xFE, 0xFF]) || page.starts_with(&[0xFF, 0xFE]) || page.contains(&0) {
        return Some(ENCODING_HAZARD);
    }
    if page.windows(6).any(|part| part.eq_ignore_ascii_case(b"srcdoc")) {
        return Some(SRCDOC_HAZARD);
    }
    let says = |value: &[u8], words: &[&str]| -> bool {
        let value = value.to_ascii_lowercase();
        value.contains(&b'&') || words.iter().any(|w| value.windows(w.len()).any(|part| part == w.as_bytes()))
    };
    let mut tags = 0;
    for (lt, &b) in page.iter().enumerate() {
        if b != b'<' {
            continue;
        }
        let Some(tag) = meta_or_link_at(page, lt) else { continue };
        tags += 1;
        if tags > MAX_TAGS {
            return Some(UNREADABLE_HAZARD);
        }
        let (attrs, attr, words, why): (Attrs, &[u8], &[&str], &'static str) = match tag {
            Tag::Meta(attrs) => (attrs, b"http-equiv", &["refresh"], REFRESH_HAZARD),
            Tag::Link(attrs) => (attrs, b"rel", &["preconnect", "prefetch", "prerender"], PRELOAD_HAZARD),
            Tag::Unreadable => return Some(UNREADABLE_HAZARD),
        };
        if attrs.iter().any(|(name, value)| name.as_slice() == attr && says(value, words)) {
            return Some(why);
        }
    }
    None
}

/// An open page read whole for the window, or why it isn't shown there:
/// past [`MAX_WINDOW_PAGE`], unreadable, or a [`window_hazard`]. The bytes
/// checked are the bytes served.
fn page_for_window(file: std::fs::File, length: u64) -> Result<Vec<u8>, &'static str> {
    if length > MAX_WINDOW_PAGE {
        return Err(SIZE_HAZARD);
    }
    let mut page = Vec::with_capacity(length as usize);
    file.take(length).read_to_end(&mut page).map_err(|_| ENCODING_HAZARD)?;
    match window_hazard(&page) {
        Some(why) => Err(why),
        None => Ok(page),
    }
}

/// Why the page at `target` (a URL path, as the window would ask for it) of
/// `workspace_id`'s preview isn't shown in the result card's window, by the
/// same check the server makes before it serves the page there (#1330).
/// `None` when it is shown, or when nothing is served (the frame then has
/// nothing to load).
pub fn window_refusal(workspace_id: &str, target: &str) -> Option<&'static str> {
    let serving = serving(workspace_id)?;
    let Ok(segments) = url_segments(target) else { return Some(UNREADABLE_HAZARD) };
    let Ok(found) = resolve(&serving.root, &segments) else { return Some(UNREADABLE_HAZARD) };
    let Some((file, length)) = open_confined(&serving.root, found.path()) else { return Some(UNREADABLE_HAZARD) };
    page_for_window(file, length).err()
}

/// Whether a request target's query asks for the window's policy. Pure.
pub fn framed(target: &str) -> bool {
    let query = target.split('#').next().unwrap_or("").split_once('?').map(|(_, q)| q).unwrap_or("");
    query.split('&').any(|part| part == WINDOW_QUERY)
}

/// Read a request's head (`GET`/`HEAD`, HTTP/1.x, a `Host` naming this
/// server on `port`), or the status it gets instead. Pure.
pub fn parse_request(head: &str, port: u16) -> Result<Request, u16> {
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let (Some(method), Some(target), Some(version), None) = (first.next(), first.next(), first.next(), first.next()) else {
        return Err(400);
    };
    if !version.starts_with("HTTP/1.") || target.is_empty() {
        return Err(400);
    }
    let head_only = match method {
        "GET" => false,
        "HEAD" => true,
        _ => return Err(405),
    };
    let mut host: Option<&str> = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else { return Err(400) };
        if name.trim().eq_ignore_ascii_case("host") {
            if host.is_some() {
                return Err(400);
            }
            host = Some(value.trim());
        }
    }
    let ours = |h: &str| h.eq_ignore_ascii_case(&format!("127.0.0.1:{port}")) || h.eq_ignore_ascii_case(&format!("localhost:{port}"));
    if !host.is_some_and(ours) {
        return Err(421);
    }
    Ok(Request { head_only, target: target.to_string(), framed: framed(target) })
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        301 => "Moved Permanently",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        421 => "Misdirected Request",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

/// The policy everything but a page or a script is served under: it loads
/// and runs nothing, so a file opened directly (an SVG, a stray HTML-like
/// file) is inert. A page keeps its own scripts; a script keeps none of its
/// own (a worker takes its policy from its script's response).
pub const INERT_CSP: &str = "default-src 'none'; sandbox";

/// Whether a response of `content_type` is served under [`INERT_CSP`]. Pure.
pub fn inert(content_type: &str) -> bool {
    !content_type.starts_with("text/html") && !content_type.starts_with("text/javascript")
}

/// The head of a response: the status, then headers that keep the preview
/// to itself (no caching, no sniffing, no cross-origin reads, and nothing
/// run from a file that isn't a page or a script).
fn head_of(status: u16, content_type: &str, length: u64, extra: &[(&str, String)]) -> String {
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {length}\r\nCache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n",
        reason(status)
    );
    if inert(content_type) {
        head.push_str(&format!("Content-Security-Policy: {INERT_CSP}\r\n"));
    }
    for (name, value) in extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    head
}

fn answer(stream: &mut TcpStream, status: u16, head_only: bool, extra: &[(&str, String)]) -> io::Result<()> {
    let body = format!("{status} {}\n", reason(status));
    stream.write_all(head_of(status, "text/plain; charset=utf-8", body.len() as u64, extra).as_bytes())?;
    if !head_only {
        stream.write_all(body.as_bytes())?;
    }
    stream.flush()
}

/// Read up to the blank line that ends a request's head. `None` when it
/// never came within [`MAX_HEAD`] bytes.
fn read_head(stream: &mut TcpStream) -> io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok(Some(String::from_utf8_lossy(&buf[..end + 2]).into_owned()));
        }
        if buf.len() > MAX_HEAD {
            return Ok(None);
        }
    }
}

/// Answer one connection.
fn handle(mut stream: TcpStream, root: &Path, port: u16) -> io::Result<()> {
    // Accepted from a non-blocking listener, it may be non-blocking too (BSD).
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(READ_TIMEOUT))?;
    stream.set_write_timeout(Some(WRITE_TIMEOUT))?;
    let Some(head) = read_head(&mut stream)? else { return answer(&mut stream, 431, false, &[]) };
    let request = match parse_request(&head, port) {
        Ok(r) => r,
        Err(405) => return answer(&mut stream, 405, false, &[("Allow", "GET, HEAD".to_string())]),
        Err(status) => return answer(&mut stream, status, false, &[]),
    };
    let head_only = request.head_only;
    let segments = match url_segments(&request.target) {
        Ok(s) => s,
        Err(r) => return answer(&mut stream, r.status(), head_only, &[]),
    };
    let found = match resolve(root, &segments) {
        Ok(f) => f,
        Err(r) => return answer(&mut stream, r.status(), head_only, &[]),
    };
    // A folder named without its slash: send the browser to it, so the
    // page's relative links resolve inside it. Built from the checked
    // segments, so it always starts with exactly one `/`.
    if matches!(found, Found::Index(_)) && !path_of(&request.target).ends_with('/') {
        let mut location = format!("/{}/", segments.iter().map(|s| percent_encode(s)).collect::<Vec<_>>().join("/"));
        // The window's page keeps its policy past the redirect.
        if request.framed {
            location = format!("{location}?{WINDOW_QUERY}");
        }
        return answer(&mut stream, 301, head_only, &[("Location", location)]);
    }
    let Some((file, length)) = open_confined(root, found.path()) else { return answer(&mut stream, 404, head_only, &[]) };
    let kind = content_type(found.path());
    if request.framed && kind.starts_with("text/html") {
        // The window's page: read whole, checked, and served from the same
        // bytes, or not served there at all (#1330).
        return match page_for_window(file, length) {
            Ok(page) => {
                let window = [("Content-Security-Policy", FRAMED_CSP.to_string()), ("X-DNS-Prefetch-Control", "off".to_string())];
                stream.write_all(head_of(200, kind, page.len() as u64, &window).as_bytes())?;
                if !head_only {
                    stream.write_all(&page)?;
                }
                stream.flush()
            }
            Err(why) => {
                let body = format!("The window doesn't show this page: {why}. Open it in your browser.\n");
                stream.write_all(head_of(403, "text/plain; charset=utf-8", body.len() as u64, &[]).as_bytes())?;
                if !head_only {
                    stream.write_all(body.as_bytes())?;
                }
                stream.flush()
            }
        };
    }
    stream.write_all(head_of(200, kind, length, &[]).as_bytes())?;
    if !head_only {
        io::copy(&mut file.take(length), &mut stream)?;
    }
    stream.flush()
}

/// Accept connections until `stop`, each on a thread of its own.
fn accept_loop(listener: TcpListener, root: PathBuf, port: u16, stop: Arc<AtomicBool>) {
    let live = Arc::new(AtomicUsize::new(0));
    while !stop.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => {
                if live.load(Ordering::Relaxed) >= MAX_CONNECTIONS {
                    continue;
                }
                live.fetch_add(1, Ordering::Relaxed);
                let (root, count) = (root.clone(), Arc::clone(&live));
                let spawned = std::thread::Builder::new().name("octopush-preview-conn".into()).spawn(move || {
                    let _ = handle(stream, &root, port);
                    count.fetch_sub(1, Ordering::Relaxed);
                });
                if spawned.is_err() {
                    live.fetch_sub(1, Ordering::Relaxed);
                }
            }
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// A preview being served.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Serving {
    pub url: String,
    pub port: u16,
    /// The folder it serves (canonical).
    pub root: PathBuf,
    /// The page it opens on, relative to `root`.
    pub entry: String,
}

struct Server {
    serving: Serving,
    stop: Arc<AtomicBool>,
}

fn servers() -> MutexGuard<'static, HashMap<String, Server>> {
    static SERVERS: OnceLock<Mutex<HashMap<String, Server>>> = OnceLock::new();
    SERVERS.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap_or_else(|e| e.into_inner())
}

/// The URL a preview on `port` opens `entry` at. Pure.
pub fn url_for(port: u16, entry: &str) -> String {
    if entry == "index.html" {
        format!("http://127.0.0.1:{port}/")
    } else {
        let path: Vec<String> = entry.split('/').map(percent_encode).collect();
        format!("http://127.0.0.1:{port}/{}", path.join("/"))
    }
}

/// Serve `folder` (inside `workspace`) for `workspace_id` on the first of
/// `ports` that is free, opening on `entry`. A preview of the same folder
/// already running is kept; one of another folder stops first.
pub fn serve(workspace_id: &str, workspace: &Path, folder: &Path, entry: &str, ports: &[u16]) -> Result<Serving, String> {
    let workspace = std::fs::canonicalize(workspace).map_err(|e| format!("Not served: the workspace folder can't be read ({e})."))?;
    let root = std::fs::canonicalize(folder).map_err(|_| "Not served: the folder to serve isn't there.".to_string())?;
    if confined(&workspace, &root).is_err() || !root.is_dir() {
        return Err("Not served: the folder to serve is outside the workspace, or hidden.".to_string());
    }
    let entry_ok = url_segments(&format!("/{entry}")).ok().is_some_and(|s| resolve(&root, &s).is_ok());
    if !entry_ok {
        return Err(format!("Not served: {entry} isn't in the folder to serve."));
    }
    let mut map = servers();
    if let Some(running) = map.get(workspace_id) {
        if running.serving.root == root && !running.stop.load(Ordering::Relaxed) {
            let port = running.serving.port;
            return Ok(Serving { url: url_for(port, entry), port, root, entry: entry.to_string() });
        }
    }
    if let Some(old) = map.remove(workspace_id) {
        old.stop.store(true, Ordering::Relaxed);
    }
    let Some((listener, port)) = ports.iter().find_map(|&p| TcpListener::bind((Ipv4Addr::LOCALHOST, p)).ok().map(|l| (l, p))) else {
        return Err("Not served: every port of this workspace's block is in use.".to_string());
    };
    listener.set_nonblocking(true).map_err(|e| format!("Not served: {e}"))?;
    let stop = Arc::new(AtomicBool::new(false));
    let (thread_root, thread_stop) = (root.clone(), Arc::clone(&stop));
    std::thread::Builder::new()
        .name("octopush-preview".into())
        .spawn(move || accept_loop(listener, thread_root, port, thread_stop))
        .map_err(|e| format!("Not served: {e}"))?;
    let serving = Serving { url: url_for(port, entry), port, root, entry: entry.to_string() };
    map.insert(workspace_id.to_string(), Server { serving: serving.clone(), stop });
    Ok(serving)
}

/// The preview `workspace_id` serves now, if any.
pub fn serving(workspace_id: &str) -> Option<Serving> {
    servers().get(workspace_id).filter(|s| !s.stop.load(Ordering::Relaxed)).map(|s| s.serving.clone())
}

/// Stop `workspace_id`'s preview. Whether one was running.
pub fn stop(workspace_id: &str) -> bool {
    match servers().remove(workspace_id) {
        Some(server) => {
            server.stop.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

/// Stop every preview (the app is quitting).
pub fn stop_all() {
    stop_where(|_| true);
}

/// Stop the previews of the workspaces `which` names.
fn stop_where(which: impl Fn(&str) -> bool) {
    servers().retain(|id, server| {
        if which(id) {
            server.stop.store(true, Ordering::Relaxed);
        }
        !which(id)
    });
}

/// Whether something answers a connection on `port` on this Mac, IPv4 or IPv6.
pub fn answers(port: u16) -> bool {
    let at = [SocketAddr::from((Ipv4Addr::LOCALHOST, port)), SocketAddr::from((Ipv6Addr::LOCALHOST, port))];
    at.iter().any(|a| TcpStream::connect_timeout(a, Duration::from_millis(300)).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    /// A fresh folder under the system's temp folder, removed on drop.
    struct Tmp(PathBuf);

    impl Tmp {
        fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            let dir = std::env::temp_dir().join(format!("octo-preview-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
            std::fs::create_dir_all(&dir).unwrap();
            Tmp(std::fs::canonicalize(&dir).unwrap())
        }
    }

    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// A workspace with a site, a hidden folder, and links in and out.
    /// Returns (outside, workspace).
    fn tree() -> (Tmp, Tmp) {
        let outside = Tmp::new();
        write(&outside.0.join("secret.txt"), "the key");
        let ws = Tmp::new();
        let root = &ws.0;
        write(&root.join("index.html"), "<h1>hello</h1>");
        write(&root.join("app.js"), "console.log(1)");
        write(&root.join("sub/index.html"), "<p>sub</p>");
        write(&root.join(".git/config"), "[core]");
        write(&root.join(".env"), "TOKEN=1");
        write(&root.join("certs/server.pem"), "-----BEGIN PRIVATE KEY-----");
        write(&root.join("deploy.key"), "key");
        write(&root.join("id_rsa"), "key");
        write(&root.join("store.p12"), "key");
        write(&root.join("credentials"), "aws");
        write(&root.join("logo.svg"), "<svg onload=\"alert(1)\"/>");
        std::os::unix::fs::symlink(root.join("id_rsa"), root.join("avatar.png")).unwrap();
        std::os::unix::fs::symlink(outside.0.join("secret.txt"), root.join("leak.txt")).unwrap();
        std::os::unix::fs::symlink(&outside.0, root.join("out")).unwrap();
        std::os::unix::fs::symlink(root.join("sub"), root.join("inner")).unwrap();
        std::os::unix::fs::symlink(root.join(".git"), root.join("peek")).unwrap();
        (outside, ws)
    }

    fn segs(target: &str) -> Result<Vec<String>, Refusal> {
        url_segments(target)
    }

    #[test]
    fn a_url_with_dot_dot_a_backslash_a_nul_or_a_hidden_segment_is_refused() {
        assert_eq!(segs("/../etc/passwd"), Err(Refusal::BadRequest));
        assert_eq!(segs("/a/../../b"), Err(Refusal::BadRequest));
        assert_eq!(segs("/%2e%2e/secret"), Err(Refusal::BadRequest));
        assert_eq!(segs("/%2E%2E%2Fsecret"), Err(Refusal::BadRequest));
        assert_eq!(segs("/a%5c..%5cb"), Err(Refusal::BadRequest));
        assert_eq!(segs("/a%00.html"), Err(Refusal::BadRequest));
        assert_eq!(segs("/%zz"), Err(Refusal::BadRequest));
        assert_eq!(segs("/%+1"), Err(Refusal::BadRequest));
        assert_eq!(segs("relative.html"), Err(Refusal::BadRequest));
        assert_eq!(segs("/.git/config"), Err(Refusal::Hidden));
        assert_eq!(segs("/a/%2egit/config"), Err(Refusal::Hidden));
        assert_eq!(segs("/.env"), Err(Refusal::Hidden));
        assert_eq!(segs("/.env.production"), Err(Refusal::Hidden));
        // Names that hold secrets, wherever they sit and however they're spelled.
        for secret in ["/certs/server.pem", "/a/deploy.KEY", "/id_rsa", "/id_ed25519.pub", "/store.p12", "/x.pfx", "/credentials", "/aws/credentials.toml"] {
            assert_eq!(segs(secret), Err(Refusal::Hidden), "{secret}");
        }
        assert_eq!(segs("/keys.html"), Ok(vec!["keys.html".to_string()]));
        // Every name and extension through the shared folding: any case, and
        // characters that fold to ASCII (the Kelvin sign is `k`, the long s is `s`).
        for secret in ["/SERVER.PEM", "/Deploy.Key", "/STORE.JKS", "/x.Pfx", "/ID_RSA", "/Id_Ed25519.pub", "/CREDENTIALS", "/x.%E2%84%AAey", "/%C5%BFerver.pem", "/.ENV"] {
            assert_eq!(segs(secret), Err(Refusal::Hidden), "{secret}");
        }
        assert_eq!(segs("/"), Ok(vec![]));
        assert_eq!(segs("/./a//b/?q=1#top"), Ok(vec!["a".to_string(), "b".to_string()]));
        assert_eq!(segs("/caf%C3%A9.html"), Ok(vec!["café.html".to_string()]));
    }

    #[test]
    fn a_path_resolves_inside_the_folder_only() {
        let (_outside, ws) = tree();
        let root = &ws.0;
        let r = |t: &str| segs(t).and_then(|s| resolve(root, &s));
        assert_eq!(r("/"), Ok(Found::Index(root.join("index.html"))));
        assert_eq!(r("/app.js"), Ok(Found::File(root.join("app.js"))));
        assert_eq!(r("/sub"), Ok(Found::Index(root.join("sub/index.html"))));
        // A link that stays inside is followed.
        assert_eq!(r("/inner/index.html"), Ok(Found::File(root.join("sub/index.html"))));
        // A link out of the folder, or into a hidden folder, is refused.
        assert_eq!(r("/leak.txt"), Err(Refusal::Outside));
        assert_eq!(r("/out/secret.txt"), Err(Refusal::Outside));
        assert_eq!(r("/peek/config"), Err(Refusal::Hidden));
        // A harmless name that links to a key resolves to the key's name: refused.
        assert_eq!(r("/avatar.png"), Err(Refusal::Hidden));
        // On disk too, whatever the case the file was written in.
        write(&root.join("certs/Backup.KEY"), "key");
        write(&root.join("certs/trust.JKS"), "key");
        std::os::unix::fs::symlink(root.join("certs/trust.JKS"), root.join("chart.png")).unwrap();
        assert_eq!(confined(root, &root.join("certs/Backup.KEY")), Err(Refusal::Hidden));
        assert_eq!(r("/chart.png"), Err(Refusal::Hidden));
        assert_eq!(r("/missing.html"), Err(Refusal::NotFound));
    }

    #[test]
    fn an_open_file_is_checked_again_by_where_it_is() {
        let (outside, ws) = tree();
        let root = &ws.0;
        assert!(open_confined(root, &root.join("index.html")).is_some());
        // Opening a link as the last component fails (O_NOFOLLOW).
        assert!(open_confined(root, &root.join("leak.txt")).is_none());
        // A file outside the root, however it was named, isn't served.
        assert!(open_confined(root, &outside.0.join("secret.txt")).is_none());
    }

    #[test]
    fn only_get_and_head_for_this_host_are_answered() {
        let ok = "GET /a.html HTTP/1.1\r\nHost: 127.0.0.1:40000\r\n\r\n";
        assert_eq!(parse_request(ok, 40000), Ok(Request { head_only: false, target: "/a.html".into(), framed: false }));
        let head = "HEAD / HTTP/1.1\r\nhost: LOCALHOST:40000\r\n\r\n";
        assert_eq!(parse_request(head, 40000), Ok(Request { head_only: true, target: "/".into(), framed: false }));
        let window = "GET /?octopush-window=1 HTTP/1.1\r\nHost: 127.0.0.1:40000\r\n\r\n";
        assert_eq!(parse_request(window, 40000), Ok(Request { head_only: false, target: "/?octopush-window=1".into(), framed: true }));
        assert_eq!(parse_request("POST / HTTP/1.1\r\nHost: 127.0.0.1:40000\r\n\r\n", 40000), Err(405));
        assert_eq!(parse_request("GET / HTTP/1.1\r\nHost: evil.example:40000\r\n\r\n", 40000), Err(421));
        assert_eq!(parse_request("GET / HTTP/1.1\r\nHost: 127.0.0.1:40001\r\n\r\n", 40000), Err(421));
        assert_eq!(parse_request("GET / HTTP/1.1\r\n\r\n", 40000), Err(421));
        let twice = "GET / HTTP/1.1\r\nHost: 127.0.0.1:40000\r\nHost: evil.example\r\n\r\n";
        assert_eq!(parse_request(twice, 40000), Err(400));
        assert_eq!(parse_request("GET / SPDY/3\r\nHost: 127.0.0.1:40000\r\n\r\n", 40000), Err(400));
        assert_eq!(parse_request("GET  / HTTP/1.1\r\nHost: 127.0.0.1:40000\r\n\r\n", 40000), Err(400));
    }

    #[test]
    fn only_the_exact_window_query_asks_for_the_window_policy() {
        assert!(framed("/?octopush-window=1"));
        assert!(framed("/site/a.html?x=2&octopush-window=1#top"));
        assert!(!framed("/"));
        assert!(!framed("/octopush-window=1"));
        assert!(!framed("/?octopush-window=0"));
        assert!(!framed("/?octopush-window=1x"));
        assert!(!framed("/#?octopush-window=1"));
        // The policy runs nothing and loads nothing from anywhere else.
        assert!(FRAMED_CSP.starts_with("sandbox allow-same-origin;"), "{FRAMED_CSP}");
        assert!(!FRAMED_CSP.contains("allow-scripts") && !FRAMED_CSP.contains("script-src"), "{FRAMED_CSP}");
        assert!(FRAMED_CSP.contains("default-src 'none'") && FRAMED_CSP.contains("form-action 'none'"), "{FRAMED_CSP}");
        assert!(!FRAMED_CSP.contains('*') && !FRAMED_CSP.contains("http"), "{FRAMED_CSP}");
    }

    #[test]
    fn a_page_that_moves_or_connects_on_its_own_is_never_framed() {
        let refresh = [
            r#"<meta http-equiv="refresh" content="0;url=https://elsewhere.example/">"#,
            r#"<META HTTP-EQUIV="REFRESH" CONTENT="0">"#,
            "<meta http-equiv=refresh content=0>",
            "<meta http-equiv='Refresh' content='5'>",
            "<meta/http-equiv=refresh/content=0>",
            "<meta\nhttp-equiv\n=\n\"refresh\"\ncontent=\"0\">",
            "<meta\thttp-equiv = refresh>",
            // A quoted `>` doesn't end the tag.
            r#"<meta content="0;url=a>b" http-equiv="refresh">"#,
            // A character reference could spell it.
            r#"<meta http-equiv="&#114;efresh" content="0">"#,
            r#"<meta http-equiv=" refresh ">"#,
            // Wherever it sits: a comment, a script, noscript, an attribute.
            "<!-- <meta http-equiv=refresh content=0> -->",
            "<script>var s = '<meta http-equiv=refresh>';</script>",
            "<noscript><meta http-equiv=refresh content=0></noscript>",
            r#"<a title="<meta http-equiv=refresh>">x</a>"#,
            // Ends with the page: still judged.
            "<meta http-equiv=refresh",
        ];
        for page in refresh {
            assert_eq!(window_hazard(page.as_bytes()), Some(REFRESH_HAZARD), "{page}");
        }
        let preload = [
            r#"<link rel="preconnect" href="https://fonts.example">"#,
            r#"<link rel="dns-prefetch" href="//cdn.example">"#,
            r#"<link href="/next.html" rel="prefetch">"#,
            r#"<link rel="prerender" href="https://elsewhere.example/">"#,
            r#"<LINK REL="stylesheet PreConnect" href="x">"#,
            "<link rel=preconnect href=https://x.example>",
            r#"<link rel="&#112;reconnect" href="x">"#,
            "<link/rel=dns-prefetch>",
        ];
        for page in preload {
            assert_eq!(window_hazard(page.as_bytes()), Some(PRELOAD_HAZARD), "{page}");
        }
        let plain = [
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>Shop</title>",
            r#"<meta name="viewport" content="width=device-width, initial-scale=1">"#,
            r#"<meta http-equiv="X-UA-Compatible" content="IE=edge">"#,
            r#"<meta http-equiv="Content-Type" content="text/html; charset=utf-8">"#,
            r#"<meta name="description" content="Fresh bread, refreshed daily">"#,
            r#"<link rel="stylesheet" href="style.css?v=1&x=2">"#,
            r#"<link rel="icon" href="data:image/png;base64,iVBORw0KGgo=">"#,
            "<metadata http-equiv=refresh></metadata><linked rel=preconnect>",
            "<p>a < b and the link rel is preconnect in prose</p>",
            "",
        ];
        for page in plain {
            assert_eq!(window_hazard(page.as_bytes()), None, "{page}");
        }
        // A page inside the page, written with character references the
        // check doesn't decode: `srcdoc` anywhere, in any case, isn't framed.
        let srcdoc = [
            r#"<iframe srcdoc="&lt;link rel=preconnect href=https://elsewhere.example&gt;"></iframe>"#,
            r#"<iframe srcdoc="&lt;meta http-equiv=refresh content=&quot;0;url=https://elsewhere.example/&quot;&gt;">"#,
            "<IFRAME SrcDoc='x'>",
            "<p>srcdoc in prose</p>",
        ];
        for page in srcdoc {
            assert_eq!(window_hazard(page.as_bytes()), Some(SRCDOC_HAZARD), "{page}");
        }
        assert_eq!(window_hazard(b"<p>src doc</p><img src=\"doc.png\">"), None);
        // Not read as UTF-8 by the browser: not checked, not framed.
        assert_eq!(window_hazard(&[0xFF, 0xFE, b'<', 0]), Some(ENCODING_HAZARD));
        assert_eq!(window_hazard(b"<p>a\0b</p>"), Some(ENCODING_HAZARD));
        // A tag that never ends within the cap, or too many to check.
        let long = format!("<link rel=icon href=\"{}", "a".repeat(MAX_TAG + 10));
        assert_eq!(window_hazard(long.as_bytes()), Some(UNREADABLE_HAZARD));
        let many = "<meta name=a>".repeat(MAX_TAGS + 1);
        assert_eq!(window_hazard(many.as_bytes()), Some(UNREADABLE_HAZARD));
    }

    #[test]
    fn content_types_follow_the_extension() {
        assert_eq!(content_type(Path::new("a/index.HTML")), "text/html; charset=utf-8");
        assert_eq!(content_type(Path::new("app.mjs")), "text/javascript; charset=utf-8");
        assert_eq!(content_type(Path::new("logo.svg")), "image/svg+xml");
        assert_eq!(content_type(Path::new("blob")), "application/octet-stream");
        assert_eq!(url_for(40010, "index.html"), "http://127.0.0.1:40010/");
        assert_eq!(url_for(40010, "site/my page.html"), "http://127.0.0.1:40010/site/my%20page.html");
    }

    fn free_port() -> u16 {
        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port()
    }

    fn get(port: u16, request: &str) -> String {
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(request.as_bytes()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn the_server_serves_the_site_on_loopback_and_nothing_outside_it() {
        let (_outside, ws) = tree();
        let root = &ws.0;
        let port = free_port();
        let started = serve("ws-preview-test", root, root, "index.html", &[port]).unwrap();
        assert_eq!(started.url, format!("http://127.0.0.1:{port}/"));
        let host = format!("Host: 127.0.0.1:{port}");
        let req = |line: &str| get(port, &format!("{line}\r\n{host}\r\n\r\n"));

        let page = req("GET / HTTP/1.1");
        assert!(page.starts_with("HTTP/1.1 200 OK\r\n"), "{page}");
        assert!(page.contains("Content-Type: text/html; charset=utf-8"), "{page}");
        assert!(page.contains("Cache-Control: no-store") && page.contains("X-Content-Type-Options: nosniff"), "{page}");
        assert!(page.ends_with("<h1>hello</h1>"), "{page}");
        let head = req("HEAD /app.js HTTP/1.1");
        assert!(head.starts_with("HTTP/1.1 200 OK") && head.contains("Content-Length: 14") && head.ends_with("\r\n\r\n"), "{head}");
        let folder = req("GET /sub?x=1 HTTP/1.1");
        assert!(folder.starts_with("HTTP/1.1 301") && folder.contains("Location: /sub/\r\n"), "{folder}");
        // The result card's window: the page is served under the window's
        // policy, and keeps it past a folder's redirect.
        let framed_page = req("GET /?octopush-window=1 HTTP/1.1");
        assert!(framed_page.starts_with("HTTP/1.1 200 OK"), "{framed_page}");
        assert!(framed_page.contains(&format!("Content-Security-Policy: {FRAMED_CSP}\r\n")), "{framed_page}");
        assert!(framed_page.contains("X-DNS-Prefetch-Control: off\r\n") && framed_page.ends_with("<h1>hello</h1>"), "{framed_page}");
        let framed_folder = req("GET /sub?octopush-window=1 HTTP/1.1");
        assert!(framed_folder.contains("Location: /sub/?octopush-window=1\r\n"), "{framed_folder}");
        // A script or a stylesheet asked for by the window's page keeps its own headers.
        let framed_script = req("GET /app.js?octopush-window=1 HTTP/1.1");
        assert!(framed_script.starts_with("HTTP/1.1 200") && !framed_script.contains("Content-Security-Policy"), "{framed_script}");
        // A page that moves on its own isn't served into the window: none of
        // its bytes, a plain reason instead; the browser still gets it whole.
        write(&root.join("moves.html"), r#"<meta http-equiv="refresh" content="0;url=https://elsewhere.example/">"#);
        let moved = req("GET /moves.html?octopush-window=1 HTTP/1.1");
        assert!(moved.starts_with("HTTP/1.1 403"), "{moved}");
        assert!(moved.ends_with(&format!("The window doesn't show this page: {REFRESH_HAZARD}. Open it in your browser.\n")), "{moved}");
        assert!(!moved.contains("elsewhere.example") && !moved.contains(FRAMED_CSP), "{moved}");
        let browser = req("GET /moves.html HTTP/1.1");
        assert!(browser.starts_with("HTTP/1.1 200") && browser.contains("elsewhere.example"), "{browser}");
        // The check the window asks for before it frames the page.
        assert_eq!(window_refusal("ws-preview-test", "/"), None);
        assert_eq!(window_refusal("ws-preview-test", "/moves.html"), Some(REFRESH_HAZARD));
        assert_eq!(window_refusal("ws-preview-test", "/missing.html"), Some(UNREADABLE_HAZARD));
        assert_eq!(window_refusal("ws-preview-none", "/"), None);
        write(&root.join("big.html"), &"x".repeat(MAX_WINDOW_PAGE as usize + 1));
        assert!(req("GET /big.html?octopush-window=1 HTTP/1.1").contains(SIZE_HAZARD));

        assert!(req("GET /../secret.txt HTTP/1.1").starts_with("HTTP/1.1 400"));
        assert!(req("GET /%2e%2e/secret.txt HTTP/1.1").starts_with("HTTP/1.1 400"));
        assert!(req("GET /leak.txt HTTP/1.1").starts_with("HTTP/1.1 403"));
        assert!(req("GET /out/secret.txt HTTP/1.1").starts_with("HTTP/1.1 403"));
        assert!(req("GET /.git/config HTTP/1.1").starts_with("HTTP/1.1 404"));
        assert!(req("GET /.env HTTP/1.1").starts_with("HTTP/1.1 404"));
        assert!(req("GET /peek/config HTTP/1.1").starts_with("HTTP/1.1 404"));
        for secret in ["/certs/server.pem", "/deploy.key", "/id_rsa", "/store.p12", "/credentials", "/avatar.png", "/.env"] {
            let answer = req(&format!("GET {secret} HTTP/1.1"));
            assert!(answer.starts_with("HTTP/1.1 404") && !answer.contains("key") && !answer.contains("TOKEN"), "{secret}: {answer}");
        }
        // A page keeps its scripts; anything else is served inert.
        assert!(!page.contains("Content-Security-Policy"), "{page}");
        let svg = req("GET /logo.svg HTTP/1.1");
        assert!(svg.starts_with("HTTP/1.1 200") && svg.contains("Content-Security-Policy: default-src 'none'; sandbox\r\n"), "{svg}");
        assert!(svg.contains("X-Content-Type-Options: nosniff"), "{svg}");
        assert!(!head.contains("Content-Security-Policy"), "a script keeps no policy of its own: {head}");
        let post = req("POST / HTTP/1.1");
        assert!(post.starts_with("HTTP/1.1 405") && post.contains("Allow: GET, HEAD"), "{post}");
        let rebound = get(port, "GET / HTTP/1.1\r\nHost: rebind.example\r\n\r\n");
        assert!(rebound.starts_with("HTTP/1.1 421"), "{rebound}");
        assert!(!rebound.contains("hello") && !req("GET /leak.txt HTTP/1.1").contains("the key"));

        // The same folder again keeps the same server.
        assert_eq!(serve("ws-preview-test", root, root, "index.html", &[free_port()]).unwrap().port, port);
        assert_eq!(serving("ws-preview-test").map(|s| s.port), Some(port));
        assert!(stop("ws-preview-test"));
        assert!(serving("ws-preview-test").is_none());
        // Once stopped, the port is let go.
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err() {
            assert!(std::time::Instant::now() < deadline, "the port was never released");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_folder_outside_the_workspace_or_a_missing_entry_is_never_served() {
        let (outside, ws) = tree();
        let root = &ws.0;
        let port = free_port();
        let err = serve("ws-preview-out", root, &root.join("out"), "secret.txt", &[port]).unwrap_err();
        assert!(err.contains("outside the workspace"), "{err}");
        let err = serve("ws-preview-out", root, &outside.0, "secret.txt", &[port]).unwrap_err();
        assert!(err.contains("outside the workspace"), "{err}");
        let err = serve("ws-preview-out", root, &root.join(".git"), "config", &[port]).unwrap_err();
        assert!(err.contains("outside the workspace, or hidden"), "{err}");
        let err = serve("ws-preview-out", root, root, "missing.html", &[port]).unwrap_err();
        assert!(err.contains("isn't in the folder"), "{err}");
        assert!(serving("ws-preview-out").is_none());
    }

    #[test]
    fn quitting_stops_every_preview() {
        let (_outside, ws) = tree();
        let (a, b) = (free_port(), free_port());
        serve("ws-quit-a", &ws.0, &ws.0, "index.html", &[a]).unwrap();
        serve("ws-quit-b", &ws.0, &ws.0, "index.html", &[b]).unwrap();
        // `stop_all` is `stop_where` for every workspace; only this test's
        // here, since the other tests serve in parallel.
        stop_where(|id| id.starts_with("ws-quit-"));
        assert!(serving("ws-quit-a").is_none() && serving("ws-quit-b").is_none());
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while TcpListener::bind((Ipv4Addr::LOCALHOST, a)).is_err() || TcpListener::bind((Ipv4Addr::LOCALHOST, b)).is_err() {
            assert!(std::time::Instant::now() < deadline, "a port was never released");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_taken_port_moves_to_the_next_of_the_block() {
        let (_outside, ws) = tree();
        let busy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let taken = busy.local_addr().unwrap().port();
        let free = free_port();
        let started = serve("ws-preview-next", &ws.0, &ws.0, "index.html", &[taken, free]).unwrap();
        assert_eq!(started.port, free);
        assert!(answers(free));
        assert!(stop("ws-preview-next"));
    }
}
