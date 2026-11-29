//! The egress gate (#1318, slice B5): the one way out of the first-build
//! boundary, for a CLI stage whose model client runs inside it.
//!
//! The first-build profile (`sandbox::Confinement::FirstBuild`) refuses
//! every connection off this Mac's loopback. An API stage doesn't mind: its
//! model requests leave from the app. A CLI stage's do not: Claude Code
//! runs inside the boundary and must reach its provider from there.
//! [`EgressGate`] is that path. It is a forwarding proxy that Octopush
//! starts on loopback for one run, and it:
//!
//! - accepts only `CONNECT host:443`, for the exact host names of its
//!   allowlist (a CLI's documented provider hosts, [`gated_hosts`]);
//! - refuses everything else: another host, another port, a plain request,
//!   an address instead of a name; and keeps each refusal, reporting it to
//!   the run journal (`report`), at most [`REPORTED_MAX`] per run;
//! - resolves an allowed host itself, outside the sandbox, and connects
//!   only to a public address ([`is_public`]), so the gate can't be used
//!   to reach this Mac or its network;
//! - never terminates TLS: once a tunnel is open it copies bytes both ways
//!   and reads none of them, so it holds no certificate and sees no
//!   request.
//!
//! A process that ignores the proxy setting has no route at all: the
//! profile still refuses it, and the boundary's self-test proves both
//! sides for the run (`boundary::Probe::GateRefuses`,
//! `boundary::Probe::BypassGate`).
//!
//! **What each CLI needs** (the spike, from each CLI's own documentation;
//! the PR that added this module names the pages). Claude Code honours
//! `HTTPS_PROXY`, needs `api.anthropic.com` for its model requests, and
//! turns off everything else with documented variables and flags
//! ([`CLAUDE_CODE_GATED_ENV`], [`gate_claude_args`]). Its `/login` sign-in
//! lives in the macOS Keychain, which the boundary keeps closed; the
//! documented token for automation (`claude setup-token`, in
//! [`CLAUDE_CODE_TOKEN_VAR`]) needs nothing opened, so a Claude Code stage
//! runs inside the boundary only with that token ([`cli_refusal`]). Codex's
//! documentation doesn't say that its own requests use a proxy or which
//! hosts they need, so it stays step by step.

use crate::orchestrator::cli_runner::CliDialect;
use parking_lot::Mutex;
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

/// The one port a tunnel may go to: HTTPS.
pub const GATE_PORT: u16 = 443;

/// The most of a request head the gate reads before it refuses it.
const HEAD_MAX: usize = 8 * 1024;

/// How long a client has to send its request head.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

/// How long the gate tries one address of an allowed host.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// The most tunnels open at once. A CLI keeps a handful.
const MAX_TUNNELS: usize = 64;

/// How often the accept loop looks for a stop.
const ACCEPT_POLL: Duration = Duration::from_millis(20);

/// The most refusals one gate reports to the journal; it keeps counting.
pub const REPORTED_MAX: usize = 50;

/// The most refusals one gate keeps in memory.
const KEPT_MAX: usize = 500;

/// The longest target a refusal shows.
const TARGET_SHOWN_MAX: usize = 120;

/// Why the gate refused a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefusalReason {
    /// Not a `CONNECT`: a plain request through the gate, or another method.
    NotConnect,
    /// A head the gate couldn't read: too long, cut off or malformed.
    Unreadable,
    /// A host that isn't on the allowlist, or an address instead of a name.
    NotListed,
    /// An allowed host on a port other than 443.
    WrongPort,
    /// An allowed host whose name resolved only to addresses on this Mac or
    /// a private network.
    NoPublicAddress,
    /// More tunnels open than the gate allows.
    Busy,
}

impl RefusalReason {
    /// Its stable id.
    pub fn id(self) -> &'static str {
        match self {
            RefusalReason::NotConnect => "not_connect",
            RefusalReason::Unreadable => "unreadable",
            RefusalReason::NotListed => "not_listed",
            RefusalReason::WrongPort => "wrong_port",
            RefusalReason::NoPublicAddress => "no_public_address",
            RefusalReason::Busy => "busy",
        }
    }

    /// The status line the client gets.
    fn status(self) -> &'static str {
        match self {
            RefusalReason::NotConnect => "405 Method Not Allowed",
            RefusalReason::Unreadable => "400 Bad Request",
            RefusalReason::Busy => "503 Service Unavailable",
            RefusalReason::NotListed | RefusalReason::WrongPort | RefusalReason::NoPublicAddress => "403 Forbidden",
        }
    }
}

