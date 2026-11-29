//! Tests of the egress gate (#1318, B5). They run on any platform: the gate
//! is plain sockets on loopback, and a test's "provider" is a server on
//! loopback that the gate's resolver is told to use.

use super::*;
use std::io::{BufRead, BufReader};
use std::time::Instant;

fn hosts(names: &[&str]) -> Vec<String> {
    names.iter().map(|n| normalize_host(n).unwrap()).collect()
}

/// A resolver that finds nothing.
fn nowhere() -> Box<Resolver> {
    Box::new(|_: &str, _: u16| -> std::io::Result<Vec<SocketAddr>> { Ok(Vec::new()) })
}

/// A reporter that drops what it is told.
fn unheard() -> Box<Reporter> {
    Box::new(|_: &Refusal| {})
}

#[test]
fn only_connect_to_a_listed_host_on_443_passes() {
    let list = hosts(&["api.anthropic.com"]);
    let ok = |head: &str| judge(head, &list);
    assert_eq!(ok("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: x\r\n\r\n"), Ok(("api.anthropic.com".into(), 443)));
    // A name is matched as the resolver would read it.
    assert_eq!(ok("CONNECT API.Anthropic.COM.:443 HTTP/1.0\r\n\r\n"), Ok(("api.anthropic.com".into(), 443)));
    let refused = |head: &str| judge(head, &list).unwrap_err().1;
    for (head, why) in [
        ("CONNECT example.com:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("CONNECT evil.api.anthropic.com:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("CONNECT api.anthropic.com.evil.example:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("CONNECT user@api.anthropic.com:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("CONNECT 160.79.104.10:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("CONNECT [2607:6bc0::10]:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("CONNECT api.anthropic.com:80 HTTP/1.1\r\n\r\n", RefusalReason::WrongPort),
        ("CONNECT api.anthropic.com:0443 HTTP/1.1\r\n\r\n", RefusalReason::WrongPort),
        ("CONNECT api.anthropic.com:443:443 HTTP/1.1\r\n\r\n", RefusalReason::NotListed),
        ("GET http://api.anthropic.com/ HTTP/1.1\r\n\r\n", RefusalReason::NotConnect),
        ("connect api.anthropic.com:443 HTTP/1.1\r\n\r\n", RefusalReason::NotConnect),
        ("CONNECT api.anthropic.com HTTP/1.1\r\n\r\n", RefusalReason::Unreadable),
        ("CONNECT api.anthropic.com:443 HTTP/2\r\n\r\n", RefusalReason::Unreadable),
        ("CONNECT  api.anthropic.com:443 HTTP/1.1\r\n\r\n", RefusalReason::Unreadable),
        ("CONNECT api.anthropic.com:443\r\n\r\n", RefusalReason::Unreadable),
        ("\r\n\r\n", RefusalReason::Unreadable),
    ] {
        assert_eq!(refused(head), why, "{head:?}");
    }
}

#[test]
fn a_refusal_shows_its_target_printable_and_short() {
    let list = hosts(&["api.anthropic.com"]);
    let (target, _) = judge("CONNECT bad\u{1b}[31mhost.example:443 HTTP/1.1\r\n\r\n", &list).unwrap_err();
    assert_eq!(target, "bad[31mhost.example:443");
    assert_eq!(shown(&"a".repeat(500)).len(), TARGET_SHOWN_MAX);
    assert_eq!(shown("\u{7}\n"), "(empty)");
    let refusal = Refusal { target: "example.com:443".into(), reason: RefusalReason::NotListed, at: "t".into() };
    assert_eq!(refusal.action(), "connect to example.com:443");
}

#[test]
fn allowlist_names_are_host_names_only() {
    assert_eq!(normalize_host("Api.Anthropic.com."), Some("api.anthropic.com".into()));
    let long = "a".repeat(64);
    for bad in ["", ".", "a..b", "1.2.3.4", "::1", "[::1]", "a b", "a_b.com", "ex\u{e4}mple.com", "a@b.com", long.as_str()] {
        assert_eq!(normalize_host(bad), None, "{bad:?}");
    }
    let err = EgressGate::start_with(&["api.anthropic.com", "1.2.3.4"], nowhere(), unheard()).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    assert!(EgressGate::start_with(&[], nowhere(), unheard()).is_err());
}

#[test]
fn only_public_addresses_count() {
    for private in [
        "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "0.1.2.3",
        "192.0.0.8", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1",
        "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1",
        "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1",
    ] {
        assert!(!is_public(private.parse().unwrap()), "{private}");
    }
    for public in ["160.79.104.10", "8.8.8.8", "2607:6bc0::10", "::ffff:8.8.8.8", "64:ff9b::808:808"] {
        assert!(is_public(public.parse().unwrap()), "{public}");
    }
}

/// A server on loopback that echoes what it reads, standing in for the
/// provider: what the gate connects an allowed host to.
fn echo_server() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut read = stream.try_clone().unwrap();
                let mut write = stream;
                let _ = std::io::copy(&mut read, &mut write);
            });
        }
    });
    addr
}

