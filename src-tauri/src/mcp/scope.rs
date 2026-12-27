//! Which MCP servers a Talk conversation may use, and what the registry knows
//! about each one: the Companion's "can use" chips.
//!
//! Kept apart from `mod.rs`, which owns the transport and the registry's life
//! cycle. Nothing here starts, stops or resets a server: discovery only leaves
//! out the servers a conversation switched off, and the status read spawns
//! nothing.

use super::skills::McpSkillInfo;
use super::{sort_tools, McpRegistry, McpServerConfig, McpToolInfo};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// Emitted after Settings saves the MCP config (`save_mcp_config`).
pub const CONFIG_CHANGED_EVENT: &str = "mcp://config-changed";
/// Emitted when what the registry knows about a server may have changed:
/// Settings' Reconnect, a turn's discovery starting (or failing to start)
/// servers, or a background skill listing changing what a server lists
/// (`McpRegistry::on_status_change`, wired in the app's setup).
pub const STATUS_CHANGED_EVENT: &str = "mcp://status-changed";

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpServerState {
    /// Running, started with the config on disk now.
    Connected,
    /// Not started yet, or stopped since (a save, Reconnect, a broken pipe):
    /// the next use starts it.
    Idle,
    /// Its last start with this config failed; turns skip it until the
    /// config changes or the user reconnects it.
    Failed,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub name: String,
    pub state: McpServerState,
    /// How many tools it offers, when connected. Read from the registry's
    /// entry, so the status never waits on a call or a skills page.
    pub tools: Option<usize>,
    /// The first line of why it failed, when it did.
    pub reason: Option<String>,
    /// The skills it lists over the skills extension, by label (empty when
    /// it serves none, isn't connected, or its first listing hasn't ended).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<McpSkillInfo>,
}

impl McpRegistry {
    /// [`Self::list_tools`] without the servers in `off`. A server switched
    /// off in a conversation is never started for it, so a broken one costs
    /// that conversation nothing. In [`sort_tools`] order, so the tool list
    /// of every turn and every sub-agent is the same bytes while the config
    /// is unchanged. A server's skill list whose `ttlMs` passed is read
    /// again in the background from here; the discovery never waits for a
    /// listing, nor for a call in flight.
    pub fn list_tools_except(&self, worktree: &Path, off: &HashSet<String>) -> Vec<McpToolInfo> {
        let mut out = Vec::new();
        for (name, cfg) in self.sorted_configs(worktree) {
            if off.contains(&name) {
                continue;
            }
            match self.ensure(&name, &cfg) {
                Ok((conn, _)) => {
                    self.refresh_skills_if_due(&name, &conn);
                    out.extend(self.tools_of(&name, &conn));
                }
                Err(e) => tracing::warn!(server = %name, error = %e, "MCP server unavailable; skipping"),
            }
        }
        sort_tools(&mut out);
        out
    }

    /// The tools of only the servers in `only` (a Direct stage's choice), in
    /// [`sort_tools`] order, and why each chosen server gave none: it isn't
    /// in `pinned` (the run's Settings servers, fixed when it was created),
    /// or it failed to start (the reason redacted as every start failure
    /// is). Reads no file, so no `.claude/mcp.json` can add or redefine a
    /// server here. The other servers are never started.
    pub fn list_tools_of(
        &self,
        pinned: &HashMap<String, McpServerConfig>,
        only: &[String],
    ) -> (Vec<McpToolInfo>, Vec<(String, String)>) {
        let mut out = Vec::new();
        let mut missing = Vec::new();
        let mut wanted: Vec<&String> = only.iter().collect();
        wanted.sort();
        wanted.dedup();
        for name in wanted {
            let Some(cfg) = pinned.get(name) else {
                let why = "it isn't among the Settings servers pinned when this run was created";
                missing.push((name.clone(), why.to_string()));
                continue;
            };
            match self.ensure(name, cfg) {
                Ok((conn, _)) => out.extend(self.tools_of(name, &conn)),
                Err(e) => missing.push((name.clone(), e.trim().lines().next().unwrap_or("").trim().to_string())),
            }
        }
        sort_tools(&mut out);
        (out, missing)
    }