/// One request the gate refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    /// What was asked for (`host:port`, or the request's target), printable
    /// characters only, cut short ([`shown`]).
    pub target: String,
    pub reason: RefusalReason,
    /// When (RFC 3339).
    pub at: String,
}

impl Refusal {
    /// What the journal says was refused: `connect to example.com:443`.
    pub fn action(&self) -> String {
        format!("connect to {}", self.target)
    }
}

/// How the gate finds the addresses of an allowed host.
pub(crate) type Resolver = dyn Fn(&str, u16) -> std::io::Result<Vec<SocketAddr>> + Send + Sync;

/// What the gate does with a refusal it reports.
pub(crate) type Reporter = dyn Fn(&Refusal) + Send + Sync;

/// What the gate's threads share.
struct Shared {
    /// The allowlist, normalized ([`normalize_host`]).
    hosts: Vec<String>,
    stop: AtomicBool,
    resolve: Box<Resolver>,
    report: Box<Reporter>,
    refusals: Mutex<Vec<Refusal>>,
    reported: AtomicUsize,
    /// Targets a self-test probe asks for: kept, never reported.
    quiet: Mutex<HashSet<String>>,
    active: AtomicUsize,
    next_id: AtomicU64,
    /// The open tunnels' sockets, so a stop can close them.
    tunnels: Mutex<Vec<(u64, TcpStream)>>,
}

impl Shared {
    /// Refuse `client`'s request for `target`: keep the refusal (first, so
    /// whoever reads the answer finds it kept), report it unless a probe
    /// asked for it or the report cap is reached, answer and close.
    fn refuse(&self, client: &mut TcpStream, target: String, reason: RefusalReason) {
        let refusal = Refusal { target, reason, at: chrono::Utc::now().to_rfc3339() };
        let quiet = self.quiet.lock().contains(&refusal.target);
        {
            let mut kept = self.refusals.lock();
            if quiet || kept.len() < KEPT_MAX {
                kept.push(refusal.clone());
            }
        }
        if !quiet && self.reported.fetch_add(1, Ordering::SeqCst) < REPORTED_MAX {
            (self.report)(&refusal);
        }
        let answer = format!("HTTP/1.1 {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", reason.status());
        let _ = client.write_all(answer.as_bytes());
        let _ = client.shutdown(Shutdown::Both);
    }
}

/// A slot among the [`MAX_TUNNELS`], given back when dropped.
struct Slot<'a>(&'a AtomicUsize);

impl<'a> Slot<'a> {
    fn take(active: &'a AtomicUsize) -> Option<Self> {
        if active.fetch_add(1, Ordering::SeqCst) >= MAX_TUNNELS {
            active.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Self(active))
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The egress gate of one run: a forwarding proxy on this Mac's loopback
/// (see the module). Stops when dropped, closing every tunnel.
pub struct EgressGate {
    addr: SocketAddr,
    shared: Arc<Shared>,
    accept: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for EgressGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EgressGate").field("addr", &self.addr).field("hosts", &self.shared.hosts).finish()
    }
}

impl EgressGate {
    /// Start a gate that allows `hosts` (exact names, port 443), resolving
    /// them through the system and keeping only public addresses, and
    /// reporting each refusal to `report`. Errors when no host is a valid
    /// name or the gate can't listen on loopback.
    pub fn start(hosts: &[&str], report: impl Fn(&Refusal) + Send + Sync + 'static) -> std::io::Result<Self> {
        Self::start_with(hosts, Box::new(public_addresses), Box::new(report))
    }