/// A gate that allows `api.example.com`, resolved to `to`, and the
/// refusals it reported.
fn gate_to(to: Vec<SocketAddr>) -> (EgressGate, Arc<Mutex<Vec<Refusal>>>) {
    let reported = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&reported);
    let gate = EgressGate::start_with(
        &["api.example.com"],
        Box::new(move |host: &str, port: u16| -> std::io::Result<Vec<SocketAddr>> {
            assert_eq!((host, port), ("api.example.com", 443));
            Ok(to.clone())
        }),
        Box::new(move |r: &Refusal| sink.lock().push(r.clone())),
    )
    .unwrap();
    (gate, reported)
}

/// Send `head` (and `then`, without waiting) to `gate`; its status line and
/// the connection.
fn ask(gate: &EgressGate, head: &str, then: &[u8]) -> (String, BufReader<TcpStream>) {
    let mut stream = TcpStream::connect(gate.addr()).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    stream.write_all(head.as_bytes()).unwrap();
    stream.write_all(then).unwrap();
    let mut reader = BufReader::new(stream);
    let mut status = String::new();
    reader.read_line(&mut status).unwrap();
    (status.trim_end().to_string(), reader)
}

#[test]
fn an_allowed_host_gets_a_tunnel_that_passes_bytes_untouched() {
    let (gate, reported) = gate_to(vec![echo_server()]);
    assert!(gate.proxy_url().starts_with("http://127.0.0.1:"));
    assert_eq!(gate.hosts().to_vec(), vec!["api.example.com".to_string()]);
    // A TLS ClientHello's first bytes, sent before the answer: the gate
    // reads none of them and forwards them first.
    let hello = [0x16u8, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03];
    let (status, mut reader) = ask(&gate, "CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n", &hello);
    assert_eq!(status, "HTTP/1.1 200 Connection established");
    let mut blank = String::new();
    reader.read_line(&mut blank).unwrap();
    assert_eq!(blank, "\r\n");
    let mut echoed = [0u8; 11];
    reader.read_exact(&mut echoed).unwrap();
    assert_eq!(echoed, hello);
    let binary: Vec<u8> = (0u8..=255).collect();
    reader.get_mut().write_all(&binary).unwrap();
    let mut back = vec![0u8; 256];
    reader.read_exact(&mut back).unwrap();
    assert_eq!(back, binary);
    assert!(gate.refusals().is_empty() && reported.lock().is_empty());
}

