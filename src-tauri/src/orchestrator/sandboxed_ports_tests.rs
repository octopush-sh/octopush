//! Which local ports a command of a Claude Code stage reaches under Claude
//! Code's own sandbox, asked of the real CLI on a Mac (#2127). It gets the
//! arguments the app builds, a home of its own and a stand-in for the API that
//! asks for one Bash command. That command calls each port, and both what it
//! printed and what each server saw are checked.

use super::cli_runner::{build_cli_args, inner_sandbox_on, open_workspace_ports, CliDialect, LocalPorts};
use crate::workspace_ports::{PortBlock, BLOCK_SIZE, RANGE_END, RANGE_START};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The pinned `claude` (`tests/claude-code-cli`). CI's `backend` job installs
/// it and names it here: without it the test fails there. On a developer's Mac
/// it is left out.
const CLAUDE: &str = "OCTOPUSH_TEST_CLAUDE";

/// A server that answers with a word of its own and counts who connects.
struct Server {
    port: u16,
    word: String,
    seen: Arc<AtomicUsize>,
}

impl Server {
    /// On IPv4 and, where there is one, on the IPv6 loopback, as `localhost`
    /// may name either. `None` when the port is taken.
    fn on(port: u16) -> Option<Server> {
        let server = Server { port, word: uuid::Uuid::new_v4().simple().to_string(), seen: Arc::default() };
        let mut listeners = vec![TcpListener::bind((Ipv4Addr::LOCALHOST, port)).ok()?];
        match TcpListener::bind((Ipv6Addr::LOCALHOST, port)) {
            Ok(listener) => listeners.push(listener),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return None,
            Err(_) => {}
        }
        for listener in listeners {
            let (word, seen) = (server.word.clone(), server.seen.clone());
            std::thread::spawn(move || {
                for mut stream in listener.incoming().flatten() {
                    seen.fetch_add(1, Ordering::SeqCst);
                    let _ = stream.read(&mut [0; 2048]);
                    let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{word}", word.len());
                }
            });
        }
        Some(server)
    }
}

/// Two free blocks, the last of the range first, each with a server on its
/// first and its last port.
fn two_blocks() -> ([PortBlock; 2], Vec<Server>) {
    let mut found = Vec::new();
    for base in (RANGE_START..RANGE_END).step_by(BLOCK_SIZE as usize).rev() {
        if let (Some(first), Some(last)) = (Server::on(base), Server::on(base + BLOCK_SIZE - 1)) {
            found.push((PortBlock::new(base), [first, last]));
        }
        if let [(own, _), (other, _)] = found[..] {
            return ([own, other], found.into_iter().flat_map(|(_, servers)| servers).collect());
        }
    }
    panic!("no two free port blocks");
}

/// A stand-in for the API: asks for `command` in Bash, then ends the turn
/// once the answer is back. Its address.
fn api(command: String) -> String {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let command = command.clone();
            std::thread::spawn(move || answer(stream, &command));
        }
    });
    address
}