    /// [`Self::start`] with how the gate resolves a host given.
    pub(crate) fn start_with(hosts: &[&str], resolve: Box<Resolver>, report: Box<Reporter>) -> std::io::Result<Self> {
        let Some(mut allowed) = hosts.iter().map(|h| normalize_host(h)).collect::<Option<Vec<String>>>() else {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "the gate's allowlist holds a name that isn't a host name"));
        };
        allowed.sort();
        allowed.dedup();
        if allowed.is_empty() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "the gate's allowlist is empty"));
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let addr = listener.local_addr()?;
        let shared = Arc::new(Shared {
            hosts: allowed,
            stop: AtomicBool::new(false),
            resolve,
            report,
            refusals: Mutex::new(Vec::new()),
            reported: AtomicUsize::new(0),
            quiet: Mutex::new(HashSet::new()),
            active: AtomicUsize::new(0),
            next_id: AtomicU64::new(0),
            tunnels: Mutex::new(Vec::new()),
        });
        let looped = Arc::clone(&shared);
        let accept = std::thread::Builder::new().name("octopush-egress-gate".into()).spawn(move || accept_loop(listener, looped))?;
        Ok(Self { addr, shared, accept: Some(accept) })
    }

    /// Where the gate listens (on `127.0.0.1`).
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// The gate as a process's `HTTPS_PROXY`: `http://127.0.0.1:<port>`.
    pub fn proxy_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// The hosts it allows, normalized.
    pub fn hosts(&self) -> &[String] {
        &self.shared.hosts
    }

    /// Every refusal it kept, in order.
    pub fn refusals(&self) -> Vec<Refusal> {
        self.shared.refusals.lock().clone()
    }

    /// How many requests it refused, the probes' included.
    pub fn refused_count(&self) -> usize {
        self.shared.refusals.lock().len()
    }

    /// Mark `target` (`host:port`) as a self-test probe's: its refusal is
    /// kept but never reported to the journal.
    pub(crate) fn expect_refusal(&self, target: &str) {
        self.shared.quiet.lock().insert(target.to_string());
    }

    /// Whether the gate refused a request for `target`.
    pub(crate) fn refused(&self, target: &str) -> bool {
        self.shared.refusals.lock().iter().any(|r| r.target == target)
    }

    /// A public address of the first allowed host, port 443, an IPv4 one
    /// when there is one: where a process that tried to bypass the gate
    /// would go. `None` when the host can't be resolved now.
    pub(crate) fn provider_address(&self) -> Option<SocketAddr> {
        let host = self.shared.hosts.first()?;
        let addrs = (self.shared.resolve)(host.as_str(), GATE_PORT).ok()?;
        addrs.iter().find(|a| a.is_ipv4()).or_else(|| addrs.first()).copied()
    }
}

impl Drop for EgressGate {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        for (_, socket) in self.shared.tunnels.lock().drain(..) {
            let _ = socket.shutdown(Shutdown::Both);
        }
        if let Some(accept) = self.accept.take() {
            let _ = accept.join();
        }
    }
}

/// Accept connections until the gate stops, each on its own thread.
fn accept_loop(listener: TcpListener, shared: Arc<Shared>) {
    while !shared.stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, peer)) => {
                if !peer.ip().is_loopback() {
                    let _ = stream.shutdown(Shutdown::Both);
                    continue;
                }
                let one = Arc::clone(&shared);
                let spawned = std::thread::Builder::new().name("octopush-egress-tunnel".into()).spawn(move || handle(stream, &one));
                if let Err(e) = spawned {
                    tracing::warn!("egress gate: couldn't start a tunnel thread: {e}");
                }
            }
            Err(_) => std::thread::sleep(ACCEPT_POLL),
        }
    }
}