#[test]
fn everything_else_is_refused_kept_and_reported() {
    let (gate, reported) = gate_to(vec![echo_server()]);
    for (head, status) in [
        ("CONNECT example.com:443 HTTP/1.1\r\n\r\n", "HTTP/1.1 403 Forbidden"),
        ("CONNECT api.example.com:22 HTTP/1.1\r\n\r\n", "HTTP/1.1 403 Forbidden"),
        ("GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\n\r\n", "HTTP/1.1 405 Method Not Allowed"),
        ("SSH-2.0-OpenSSH\r\n\r\n", "HTTP/1.1 400 Bad Request"),
    ] {
        let (answer, mut reader) = ask(&gate, head, &[]);
        assert_eq!(answer, status, "{head:?}");
        // Nothing follows: the gate closed the connection.
        let mut rest = Vec::new();
        let _ = reader.read_to_end(&mut rest);
        assert!(!String::from_utf8_lossy(&rest).contains("200"));
    }
    let kept: Vec<(String, RefusalReason)> = gate.refusals().into_iter().map(|r| (r.target, r.reason)).collect();
    assert_eq!(
        kept,
        vec![
            ("example.com:443".into(), RefusalReason::NotListed),
            ("api.example.com:22".into(), RefusalReason::WrongPort),
            ("http://api.example.com/".into(), RefusalReason::NotConnect),
            ("SSH-2.0-OpenSSH".into(), RefusalReason::Unreadable),
        ]
    );
    assert_eq!(reported.lock().len(), 4);
    assert!(gate.refused("example.com:443"));
    assert_eq!(gate.refused_count(), 4);
}

#[test]
fn a_head_that_never_ends_or_is_too_long_is_refused() {
    let (gate, _) = gate_to(vec![echo_server()]);
    // Exactly as long as the gate reads, with no end: all of it is read, so
    // the gate's close is a clean one.
    let prefix = "CONNECT api.example.com:443 HTTP/1.1\r\nX: ";
    let long = format!("{prefix}{}", "a".repeat(HEAD_MAX - prefix.len()));
    assert_eq!(long.len(), HEAD_MAX);
    let (answer, _) = ask(&gate, &long, &[]);
    assert_eq!(answer, "HTTP/1.1 400 Bad Request");
    // Cut off before the blank line.
    let mut stream = TcpStream::connect(gate.addr()).unwrap();
    stream.write_all(b"CONNECT api.example.com:443 HTTP/1.1\r\n").unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut answer = String::new();
    BufReader::new(stream).read_line(&mut answer).unwrap();
    assert_eq!(answer.trim_end(), "HTTP/1.1 400 Bad Request");
    assert!(gate.refusals().iter().all(|r| r.reason == RefusalReason::Unreadable));
}

#[test]
fn a_host_without_a_public_address_is_refused() {
    // The system resolver drops private addresses; this one has none left.
    let (gate, reported) = gate_to(Vec::new());
    let (answer, _) = ask(&gate, "CONNECT api.example.com:443 HTTP/1.1\r\n\r\n", &[]);
    assert_eq!(answer, "HTTP/1.1 403 Forbidden");
    assert_eq!(reported.lock()[0].reason, RefusalReason::NoPublicAddress);
    assert_eq!(gate.provider_address(), None);
}

#[test]
fn a_probe_s_refusal_is_kept_but_not_reported_and_reports_are_capped() {
    let (gate, reported) = gate_to(vec![echo_server()]);
    gate.expect_refusal("probe-1.invalid:443");
    let (answer, _) = ask(&gate, "CONNECT probe-1.invalid:443 HTTP/1.1\r\n\r\n", &[]);
    assert_eq!(answer, "HTTP/1.1 403 Forbidden");
    assert!(gate.refused("probe-1.invalid:443"));
    assert!(reported.lock().is_empty());
    for i in 0..REPORTED_MAX + 5 {
        let _ = ask(&gate, &format!("CONNECT host-{i}.example:443 HTTP/1.1\r\n\r\n"), &[]);
    }
    assert_eq!(reported.lock().len(), REPORTED_MAX);
    assert_eq!(gate.refused_count(), REPORTED_MAX + 6);
}