fn answer(mut stream: TcpStream, command: &str) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let (mut ask, mut length) = (String::new(), 0);
    reader.read_line(&mut ask)?;
    loop {
        let mut header = String::new();
        reader.read_line(&mut header)?;
        if header.trim().is_empty() {
            break;
        }
        if let Some(n) = header.to_ascii_lowercase().strip_prefix("content-length:") {
            length = n.trim().parse().unwrap_or(0);
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let body = serde_json::from_slice::<Value>(&body).unwrap_or_default();
    let (status, reply) = match ask.split(['?', ' ']).nth(1) {
        Some("/v1/messages") => ("200 OK", turn(&body, command)),
        _ => ("404 Not Found", String::new()),
    };
    write!(stream, "HTTP/1.1 {status}\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len())
}

/// One reply as the API streams it.
fn turn(body: &Value, command: &str) -> String {
    let has = |list: &Value, key: &str, value: &str| list.as_array().is_some_and(|l| l.iter().any(|x| x[key] == value));
    let answered = body["messages"].as_array().is_some_and(|all| all.iter().any(|m| has(&m["content"], "type", "tool_result")));
    let (block, delta, stop) = if has(&body["tools"], "name", "Bash") && !answered {
        let input = json!({ "command": command, "description": "Call the ports" }).to_string();
        (json!({"type": "tool_use", "id": "toolu_sample", "name": "Bash", "input": {}}), json!({"type": "input_json_delta", "partial_json": input}), "tool_use")
    } else {
        (json!({"type": "text", "text": ""}), json!({"type": "text_delta", "text": "Done."}), "end_turn")
    };
    let usage = json!({"input_tokens": 1, "output_tokens": 1});
    let message = json!({"id": "msg_sample", "type": "message", "role": "assistant", "model": "sample", "content": [], "stop_reason": null, "stop_sequence": null, "usage": usage});
    let events = [
        json!({"type": "message_start", "message": message}),
        json!({"type": "content_block_start", "index": 0, "content_block": block}),
        json!({"type": "content_block_delta", "index": 0, "delta": delta}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": null}, "usage": usage}),
        json!({"type": "message_stop"}),
    ];
    events.iter().map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap())).collect()
}

/// What a stage's Bash command prints, with `user` as the user's own settings
/// and `args` as the app built them.
fn run_stage(claude: &Path, user: &Value, args: &[String], command: String) -> String {
    let home = tempfile::tempdir().unwrap();
    let at = |name: &str| home.path().join(name);
    for dir in [".claude", "work", "bin"] {
        std::fs::create_dir(at(dir)).unwrap();
    }
    std::fs::write(at(".claude/settings.json"), user.to_string()).unwrap();
    // The CLI looks for a sign-in in the keychain: there is none.
    std::fs::write(at("bin/security"), "#!/bin/sh\nexit 44\n").unwrap();
    let mode = std::os::unix::fs::PermissionsExt::from_mode(0o755);
    std::fs::set_permissions(at("bin/security"), mode).unwrap();
    let mut stage = Command::new(claude)
        .args(args)
        .current_dir(at("work"))
        .env_clear()
        .env("HOME", home.path())
        .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", at("bin").display()))
        .env("SHELL", if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/bash" })
        .env("ANTHROPIC_BASE_URL", api(command))
        .env("ANTHROPIC_API_KEY", "sample")
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("CLAUDE_CODE_TMPDIR", home.path())
        .envs((!cfg!(target_os = "macos")).then_some(("IS_SANDBOX", "1")))
        .stdin(Stdio::piped())
        .stdout(std::fs::File::create(at("out")).unwrap())
        .stderr(std::fs::File::create(at("err")).unwrap())
        .spawn()
        .unwrap();
    stage.stdin.take().unwrap().write_all(b"Call the ports.").unwrap();
    let started = Instant::now();
    while stage.try_wait().unwrap().is_none() {
        if started.elapsed() > Duration::from_secs(120) {
            let _ = stage.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = stage.wait();
    let (out, err) = (std::fs::read_to_string(at("out")).unwrap(), std::fs::read_to_string(at("err")).unwrap());
    let results = out.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter(|event| event["type"] == "user");
    let printed = results.flat_map(|event| event["message"]["content"].as_array().cloned().unwrap_or_default()).find(|b| b["type"] == "tool_result");
    printed.and_then(|b| Some(b["content"].as_str()?.to_string())).unwrap_or_else(|| panic!("the command never ran:\n{out}\n{err}"))
}

fn pinned_claude() -> Option<PathBuf> {
    let named = std::env::var_os(CLAUDE).map(PathBuf::from);
    let owed = cfg!(target_os = "macos") && std::env::var_os("CI").is_some();
    assert!(named.is_some() || !owed, "{CLAUDE} isn't set: ci.yml installs the pinned Claude Code before `cargo test`");
    named
}

/// The two controls matter: without them, a sandbox that never started or a
/// server that is down would read as the answer we want.
#[test]
fn a_sandboxed_stage_reaches_its_own_ports_and_no_others() {
    let Some(claude) = pinned_claude() else { return };
    let version = Command::new(&claude).arg("--version").env("HOME", "/nonexistent").output().unwrap();
    let version = String::from_utf8_lossy(&version.stdout).split_whitespace().next().unwrap_or_default().to_string();
    let ([own, other], servers) = two_blocks();
    let on = |network: Value| json!({"sandbox": {"enabled": true, "network": network}});
    // Per case: the user's settings, the block the app lists, whether each
    // server answers (the first and last port of our block, then of the
    // other), and whether a server can be started on our block.
    let cases = [
        ("no sandbox", json!({}), Some(own), [true; 4], true),
        ("a sandbox with no ports listed", on(json!({})), None, [false; 4], false),
        ("our ports listed", on(json!({})), Some(own), [true, true, false, false], false),
        ("the user lists one of the others", on(json!({"allowLocalPorts": [other.base]})), Some(own), [true, true, true, false], false),
        ("the user opens every port", on(json!({"allowLocalBinding": true})), Some(own), [true; 4], true),
    ];
    // Only macOS has that sandbox without installing anything.
    let cases = if cfg!(target_os = "macos") { &cases[..] } else { &cases[..1] };
    for (name, user, block, reached, starts) in cases {
        let mut args = build_cli_args("sample", "", 5, false);
        let sandboxed = inner_sandbox_on(std::slice::from_ref(user));
        let opened = open_workspace_ports(CliDialect::Claude, "none", sandboxed, Some(&version), *block, &mut args);
        assert_eq!(opened, block.filter(|_| sandboxed).map_or(LocalPorts::NotNeeded, LocalPorts::Opened), "{name}, on {version}");
        let hosts = ["127.0.0.1", "localhost"];
        let mut lines: Vec<String> = Vec::new();
        for host in hosts {
            lines.extend(servers.iter().map(|s| format!("echo \"{host}:{0} $(curl -s -m 10 --noproxy '*' http://{host}:{0}/)\"", s.port)));
        }
        let start = format!("print IO::Socket::INET->new(LocalAddr => \"127.0.0.1\", LocalPort => {}, Listen => 1) ? \"yes\" : \"no\"", own.base + 4);
        lines.push(format!("echo \"start $(perl -MIO::Socket::INET -e '{start}')\""));
        servers.iter().for_each(|s| s.seen.store(0, Ordering::SeqCst));

        let printed = run_stage(&claude, user, &args, lines.join("\n"));
        let mut expected: Vec<String> = Vec::new();
        for host in hosts {
            expected.extend(servers.iter().zip(reached).map(|(s, yes)| format!("{host}:{} {}", s.port, if *yes { &s.word } else { "" })));
        }
        expected.push(format!("start {}", if *starts { "yes" } else { "no" }));
        let printed: Vec<&str> = printed.lines().map(str::trim_end).collect();
        assert_eq!(printed, expected.iter().map(|l| l.trim_end()).collect::<Vec<_>>(), "{name}: what the command printed");
        let saw: Vec<bool> = servers.iter().map(|s| s.seen.load(Ordering::SeqCst) > 0).collect();
        assert_eq!(saw, reached, "{name}: which servers saw it");
    }
}