/// Serve one client: read its head, judge it ([`judge`]), and either refuse
/// it or open the tunnel it asked for and copy bytes until either side
/// closes.
fn handle(mut client: TcpStream, shared: &Shared) {
    // An accepted socket inherits the listener's non-blocking mode on macOS.
    let _ = client.set_nonblocking(false);
    let _ = client.set_nodelay(true);
    let _ = client.set_read_timeout(Some(HEAD_TIMEOUT));
    let (head, rest) = match read_head(&mut client) {
        Ok(read) => read,
        Err(_) => return shared.refuse(&mut client, "(unreadable request)".into(), RefusalReason::Unreadable),
    };
    let (host, port) = match judge(&head, &shared.hosts) {
        Ok(target) => target,
        Err((target, reason)) => return shared.refuse(&mut client, target, reason),
    };
    let target = format!("{host}:{port}");
    let Some(_slot) = Slot::take(&shared.active) else {
        return shared.refuse(&mut client, target, RefusalReason::Busy);
    };
    let addrs: Vec<SocketAddr> = match (shared.resolve)(host.as_str(), port) {
        Ok(addrs) => addrs,
        Err(e) => {
            tracing::info!(host = %host, "egress gate: the host couldn't be resolved: {e}");
            Vec::new()
        }
    };
    if addrs.is_empty() {
        return shared.refuse(&mut client, target, RefusalReason::NoPublicAddress);
    }
    let Some(mut upstream) = addrs.iter().find_map(|a| TcpStream::connect_timeout(a, CONNECT_TIMEOUT).ok()) else {
        let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let _ = client.shutdown(Shutdown::Both);
        return;
    };
    let _ = upstream.set_nodelay(true);
    let _ = client.set_read_timeout(None);
    if client.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").is_err() || (!rest.is_empty() && upstream.write_all(&rest).is_err()) {
        let _ = upstream.shutdown(Shutdown::Both);
        return;
    }
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    {
        let mut tunnels = shared.tunnels.lock();
        for socket in [client.try_clone(), upstream.try_clone()].into_iter().flatten() {
            tunnels.push((id, socket));
        }
    }
    if !shared.stop.load(Ordering::SeqCst) {
        splice(client, upstream);
    }
    shared.tunnels.lock().retain(|(t, _)| *t != id);
}

/// Copy bytes both ways until each side has closed its half. Reads none of
/// them: TLS goes through end to end.
fn splice(client: TcpStream, upstream: TcpStream) {
    let (Ok(mut client_in), Ok(mut upstream_out)) = (client.try_clone(), upstream.try_clone()) else {
        let _ = client.shutdown(Shutdown::Both);
        let _ = upstream.shutdown(Shutdown::Both);
        return;
    };
    let outbound = std::thread::Builder::new().name("octopush-egress-out".into()).spawn(move || {
        let _ = std::io::copy(&mut client_in, &mut upstream_out);
        let _ = upstream_out.shutdown(Shutdown::Write);
    });
    let (mut upstream_in, mut client_out) = (upstream, client);
    let _ = std::io::copy(&mut upstream_in, &mut client_out);
    let _ = client_out.shutdown(Shutdown::Write);
    match outbound {
        Ok(handle) => {
            let _ = handle.join();
        }
        Err(_) => {
            let _ = upstream_in.shutdown(Shutdown::Both);
        }
    }
}

/// Read a request head, up to the blank line that ends it, within
/// [`HEAD_MAX`]: the head as text and whatever came after it (the start of
/// a TLS handshake a client sent without waiting). Errors when it is
/// longer, cut off, not UTF-8 or too slow.
fn read_head(client: &mut TcpStream) -> std::io::Result<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(end + 4);
            let head = String::from_utf8(buf).map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "not UTF-8"))?;
            return Ok((head, rest));
        }
        if buf.len() >= HEAD_MAX {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "head too long"));
        }
        let n = client.read(&mut chunk)?;
        if n == 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "cut off"));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// `text` as a refusal shows it: printable ASCII only, at most
/// [`TARGET_SHOWN_MAX`] characters. Pure.
pub(crate) fn shown(text: &str) -> String {
    let kept: String = text.chars().filter(|c| c.is_ascii_graphic()).take(TARGET_SHOWN_MAX).collect();
    if kept.is_empty() { "(empty)".to_string() } else { kept }
}

/// `raw` as an allowlist name: ASCII lowercase, without one trailing dot,
/// every label 1 to 63 letters, digits or hyphens. `None` for anything else,
/// an IP address included. Pure.
pub(crate) fn normalize_host(raw: &str) -> Option<String> {
    let h = raw.strip_suffix('.').unwrap_or(raw).to_ascii_lowercase();
    if h.is_empty() || h.len() > 253 || h.parse::<IpAddr>().is_ok() {
        return None;
    }
    let labels_ok = h.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    labels_ok.then_some(h)
}