    /// Whether every tool of each server in `only` is known to be marked
    /// read-only (#1956): each runs on its config in `pinned` and every tool
    /// it listed carries `readOnlyHint: true`. Spawns nothing, so a server
    /// not started yet, or started on another config, counts as writing.
    pub fn known_read_only(&self, pinned: &HashMap<String, McpServerConfig>, only: &[String]) -> bool {
        let conns = self.conns.lock();
        only.iter().all(|name| {
            pinned
                .get(name)
                .and_then(|cfg| conns.get(name.as_str()).filter(|e| &e.cfg == cfg))
                .is_some_and(|e| e.tools.iter().all(|t| t.read_only))
        })
    }

    /// Every server it may start for `worktree` (Settings ∪ approved project), sorted, with
    /// what this session knows about it. Reads the registry only: it spawns
    /// nothing, and takes one registry lock at a time and never a
    /// connection's own lock (a call in flight can hold that for a minute).
    pub fn status(&self, worktree: &Path) -> Vec<McpServerStatus> {
        self.status_of(&self.configs(worktree))
    }

    /// [`Self::status`] of the servers in `cfgs` (Settings' own, for a
    /// Direct stage's chips).
    pub fn status_of(&self, cfgs: &HashMap<String, McpServerConfig>) -> Vec<McpServerStatus> {
        let mut names: Vec<&String> = cfgs.keys().collect();
        names.sort();
        // A connection or failure counts only for the config on disk now: one
        // left from an edited entry is replaced on the next use.
        // Both come from the entry, never the connection's lock; the skill
        // list has its own, held only to read or replace it.
        let live: HashMap<&str, (Option<usize>, Vec<McpSkillInfo>)> = {
            let conns = self.conns.lock();
            names
                .iter()
                .filter_map(|n| {
                    let e = conns.get(n.as_str()).filter(|e| e.cfg == cfgs[*n])?;
                    Some((n.as_str(), (Some(e.tools.len()), e.skills.skills())))
                })
                .collect()
        };
        let failed: HashMap<&str, String> = {
            let failed = self.failed.lock();
            names
                .iter()
                .filter_map(|n| {
                    let f = failed.get(n.as_str()).filter(|f| f.cfg == cfgs[*n])?;
                    Some((n.as_str(), f.reason.trim().lines().next().unwrap_or("").trim().to_string()))
                })
                .collect()
        };
        names
            .into_iter()
            .map(|n| {
                let (state, tools, reason, skills) = if let Some((tools, skills)) = live.get(n.as_str()) {
                    (McpServerState::Connected, *tools, None, skills.clone())
                } else if let Some(reason) = failed.get(n.as_str()) {
                    (McpServerState::Failed, None, Some(reason.clone()), Vec::new())
                } else {
                    (McpServerState::Idle, None, None, Vec::new())
                };
                McpServerStatus { name: n.clone(), state, tools, reason, skills }
            })
            .collect()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::mcp::McpServerConfig;
    use std::sync::Arc;

    // Answers the handshake with two tools; never answers a call.
    const TWO_TOOLS: &str = r#"#!/usr/bin/env bash
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"docs","version":"0"}}}\n' "$id" ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"search","inputSchema":{"type":"object"}},{"name":"read","inputSchema":{"type":"object"}}]}}\n' "$id" ;;
  esac