#[test]
fn the_provider_address_prefers_ipv4() {
    let v6: SocketAddr = "[2607:6bc0::10]:443".parse().unwrap();
    let v4: SocketAddr = "160.79.104.10:443".parse().unwrap();
    let (gate, _) = gate_to(vec![v6, v4]);
    assert_eq!(gate.provider_address(), Some(v4));
    let (gate, _) = gate_to(vec![v6]);
    assert_eq!(gate.provider_address(), Some(v6));
}

#[test]
fn stopping_the_gate_closes_its_tunnels_and_its_port() {
    let (gate, _) = gate_to(vec![echo_server()]);
    let addr = gate.addr();
    let (status, mut reader) = ask(&gate, "CONNECT api.example.com:443 HTTP/1.1\r\n\r\n", &[]);
    assert_eq!(status, "HTTP/1.1 200 Connection established");
    let mut blank = String::new();
    reader.read_line(&mut blank).unwrap();
    drop(gate);
    let started = Instant::now();
    let mut rest = Vec::new();
    let _ = reader.read_to_end(&mut rest);
    assert!(started.elapsed() < Duration::from_secs(5), "the tunnel was closed");
    assert!(TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_err(), "nothing listens there any more");
}

#[test]
fn claude_code_is_gated_with_its_documented_switches() {
    let env = claude_code_env("tok");
    let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    assert_eq!(get(CLAUDE_CODE_TOKEN_VAR), Some("tok"));
    assert_eq!(get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"), Some("1"));
    assert_eq!(get("DISABLE_TELEMETRY"), Some("1"));
    assert_eq!(get("ENABLE_CLAUDEAI_MCP_SERVERS"), Some("false"));
    assert_eq!(get("CLAUDE_CODE_CERT_STORE"), Some("bundled"));
    assert_eq!(get("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"), Some("1"));
    // No proxy variable but the one the gate sets.
    assert!(env.iter().all(|(k, _)| !k.to_ascii_lowercase().contains("proxy")));
    assert_eq!(proxy_env("http://127.0.0.1:9"), vec![("HTTPS_PROXY".to_string(), "http://127.0.0.1:9".to_string())]);

    let mut args = vec!["-p".to_string(), "--disallowedTools".to_string(), "AskUserQuestion,WebFetch".to_string()];
    gate_claude_args(&mut args);
    gate_claude_args(&mut args);
    assert_eq!(args.iter().filter(|a| *a == "--strict-mcp-config").count(), 1);
    assert_eq!(args.iter().filter(|a| *a == "--disallowedTools").count(), 1);
    assert_eq!(args[2], "AskUserQuestion,WebFetch,WebSearch,mcp__*");
    assert_eq!(args.iter().filter(|a| *a == "--setting-sources").count(), 1);
    let mut bare = vec!["-p".to_string()];
    gate_claude_args(&mut bare);
    assert_eq!(bare, ["-p", "--strict-mcp-config", "--setting-sources", "user", "--disallowedTools", "WebFetch,WebSearch,mcp__*"]);
    // A wider source list is narrowed to the stage's own user settings.
    let mut wide = vec!["--setting-sources".to_string(), "user,project,local".to_string()];
    gate_claude_args(&mut wide);
    assert_eq!(wide[..2], ["--setting-sources", "user"]);
}

#[test]
fn only_claude_code_with_its_token_can_be_gated() {
    assert_eq!(cli_refusal(CliDialect::Claude, true), None);
    assert!(cli_refusal(CliDialect::Claude, false).unwrap().contains("Keychain"));
    assert!(cli_refusal(CliDialect::Codex, true).unwrap().contains("Codex"));
    assert_eq!(gated_hosts(CliDialect::Claude), Some(CLAUDE_CODE_HOSTS));
    assert_eq!(gated_hosts(CliDialect::Codex), None);
    assert!(CLAUDE_CODE_HOSTS.iter().all(|h| normalize_host(h).as_deref() == Some(*h)));
}