/// What a request head asks the gate for, judged against `hosts` (each
/// normalized): `Ok((host, 443))` for `CONNECT <allowed host>:443
/// HTTP/1.x`, else the target as a refusal shows it and why. Pure.
pub(crate) fn judge(head: &str, hosts: &[String]) -> Result<(String, u16), (String, RefusalReason)> {
    let line = head.split("\r\n").next().unwrap_or("");
    let parts: Vec<&str> = line.split(' ').collect();
    let [method, target, version] = parts.as_slice() else {
        return Err((shown(line), RefusalReason::Unreadable));
    };
    if target.is_empty() || !version.starts_with("HTTP/1.") {
        return Err((shown(target), RefusalReason::Unreadable));
    }
    if *method != "CONNECT" {
        return Err((shown(target), RefusalReason::NotConnect));
    }
    let Some((host, port)) = target.rsplit_once(':') else {
        return Err((shown(target), RefusalReason::Unreadable));
    };
    let Some(name) = normalize_host(host).filter(|n| hosts.contains(n)) else {
        return Err((shown(target), RefusalReason::NotListed));
    };
    if port != GATE_PORT.to_string() {
        return Err((shown(target), RefusalReason::WrongPort));
    }
    Ok((name, GATE_PORT))
}

/// Whether `ip` is a public address: not this Mac (loopback, unspecified),
/// not a private, shared, link-local, documentation, benchmarking,
/// reserved, broadcast or multicast address, and for IPv6 not a unique
/// local one; a mapped or NAT64 IPv4 address is judged as IPv4. Pure.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => public_v4(v4),
            None => public_v6(v6),
        },
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || a == 0
        || (a == 100 && (b & 0xc0) == 64)
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b & 0xfe) == 18)
        || a >= 240)
}

fn public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    // The well-known NAT64 prefix carries an IPv4 address in its last 32 bits.
    if s[0] == 0x64 && s[1] == 0xff9b && s[2..6].iter().all(|x| *x == 0) {
        let [.., hi, lo] = s;
        return public_v4(Ipv4Addr::from(((hi as u32) << 16) | lo as u32));
    }
    !(ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00
        || (s[0] & 0xffc0) == 0xfe80
        || (s[0] == 0x2001 && s[1] == 0x0db8))
}

/// The public addresses of `host` on `port`, through the system's resolver.
fn public_addresses(host: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    Ok((host, port).to_socket_addrs()?.filter(|a| is_public(a.ip())).collect())
}

// ─── What each CLI needs (the spike) ─────────────────────────────────

/// The hosts a Claude Code stage reaches through the gate: its model
/// requests. Claude Code's network page lists `api.anthropic.com` for
/// "Claude API requests"; the sign-in hosts (`claude.ai`,
/// `platform.claude.com`) serve a `/login` sign-in and its refresh, which a
/// gated stage doesn't use ([`CLAUDE_CODE_TOKEN_VAR`]), and every other host
/// there serves something [`CLAUDE_CODE_GATED_ENV`] turns off.
pub const CLAUDE_CODE_HOSTS: &[&str] = &["api.anthropic.com"];

/// The variable Claude Code reads its automation token from: a one-year
/// sign-in that `claude setup-token` prints, which "takes precedence over
/// keychain-stored credentials" and "can only make model requests". A gated
/// Claude Code stage signs in with it, so the boundary opens nothing of the
/// Keychain or `~/.claude`.
pub const CLAUDE_CODE_TOKEN_VAR: &str = "CLAUDE_CODE_OAUTH_TOKEN";

/// The variables a gated Claude Code stage starts with, each documented in
/// Claude Code's environment-variable reference, and why.
pub const CLAUDE_CODE_GATED_ENV: &[(&str, &str, &str)] = &[
    (
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
        "1",
        "no auto-update, telemetry, error reports, feedback, release notes or feature-flag fetches",
    ),
    ("DISABLE_TELEMETRY", "1", "no telemetry"),
    ("DISABLE_ERROR_REPORTING", "1", "no error reports"),
    ("DISABLE_AUTOUPDATER", "1", "no background update"),
    ("DISABLE_UPDATES", "1", "no update of any kind"),
    ("ENABLE_CLAUDEAI_MCP_SERVERS", "false", "no claude.ai connectors"),
    ("CLAUDE_CODE_DISABLE_WEB_FETCH", "1", "no WebFetch tool"),
    ("CLAUDE_CODE_DISABLE_ARTIFACT", "1", "no Artifact tool, which publishes to claude.ai"),
    ("CLAUDE_CODE_CERT_STORE", "bundled", "its bundled CA set, not the system trust store the boundary keeps closed"),
    ("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB", "1", "credentials it recognizes stripped from the commands, hooks and servers it starts"),
];