done
"#;

    /// Write `servers` as `dir`'s project-level `.claude/mcp.json`.
    fn write_servers(dir: &Path, servers: &[(&str, McpServerConfig)]) {
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        let map: HashMap<&str, &McpServerConfig> = servers.iter().map(|(n, c)| (*n, c)).collect();
        std::fs::write(dir.join(".claude/mcp.json"), serde_json::json!({ "mcpServers": map }).to_string()).unwrap();
    }

    fn of<'a>(all: &'a [McpServerStatus], name: &str) -> &'a McpServerStatus {
        all.iter().find(|s| s.name == name).unwrap_or_else(|| panic!("{name} missing from {all:?}"))
    }

    #[test]
    fn a_connected_server_reports_its_tools_until_it_is_reset() {
        use std::os::unix::fs::PermissionsExt;
        let wt = tempfile::tempdir().unwrap();
        let script = wt.path().join("docs.sh");
        std::fs::write(&script, TWO_TOOLS).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cfg = McpServerConfig {
            command: "bash".into(),
            args: vec![script.to_string_lossy().into_owned()],
            ..Default::default()
        };
        write_servers(wt.path(), &[("docs-server", cfg)]);
        let reg = McpRegistry::trusting_projects();

        let tools = reg.list_tools_except(wt.path(), &HashSet::new());
        // By tool name, not the server's listed order (`sort_tools`).
        assert_eq!(tools.iter().map(|t| t.namespaced.as_str()).collect::<Vec<_>>(), vec!["mcp__docs-server__read", "mcp__docs-server__search"]);
        let status = reg.status(wt.path());
        assert_eq!(
            status,
            vec![McpServerStatus {
                name: "docs-server".into(),
                state: McpServerState::Connected,
                tools: Some(2),
                reason: None,
                skills: vec![]
            }]
        );

        reg.reset_server("docs-server");
        assert_eq!(of(&reg.status(wt.path()), "docs-server").state, McpServerState::Idle);
    }

    // Answers `2024-11-05`, declares the skills extension and serves two
    // skills over two pages, in the spec's entry shape. `TTL` is spliced into
    // the first page's result, and `HANG` runs before its answer (`continue`
    // leaves it unanswered). Logs each `initialize` line, each listing, each
    // cancellation and each call.
    const SKILLS_SERVER: &str = r#"#!/usr/bin/env bash
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' "$line" >> "$LOG"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{},"resources":{},"extensions":{"io.modelcontextprotocol/skills":{}}},"serverInfo":{"name":"docs","version":"0"}}}\n' "$id" ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"search","inputSchema":{"type":"object"}}]}}\n' "$id" ;;
    *'"method":"tools/call"'*)
      echo called >> "$LOG"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"found it"}]}}\n' "$id" ;;
    *'"method":"notifications/cancelled"'*)
      echo cancelled >> "$LOG" ;;
    *'"method":"skills/list"'*'"cursor":"p2"'*)
      echo listed >> "$LOG"
      printf '{"jsonrpc":"2.0","id":%s,"result":{"skills":[{"uri":"skill://onboarding/SKILL.md","frontmatter":{"name":"onboarding","description":"Walk a new hire through the repo"},"resources":[{"uri":"skill://onboarding/SKILL.md","digest":"sha256:0","size":10}]}]}}\n' "$id" ;;
    *'"method":"skills/list"'*)
      echo listed >> "$LOG"
      HANG
      printf '{"jsonrpc":"2.0","id":%s,"result":{"skills":[{"uri":"skill://release-notes/SKILL.md","frontmatter":{"name":"release-notes","description":"Write the notes for a tag"},"resources":"dynamic"}],"nextCursor":"p2"TTL}}\n' "$id" ;;
  esac
done
"#;

    fn skills_server(ttl: &str, hang: &str) -> String {
        SKILLS_SERVER.replace("TTL", ttl).replace("HANG", hang)
    }

    // Serves no skills. `refuse`: an `initialize` that declares the skills
    // extension gets a JSON-RPC error, the plain one an answer; `plain`:
    // every `initialize` is answered. Logs each `initialize` and listing.
    fn legacy_server(answer: &str) -> String {
        let first = match answer {
            "refuse" => r#"printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32602,"message":"Invalid params"}}\n' "$id""#,
            _ => PLAIN_INIT,
        };
        format!(
            r#"#!/usr/bin/env bash
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*'io.modelcontextprotocol/skills'*)
      printf '%s\n' "$line" >> "$LOG"
      {first} ;;
    *'"method":"initialize"'*)
      printf '%s\n' "$line" >> "$LOG"
      {PLAIN_INIT} ;;
    *'"method":"tools/list"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"tools":[]}}}}\n' "$id" ;;
    *'"method":"skills/list"'*)
      echo listed >> "$LOG"
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"skills":[]}}}}\n' "$id" ;;
  esac