/// The tools a gated Claude Code stage is denied on `--disallowedTools`:
/// the web tools and every MCP tool.
pub const CLAUDE_CODE_DENIED_TOOLS: &[&str] = &["WebFetch", "WebSearch", "mcp__*"];

/// Why a stage on `dialect` can't run inside the first-build boundary behind
/// the gate, or `None`. `token` says whether [`CLAUDE_CODE_TOKEN_VAR`] is set
/// where CLI stages read their environment. A sentence for the user. Pure.
pub fn cli_refusal(dialect: CliDialect, token: bool) -> Option<&'static str> {
    match dialect {
        CliDialect::Claude if token => None,
        CliDialect::Claude => Some(
            "Claude Code keeps its sign-in in the macOS Keychain, which the sandbox keeps closed, so the crew stops at \
             each stage for you. A token from claude setup-token in CLAUDE_CODE_OAUTH_TOKEN, an API key or a local \
             model can build on its own.",
        ),
        CliDialect::Codex => Some(
            "Codex's documentation doesn't say its own requests go through a proxy, or which hosts they need, so \
             Octopush can't hold it to OpenAI and the crew stops at each stage for you. An API key or a local model \
             can build on its own.",
        ),
    }
}

/// The hosts the gate allows for a stage on `dialect`, or `None` when the
/// gate can't carry it ([`cli_refusal`]).
pub fn gated_hosts(dialect: CliDialect) -> Option<&'static [&'static str]> {
    match dialect {
        CliDialect::Claude => Some(CLAUDE_CODE_HOSTS),
        CliDialect::Codex => None,
    }
}

/// The variables that point a boundary process at `gate`: `HTTPS_PROXY`,
/// the one proxy variable the boundary lets in (every other is left out
/// of its environment). Pure.
pub fn proxy_env(proxy_url: &str) -> Vec<(String, String)> {
    vec![("HTTPS_PROXY".to_string(), proxy_url.to_string())]
}

/// A gated Claude Code stage's own variables: [`CLAUDE_CODE_GATED_ENV`]
/// and its token. Pure.
pub fn claude_code_env(token: &str) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = CLAUDE_CODE_GATED_ENV.iter().map(|(k, v, _)| (k.to_string(), v.to_string())).collect();
    env.push((CLAUDE_CODE_TOKEN_VAR.to_string(), token.to_string()));
    env
}

/// Gate a Claude Code stage's argv: `--strict-mcp-config` (no MCP server
/// from any configuration, since none is passed with `--mcp-config`),
/// `--setting-sources user` (only the stage's own, empty user settings: no
/// settings file the crew writes into the project loads in a later stage;
/// Octopush's own `--settings` and any managed policy still apply), and
/// [`CLAUDE_CODE_DENIED_TOOLS`] added to its one `--disallowedTools`
/// value, or a new one. Idempotent. Pure.
pub fn gate_claude_args(args: &mut Vec<String>) {
    if !args.iter().any(|a| a == "--strict-mcp-config") {
        args.push("--strict-mcp-config".to_string());
    }
    match args.iter().position(|a| a == "--setting-sources").filter(|i| i + 1 < args.len()) {
        Some(i) => args[i + 1] = "user".to_string(),
        None => {
            args.push("--setting-sources".to_string());
            args.push("user".to_string());
        }
    }
    let denied = CLAUDE_CODE_DENIED_TOOLS.join(",");
    match args.iter().position(|a| a == "--disallowedTools").filter(|i| i + 1 < args.len()) {
        Some(i) => {
            let value = &mut args[i + 1];
            let have: HashSet<String> = value.split(',').map(|t| t.trim().to_string()).collect();
            for tool in CLAUDE_CODE_DENIED_TOOLS.iter().filter(|t| !have.contains(**t)) {
                if !value.is_empty() {
                    value.push(',');
                }
                value.push_str(tool);
            }
        }
        None => {
            args.push("--disallowedTools".to_string());
            args.push(denied);
        }
    }
}

#[cfg(test)]
mod tests;