done
"#
        )
    }
    const PLAIN_INIT: &str = r#"printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"old","version":"0"}}}\n' "$id""#;

    /// `script` as the worktree's only server, `docs`, logging to the
    /// returned path.
    fn one_server(wt: &Path, script: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = wt.join("server.sh");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let log = wt.join("server.log");
        let cfg = McpServerConfig {
            command: "bash".into(),
            args: vec![path.to_string_lossy().into_owned()],
            env: [("LOG".to_string(), log.to_string_lossy().into_owned())].into(),
            ..Default::default()
        };
        write_servers(wt, &[("docs", cfg)]);
        log
    }

    fn log_of(log: &Path) -> Vec<String> {
        std::fs::read_to_string(log).unwrap_or_default().lines().map(str::to_string).collect()
    }

    /// How many lines of `log` are `word`.
    fn count(log: &Path, word: &str) -> usize {
        log_of(log).iter().filter(|l| *l == word).count()
    }

    /// The `initialize` requests `log` recorded.
    fn offers(log: &Path) -> Vec<String> {
        log_of(log).into_iter().filter(|l| l.contains(r#""method":"initialize""#)).collect()
    }

    /// Wait, up to 10 seconds, until `done` holds.
    fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !done() {
            assert!(std::time::Instant::now() < end, "timed out waiting for {what}");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    fn a_server_that_declares_skills_lists_them_in_the_background_once_it_started() {
        let wt = tempfile::tempdir().unwrap();
        let log = one_server(wt.path(), &skills_server("", ""));
        let reg = McpRegistry::trusting_projects();
        let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let t = Arc::clone(&told);
        reg.on_status_change(move || {
            t.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        // Idle: nothing started, no skills.
        assert!(of(&reg.status(wt.path()), "docs").skills.is_empty());

        let tools = reg.list_tools_except(wt.path(), &HashSet::new());
        assert_eq!(tools.len(), 1, "skills never become tools");
        wait_until("both pages", || of(&reg.status(wt.path()), "docs").skills.len() == 2);
        let status = reg.status(wt.path());
        let docs = of(&status, "docs");
        assert_eq!(docs.tools, Some(1));
        let listed: Vec<(&str, &str, &str, &str)> = docs
            .skills
            .iter()
            .map(|s| (s.server.as_str(), s.label.as_str(), s.uri.as_str(), s.description.as_str()))
            .collect();
        assert_eq!(
            listed,
            [
                ("docs", "onboarding", "skill://onboarding/SKILL.md", "Walk a new hire through the repo"),
                ("docs", "release-notes", "skill://release-notes/SKILL.md", "Write the notes for a tag"),
            ]
        );
        wait_until("the app to be told", || told.load(std::sync::atomic::Ordering::SeqCst) == 1);
        // One offer: 2024-11-05, declaring the extension.
        let sent = offers(&log);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].contains(r#""protocolVersion":"2024-11-05""#), "{}", sent[0]);
        assert!(sent[0].contains(r#""extensions":{"io.modelcontextprotocol/skills":{}}"#), "{}", sent[0]);
        assert_eq!(count(&log, "listed"), 2);

        // No TTL: the list holds for the connection's life.
        reg.list_tools_except(wt.path(), &HashSet::new());
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(count(&log, "listed"), 2);
        assert_eq!(told.load(std::sync::atomic::Ordering::SeqCst), 1, "told once: nothing changed since");
        // A server off in the conversation is never started for it.
        reg.reset_server("docs");
        reg.list_tools_except(wt.path(), &["docs".to_string()].into());
        assert!(of(&reg.status(wt.path()), "docs").skills.is_empty());
    }

    #[test]
    fn a_list_past_its_ttl_is_read_again_in_the_background_at_the_next_discovery() {
        let wt = tempfile::tempdir().unwrap();
        let log = one_server(wt.path(), &skills_server(r#","ttlMs":0"#, ""));
        let reg = McpRegistry::trusting_projects();
        // The server logs a page when it reads the request, before the
        // listing has read the answer and ended; a discovery while it runs
        // rightly starts none. So each step waits for the listing to end.
        let ended = || reg.conns.lock().get("docs").is_some_and(|e| e.skills.due(std::time::Instant::now()));
        reg.list_tools_except(wt.path(), &HashSet::new());
        wait_until("the first listing", || ended() && of(&reg.status(wt.path()), "docs").skills.len() == 2);
        assert_eq!(count(&log, "listed"), 2);
        // A TTL of 0 has passed: each discovery starts one more listing.
        reg.list_tools_except(wt.path(), &HashSet::new());
        wait_until("the second listing", || count(&log, "listed") == 4 && ended());
        reg.list_tools_except(wt.path(), &HashSet::new());
        wait_until("the third listing", || count(&log, "listed") == 6 && ended());
        assert_eq!(of(&reg.status(wt.path()), "docs").skills.len(), 2, "its skills");
    }

    #[test]
    fn a_listing_that_hangs_holds_neither_the_start_nor_the_discovery() {
        let wt = tempfile::tempdir().unwrap();
        let log = one_server(wt.path(), &skills_server("", "continue"));
        let reg = McpRegistry::trusting_projects().with_skills_page_timeout(std::time::Duration::from_secs(2));

        let tools = reg.list_tools_except(wt.path(), &HashSet::new());
        assert_eq!(tools.iter().map(|t| t.namespaced.as_str()).collect::<Vec<_>>(), ["mcp__docs__search"]);
        // Back before the page's two seconds were up, and started.
        assert_eq!(count(&log, "cancelled"), 0, "the discovery didn't wait for the listing");
        let status = reg.status(wt.path());
        assert_eq!(of(&status, "docs").state, McpServerState::Connected);
        assert_eq!(of(&status, "docs").tools, Some(1));
        assert!(of(&status, "docs").skills.is_empty());

        // The page times out and is cancelled; the server keeps running.
        wait_until("the cancellation", || count(&log, "cancelled") == 1);
        let out = reg.call(wt.path(), "mcp__docs__search", &serde_json::json!({})).unwrap();
        assert!(out.contains("found it"), "{out}");
        assert_eq!(of(&reg.status(wt.path()), "docs").state, McpServerState::Connected);
        assert!(of(&reg.status(wt.path()), "docs").skills.is_empty());
        // A first listing that failed isn't tried again on this connection.
        reg.list_tools_except(wt.path(), &HashSet::new());
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(count(&log, "listed"), 1);
    }

    #[test]
    fn a_server_that_refuses_the_declaration_or_declares_nothing_is_never_asked_for_skills() {
        for answer in ["refuse", "plain"] {
            let wt = tempfile::tempdir().unwrap();
            let log = one_server(wt.path(), &legacy_server(answer));
            let reg = McpRegistry::trusting_projects();
            reg.list_tools_except(wt.path(), &HashSet::new());
            std::thread::sleep(std::time::Duration::from_millis(300));
            let status = reg.status(wt.path());
            assert_eq!(of(&status, "docs").state, McpServerState::Connected, "{answer}");
            assert!(of(&status, "docs").skills.is_empty(), "{answer}");
            assert_eq!(count(&log, "listed"), 0, "{answer}: skills/list was never sent");
            let sent = offers(&log);
            assert!(sent.iter().all(|l| l.contains(r#""protocolVersion":"2024-11-05""#)), "{answer}: {sent:?}");
            assert!(sent[0].contains("io.modelcontextprotocol/skills"), "{answer}: {sent:?}");
            match answer {
                // Asked again with what every server got before.
                "refuse" => {
                    assert_eq!(sent.len(), 2, "{sent:?}");
                    assert!(sent[1].contains(r#""capabilities":{}"#), "{}", sent[1]);
                }
                _ => assert_eq!(sent.len(), 1, "{sent:?}"),
            }
        }
    }

    /// Four servers, each listing its tools out of name order.
    fn four_servers(wt: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let script = wt.join("three.sh");
        std::fs::write(&script, TWO_TOOLS.replace(
            r#"[{"name":"search","inputSchema":{"type":"object"}},{"name":"read","inputSchema":{"type":"object"}}]"#,
            r#"[{"name":"write","description":"w","inputSchema":{"type":"object","properties":{"b":{"type":"string"},"a":{"type":"string"}}}},{"name":"search","inputSchema":{"type":"object"}},{"name":"read","inputSchema":{"type":"object"}}]"#,
        ))
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cfg = McpServerConfig { command: "bash".into(), args: vec![script.to_string_lossy().into_owned()], ..Default::default() };
        write_servers(wt, &[("zeta", cfg.clone()), ("alpha", cfg.clone()), ("mid", cfg.clone()), ("beta", cfg)]);
    }

    #[test]
    fn mcp_tool_order_is_the_same_on_every_rebuild() {
        let wt = tempfile::tempdir().unwrap();
        four_servers(wt.path());
        let reg = McpRegistry::trusting_projects();
        let names = |tools: &[McpToolInfo]| tools.iter().map(|t| t.namespaced.clone()).collect::<Vec<_>>();
        let first = names(&reg.list_tools_except(wt.path(), &HashSet::new()));
        let mut expected = Vec::new();
        for server in ["alpha", "beta", "mid", "zeta"] {
            for tool in ["read", "search", "write"] {
                expected.push(format!("mcp__{server}__{tool}"));
            }
        }
        assert_eq!(first, expected);
        // The config map is rebuilt (with a fresh hash order) on every call.
        for _ in 0..20 {
            assert_eq!(names(&reg.list_tools_except(wt.path(), &HashSet::new())), first);
        }
        assert_eq!(names(&reg.list_tools(wt.path())), first, "Settings' listing too");
        // A server switched off just drops out; the rest keep their order.
        let off: HashSet<String> = ["beta".to_string()].into();
        let without: Vec<String> = first.iter().filter(|n| !n.starts_with("mcp__beta__")).cloned().collect();
        assert_eq!(names(&reg.list_tools_except(wt.path(), &off)), without);
    }

    #[test]
    fn a_stage_gets_only_the_servers_it_chose() {
        let wt = tempfile::tempdir().unwrap();
        four_servers(wt.path());
        // The run's pinned servers: three of the four. `zeta` is defined by
        // the worktree's `.claude/mcp.json` only.
        let mut pinned = crate::mcp::project_config(wt.path());
        pinned.remove("zeta");
        let reg = McpRegistry::trusting_projects();
        let chosen = vec!["mid".to_string(), "gone".to_string(), "alpha".to_string(), "zeta".to_string()];
        let (tools, missing) = reg.list_tools_of(&pinned, &chosen);
        let servers: HashSet<&str> = tools.iter().map(|t| t.server.as_str()).collect();
        assert_eq!(servers, ["alpha", "mid"].into());
        assert_eq!(tools.len(), 6);
        let missing: Vec<&str> = missing.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(missing, ["gone", "zeta"], "a server the worktree's file defines is never used");
        // The servers it didn't choose, or that weren't pinned, were never started.
        for name in ["beta", "zeta"] {
            assert_eq!(of(&reg.status(wt.path()), name).state, McpServerState::Idle);
        }
        // No choice, no tools and nothing started.
        let (none, missing) = reg.list_tools_of(&pinned, &[]);
        assert!(none.is_empty() && missing.is_empty());
    }

    #[test]
    fn two_rebuilds_send_byte_identical_tool_json() {
        use crate::providers::{LlmContent, LlmMessage, LlmRequest, LlmRole};
        let wt = tempfile::tempdir().unwrap();
        four_servers(wt.path());
        let reg = McpRegistry::trusting_projects();
        let request_tools = || {
            let tools = reg.list_tools_except(wt.path(), &HashSet::new());
            let req = LlmRequest {
                model: "claude-sonnet-5-5".into(),
                max_tokens: 1024,
                system: "s".into(),
                messages: vec![LlmMessage { role: LlmRole::User, content: LlmContent::Text("hi".into()) }],
                tools: tools.iter().map(crate::chat_agents::mcp_llm_tool).collect(),
                tool_choice: None,
                effort: None,
                cache: true,
                cache_key: None,
            };
            (
                crate::providers::anthropic::build_request(&req)["tools"].to_string(),
                crate::providers::openai_compat::build_request(&req)["tools"].to_string(),
            )
        };
        let first = request_tools();
        assert!(first.0.contains("mcp__alpha__read"), "{}", first.0);
        for _ in 0..10 {
            assert_eq!(request_tools(), first);
        }
    }

    #[test]
    fn settings_test_connect_lists_tools_in_the_same_order() {
        use std::os::unix::fs::PermissionsExt;
        let wt = tempfile::tempdir().unwrap();
        let script = wt.path().join("docs.sh");
        std::fs::write(&script, TWO_TOOLS).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cfg = McpServerConfig { command: "bash".into(), args: vec![script.to_string_lossy().into_owned()], ..Default::default() };
        // The server lists `search` before `read`.
        let tools = McpRegistry::test_connect_with("docs", &cfg, &crate::mcp::secrets::MemoryStore::default()).unwrap();
        assert_eq!(tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["read", "search"]);
    }

    #[test]
    fn sort_tools_orders_by_server_then_tool_whatever_the_input_order() {
        let tool = |server: &str, name: &str| McpToolInfo {
            server: server.into(),
            name: name.into(),
            namespaced: format!("mcp__{server}__{name}"),
            description: String::new(),
            input_schema: serde_json::json!({}),
            ..Default::default()
        };
        let mut a = vec![tool("b", "z"), tool("a", "y"), tool("b", "a"), tool("a", "b")];
        let mut b = vec![tool("a", "b"), tool("b", "a"), tool("b", "z"), tool("a", "y")];
        sort_tools(&mut a);
        sort_tools(&mut b);
        let names = |v: &[McpToolInfo]| v.iter().map(|t| t.namespaced.clone()).collect::<Vec<_>>();
        assert_eq!(names(&a), vec!["mcp__a__b", "mcp__a__y", "mcp__b__a", "mcp__b__z"]);
        assert_eq!(names(&a), names(&b));
    }
}
