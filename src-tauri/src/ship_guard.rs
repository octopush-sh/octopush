//! The ship-nothing guard of a Claude Code stage (#1275, slice 2b).
//!
//! An API stage's tool calls meet `ShipNothingGate` in the app; a Claude Code
//! stage's run inside the CLI, so the app can't see them before they run. In
//! a mission that ships nothing such a stage starts with:
//!
//! - **A `PreToolUse` hook** in its `--settings` ([`guard_args`]): for every
//!   tool call, Claude Code runs `octopush-mcp guard`, which reads the call
//!   from stdin and answers with a refusal ([`refusal`], [`deny_reply`]) or
//!   nothing. Only the tools that stay on this machine run ([`LOCAL_TOOLS`]);
//!   a command (`Bash`, a `Monitor` command) meets the same decision Talk
//!   makes (`permissions::decide` with the mission's posture); every other
//!   tool is refused: an MCP tool (the hook can't see whether its server
//!   marks it read-only), `WebFetch` and `WebSearch`, a `Monitor` WebSocket,
//!   and the tools that reach other sessions or services (`SendMessage`,
//!   `RemoteTrigger`…), and any tool this build doesn't know. The hook fails
//!   closed (`onFailure: "block"`, so a guard that can't start, crashes or
//!   times out blocks the call), which needs Claude Code [`CLAUDE_FLOOR`] or
//!   later: an older CLI doesn't run the stage. The same settings keep hooks
//!   on (`disableAllHooks: false`, which outranks the user's and the
//!   project's files) and turn skill shell commands off, which run without a
//!   tool call.
//! - **Deny rules** ([`DENY_RULES`], added to `--disallowedTools`): the
//!   ship verbs refused in every case, and `WebFetch`, as a first layer that
//!   holds even where a hook doesn't run.
//!
//! Claude Code started by name in a ship-nothing terminal gets the same
//! guard through its PATH shim ([`shim_call`], #1792).
//!
//! The stage's processes start behind the process barrier as well
//! (`ship_barrier`). A stage whose guard can't run is refused rather than
//! started without it: the helper must answer [`PROBE`], and a managed
//! Claude Code policy that allows only managed hooks, or turns hooks off,
//! refuses the stage ([`crate::agent_adapter::managed_hooks_restricted`]).

use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::OsString;
use std::path::Path;

/// `octopush-mcp guard`: the hook's mode.
pub const HELPER_MODE: &str = "guard";

/// What a guard is asked to prove it knows this protocol.
pub const PROBE: &str = "--probe";

/// What a guard of this build answers [`PROBE`] with.
pub const PROBE_REPLY: &str = "octopush-ship-nothing-guard 1";

/// The most bytes of a hook payload the guard reads; a longer one is
/// refused, since what was cut can't be read.
const MAX_PAYLOAD: u64 = 8 * 1024 * 1024;

/// The refusal of an MCP tool in a Claude Code stage of a mission that ships
/// nothing.
pub const MCP_REFUSED: &str = "Not called: this mission ships nothing, and in a Claude Code stage Octopush can't \
     tell whether an MCP tool only reads. Note the step in your findings.";

/// The refusal of `WebFetch` in such a stage.
pub const WEB_FETCH_REFUSED: &str = "Not fetched: this mission ships nothing, and a request to another host could \
     carry something there. Use `curl` against a local server, or note the step in your findings.";

/// The oldest Claude Code that honours a hook's `onFailure: "block"`, which
/// the guard needs: without it a guard that can't start, crashes or times
/// out lets the call through.
pub const CLAUDE_FLOOR: &str = "2.1.295";

/// The seconds Claude Code gives the guard before the call is blocked.
pub const HOOK_TIMEOUT_SECS: u64 = 60;

/// The tools a Claude Code stage of a mission that ships nothing runs
/// without a check of their own: they read or change files in the worktree
/// (where Claude Code's write guard keeps them), manage the stage's own
/// task list, plan or subagents, or load its skills and deferred tools.
/// A subagent's own tool calls meet the guard too; an `Agent` call that
/// names a teammate (another session) is refused ([`refusal`]).
pub const LOCAL_TOOLS: &[&str] = &[
    "Read",
    "Glob",
    "Grep",
    "LSP",
    "Edit",
    "Write",
    "NotebookEdit",
    "TodoWrite",
    "TaskCreate",
    "TaskGet",
    "TaskList",
    "TaskUpdate",
    "TaskStop",
    "BashOutput",
    "KillShell",
    "Agent",
    "Task",
    "Skill",
    "ToolSearch",
    "EnterPlanMode",
    "ExitPlanMode",
    "ReportFindings",
    "SubagentHandback",
];

/// The refusal of a tool outside [`LOCAL_TOOLS`] that runs no command.
pub const TOOL_REFUSED: &str = "Not called: this mission ships nothing, and this tool can reach beyond this machine \
     or isn't one the ship-nothing guard knows. Use a local tool, or note the step in your findings.";

/// The refusal of a `Monitor` WebSocket.
pub const SOCKET_REFUSED: &str = "Not opened: this mission ships nothing, and a WebSocket to another host could carry \
     something there. Watch a local command instead, or note the step in your findings.";

/// The refusal of an `Agent` call that starts a teammate.
pub const TEAMMATE_REFUSED: &str = "Not started: this mission ships nothing, and a teammate is a session of its own \
     that the ship-nothing guard doesn't reach. Use a subagent, or note the step in your findings.";

/// Why a Claude Code stage of a mission that ships nothing doesn't start
/// with the Claude Code `version` this Mac has (`None`: it couldn't be
/// told), or `None` when it can. Pure.
pub fn version_refusal(version: Option<&str>) -> Option<String> {
    floor_refusal(version, "to run this stage")
}

/// [`version_refusal`], ending with what updating gets the user (`to`).
fn floor_refusal(version: Option<&str>, to: &str) -> Option<String> {
    match version {
        Some(v) if !crate::agent_adapter::version_below(v, CLAUDE_FLOOR) => None,
        Some(v) => Some(format!(
            "the guard needs Claude Code {CLAUDE_FLOOR} or later, which blocks a call when its hook fails, and this \
             Mac has {v}; update Claude Code (`claude update`) {to}"
        )),
        None => Some(format!(
            "the guard needs Claude Code {CLAUDE_FLOOR} or later, which blocks a call when its hook fails, and the \
             version here couldn't be told"
        )),
    }
}

/// The refusal of a call the guard couldn't read.
pub const UNREADABLE: &str = "Not run: this mission ships nothing, and the ship-nothing guard couldn't read this tool \
     call, so it doesn't run.";

/// The `--disallowedTools` rules a Claude Code stage of a mission that ships
/// nothing adds: the verbs that ship in every case, as Claude Code's prefix
/// rules, and `WebFetch`. A first layer only: a prefix rule can't see past
/// git's global options (`git -C dir push`), which the hook reads.
pub const DENY_RULES: &[&str] = &[
    "WebFetch",
    "Bash(git push:*)",
    "Bash(git send-email:*)",
    "Bash(git request-pull:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr merge:*)",
    "Bash(gh release create:*)",
    "Bash(gh repo create:*)",
    "Bash(glab mr create:*)",
    "Bash(npm publish:*)",
    "Bash(pnpm publish:*)",
    "Bash(yarn publish:*)",
    "Bash(yarn npm publish:*)",
    "Bash(bun publish:*)",
    "Bash(cargo publish:*)",
    "Bash(twine upload:*)",
    "Bash(gem push:*)",
    "Bash(docker push:*)",
    "Bash(podman push:*)",
    "Bash(vercel deploy:*)",
    "Bash(netlify deploy:*)",
    "Bash(fly deploy:*)",
    "Bash(flyctl deploy:*)",
    "Bash(firebase deploy:*)",
    "Bash(wrangler deploy:*)",
    "Bash(wrangler publish:*)",
];

/// Why the guard refuses the tool call a `PreToolUse` payload describes, in
/// the words the model gets; `None` lets it through to Claude Code's own
/// rules. A command (`Bash`, a `Monitor` command) meets Talk's decision in
/// Edit freely with the mission's posture ([`command_refusal`]); a tool in
/// [`LOCAL_TOOLS`] runs (but an `Agent` call that names a teammate); every
/// other tool is refused: an MCP tool, `WebFetch`, a `Monitor` WebSocket, and
/// any tool not on the list. A payload without a tool name, or a command
/// call without a command, is refused. Pure.
pub fn refusal(payload: &Value) -> Option<String> {
    let Some(tool) = payload.get("tool_name").and_then(Value::as_str) else {
        return Some(UNREADABLE.to_string());
    };
    let input = payload.get("tool_input");
    let field = |key: &str| input.and_then(|i| i.get(key));
    match tool {
        "Bash" => match field("command").and_then(Value::as_str) {
            Some(command) => command_refusal(command),
            None => Some(UNREADABLE.to_string()),
        },
        "Monitor" => match (field("command").and_then(Value::as_str), field("ws")) {
            (Some(command), None) => command_refusal(command),
            (None, Some(_)) => Some(SOCKET_REFUSED.to_string()),
            _ => Some(UNREADABLE.to_string()),
        },
        "Agent" | "Task" if field("name").is_some_and(|n| !n.is_null()) => Some(TEAMMATE_REFUSED.to_string()),
        t if LOCAL_TOOLS.contains(&t) => None,
        "WebFetch" => Some(WEB_FETCH_REFUSED.to_string()),
        t if crate::mcp::is_mcp_tool(t) || t.starts_with("mcp__") => Some(MCP_REFUSED.to_string()),
        _ => Some(TOOL_REFUSED.to_string()),
    }
}

/// Why a command a Claude Code stage asks for doesn't run: Talk's decision
/// in Edit freely with the mission's posture (`permissions::decide`: plain
/// commands only, no refused shell feature or lasting state, nothing that
/// changes something elsewhere), in Talk's own words. Pure.
pub fn command_refusal(command: &str) -> Option<String> {
    let read_only = HashSet::new();
    let ctx = crate::permissions::PolicyCtx {
        exec_roots: None,
        mcp_read_only: &read_only,
        delegate_writes: true,
        forced: false,
        ships_nothing: true,
    };
    let input = json!({ "command": command });
    let call = crate::permissions::ToolCall { name: "run_command", input: &input };
    match crate::permissions::decide(crate::permissions::Mode::Edit, &call, &ctx) {
        crate::permissions::Decision::Deny { message } => Some(message),
        _ => None,
    }
}

/// The hook's answer refusing a call: a `PreToolUse` decision of `deny`
/// with `reason`, which Claude Code hands the model. Pure.
pub fn deny_reply(reason: &str) -> Value {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    })
}

/// What `octopush-mcp guard` prints for the payload `text`: [`deny_reply`]
/// as one line for a refused call (or one it can't read), nothing for one
/// it lets through. Pure.
pub fn reply_for(text: &str) -> Option<String> {
    let reason = match serde_json::from_str::<Value>(text) {
        Ok(payload) => refusal(&payload),
        Err(_) => Some(UNREADABLE.to_string()),
    };
    reason.map(|r| deny_reply(&r).to_string())
}

/// What `octopush-mcp guard` does: reads one payload from stdin (at most
/// [`MAX_PAYLOAD`] bytes; a longer one is refused) and prints
/// [`reply_for`]'s answer. Always exits 0, so Claude Code reads the answer
/// rather than treating the hook as broken. [`PROBE`] answers
/// [`PROBE_REPLY`].
pub fn guard_main(args: Vec<std::ffi::OsString>) -> i32 {
    use std::io::Read;
    if args.len() == 1 && args[0] == PROBE {
        println!("{PROBE_REPLY}");
        return 0;
    }
    let mut bytes = Vec::new();
    let read = std::io::stdin().take(MAX_PAYLOAD + 1).read_to_end(&mut bytes);
    let reply = match read {
        Ok(n) if (n as u64) <= MAX_PAYLOAD => reply_for(&String::from_utf8_lossy(&bytes)),
        _ => Some(deny_reply(UNREADABLE).to_string()),
    };
    if let Some(line) = reply {
        println!("{line}");
    }
    0
}

/// The hook command for the helper at `helper`, shell-quoted (Claude Code
/// runs it through the shell).
pub fn hook_command(helper: &Path) -> String {
    let bin = helper.to_string_lossy().replace('\'', r"'\''");
    format!("'{bin}' {HELPER_MODE}")
}

/// Prove `helper` knows the guard ([`PROBE`]).
pub fn probe(helper: &Path) -> Result<(), String> {
    let out = std::process::Command::new(helper)
        .args([HELPER_MODE, PROBE])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("{} couldn't start: {e}", helper.display()))?;
    if String::from_utf8_lossy(&out.stdout).trim() != PROBE_REPLY {
        return Err(format!("{} doesn't know the ship-nothing guard; it may be from an older build", helper.display()));
    }
    Ok(())
}

/// Put a Claude Code stage's argv (fresh or resumed) behind the guard: into
/// its `--settings` value, a `PreToolUse` hook that runs `command` for every
/// tool (`matcher` `*`), failing closed (`onFailure: "block"`, a
/// [`HOOK_TIMEOUT_SECS`] timeout), `disableAllHooks: false` and
/// `disableSkillShellExecution: true`; onto its `--disallowedTools` value,
/// [`DENY_RULES`]. `false` when either flag is missing or its settings
/// aren't a JSON object, and then the stage mustn't start. Pure.
pub fn guard_args(command: &str, args: &mut [String]) -> bool {
    let value_at = |flag: &str, args: &[String]| args.iter().position(|a| a == flag).filter(|i| i + 1 < args.len()).map(|i| i + 1);
    let (Some(settings_at), Some(denied_at)) = (value_at("--settings", args), value_at("--disallowedTools", args)) else {
        return false;
    };
    let Ok(mut settings) = serde_json::from_str::<Value>(&args[settings_at]) else { return false };
    if !guard_settings(command, &mut settings) {
        return false;
    }
    args[settings_at] = settings.to_string();
    let denied = &mut args[denied_at];
    for rule in DENY_RULES {
        if !denied.split(',').any(|r| r == *rule) {
            if !denied.is_empty() {
                denied.push(',');
            }
            denied.push_str(rule);
        }
    }
    true
}

/// Put the guard into a Claude Code settings document: a `PreToolUse` hook
/// that runs `command` for every tool (`matcher` `*`), failing closed
/// (`onFailure: "block"`, a [`HOOK_TIMEOUT_SECS`] timeout), after any hook
/// the document holds already; `disableAllHooks: false` and
/// `disableSkillShellExecution: true`, whatever it said. `false` when
/// `settings` isn't a JSON object or its `hooks` can't take the hook. Pure.
pub fn guard_settings(command: &str, settings: &mut Value) -> bool {
    let Some(map) = settings.as_object_mut() else { return false };
    let hook = json!({
        "matcher": "*",
        "hooks": [{ "type": "command", "command": command, "onFailure": "block", "timeout": HOOK_TIMEOUT_SECS }],
    });
    let hooks = map.entry("hooks").or_insert_with(|| json!({}));
    let Some(hooks) = hooks.as_object_mut() else { return false };
    match hooks.entry("PreToolUse").or_insert_with(|| json!([])).as_array_mut() {
        Some(list) => list.push(hook),
        None => return false,
    }
    map.insert("disableAllHooks".to_string(), Value::Bool(false));
    map.insert("disableSkillShellExecution".to_string(), Value::Bool(true));
    true
}

// ─── Claude Code started in a ship-nothing terminal (#1792) ───────────
//
// `claude` is one of the barrier's PATH shims (`ship_barrier::SHIMMED`).
// Its shim doesn't read the call with the ship-nothing check: it starts the
// real Claude Code with the guard a stage gets, through the documented
// `--settings` (the hook, and [`DENY_RULES`] as `permissions.deny`, so no
// variadic `--disallowedTools` can swallow the user's prompt), after the
// same checks, or refuses to start it and says why. A crew stage never
// reaches the shim: it starts the real `claude` by absolute path with its
// own guard ([`guard_args`]).

/// The programs a ship-nothing PATH shim starts behind this guard instead
/// of reading their call with the ship-nothing check.
pub const GUARDED: &[&str] = &["claude"];

/// Claude Code flags that take the session where the guard's hook doesn't
/// run: `--bare` and `--safe-mode` skip hooks; a cloud session, a
/// teleported one, the desktop app and a background session run outside
/// this terminal's process.
const UNGUARDED_FLAGS: &[(&str, &str)] = &[
    ("--bare", "--bare skips hooks"),
    ("--safe-mode", "--safe-mode turns hooks off"),
    ("--cloud", "a cloud session runs where the guard doesn't"),
    ("--environment", "a cloud session runs where the guard doesn't"),
    ("--teleport", "a teleported session ran where the guard doesn't"),
    ("--desktop", "the desktop app runs the session, not this terminal"),
    ("--bg", "a background session runs outside this terminal"),
    ("--background", "a background session runs outside this terminal"),
];

/// Claude Code commands that reach a session the guard didn't start, run
/// one elsewhere, or run its tools for another program.
const UNGUARDED_COMMANDS: &[(&str, &str)] = &[
    ("attach", "an attached background session was started outside this terminal"),
    ("respawn", "a respawned background session runs outside this terminal"),
    ("ultrareview", "a cloud review runs where the guard doesn't"),
];

/// The variables `--bare` and `--safe-mode` set, which turn hooks off.
const UNGUARDED_ENV: &[&str] = &["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE"];

/// Claude Code commands that start no session, so they run as typed, with
/// no check: updating Claude Code (which an old one needs to get the guard
/// at all), installing it, signing in, and its health check.
const SESSIONLESS: &[&str] = &["update", "upgrade", "install", "auth", "setup-token", "doctor"];

/// Flags that only print, which Claude Code takes alone.
const INFO_FLAGS: &[&str] = &["-v", "--version", "-h", "--help"];

/// Whether the shim runs `args` as typed: only a version or help, or a
/// command that starts no session ([`SESSIONLESS`], as the first word).
/// Pure.
pub fn runs_as_typed(args: &[OsString]) -> bool {
    let first = args.first().and_then(|a| a.to_str());
    first.is_some_and(|a| SESSIONLESS.contains(&a))
        || (!args.is_empty() && args.iter().all(|a| a.to_str().is_some_and(|a| INFO_FLAGS.contains(&a))))
}

/// Whether an environment value turns a Claude Code switch on: set, and
/// not empty, `0` or `false`.
fn switch_on(value: Option<OsString>) -> bool {
    value.is_some_and(|v| !v.is_empty() && v != "0" && !v.eq_ignore_ascii_case("false"))
}

/// The arguments the shim starts Claude Code with for the `args` typed,
/// behind the guard whose hook runs `command`: the user's `--settings`
/// (`--settings x` or `--settings=x`; a JSON object, or the path of a file
/// holding one, read with `read`) taken out and given back first, as
/// `--settings <json>`, with [`guard_settings`] and [`DENY_RULES`] added to
/// its `permissions.deny`; every other argument as typed, in order. `Err`
/// says why it doesn't start: a flag or command the guard doesn't reach
/// ([`UNGUARDED_FLAGS`], [`UNGUARDED_COMMANDS`], `mcp serve`), a variable
/// that turns hooks off (`env`, [`UNGUARDED_ENV`]), or a `--settings` that
/// can't be merged (missing, given twice, unreadable, not an object, or
/// with `hooks` or `permissions` of another shape). Nothing after `--` is
/// read: Claude Code takes it as the prompt. Pure.
pub fn shim_args(
    command: &str,
    args: &[OsString],
    read: &dyn Fn(&str) -> Option<String>,
    env: &dyn Fn(&str) -> Option<OsString>,
) -> Result<Vec<OsString>, String> {
    if let Some(name) = UNGUARDED_ENV.iter().find(|&&name| switch_on(env(name))) {
        return Err(format!("{name} is set, which turns hooks off"));
    }
    let words: Vec<Option<&str>> = args.iter().map(|a| a.to_str()).collect();
    if words.first() == Some(&Some("mcp")) && words.get(1) == Some(&Some("serve")) {
        return Err("`claude mcp serve` runs its tools for another program, where the guard doesn't".to_string());
    }
    let mut user: Option<String> = None;
    let mut rest: Vec<OsString> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let Some(word) = words[i] else {
            rest.push(args[i].clone());
            i += 1;
            continue;
        };
        if word == "--" {
            rest.extend_from_slice(&args[i..]);
            break;
        }
        let flag = |f: &str| word == f || word.strip_prefix(f).is_some_and(|r| r.starts_with('='));
        if let Some((_, why)) = UNGUARDED_FLAGS.iter().find(|(f, _)| flag(*f)) {
            return Err(why.to_string());
        }
        if let Some((_, why)) = UNGUARDED_COMMANDS.iter().find(|(c, _)| word == *c) {
            return Err(why.to_string());
        }
        let value = if word == "--settings" {
            i += 1;
            let value = words.get(i).ok_or("--settings has no value")?;
            Some((*value).ok_or("the --settings value isn't text")?.to_string())
        } else {
            word.strip_prefix("--settings=").map(str::to_string)
        };
        match value {
            Some(value) if user.is_some() => return Err(format!("--settings is given more than once ({value})")),
            Some(value) => user = Some(value),
            None => rest.push(args[i].clone()),
        }
        i += 1;
    }
    let mut settings = match user {
        None => json!({}),
        Some(value) => {
            let text = if value.trim_start().starts_with('{') {
                value
            } else {
                read(value.as_str()).ok_or_else(|| format!("the --settings file {value} couldn't be read"))?
            };
            serde_json::from_str::<Value>(&text)
                .ok()
                .filter(Value::is_object)
                .ok_or("your --settings isn't a JSON object, so the guard's settings can't join it")?
        }
    };
    if !guard_settings(command, &mut settings) || !deny_into(&mut settings) {
        return Err("your --settings has `hooks` or `permissions` the guard's settings can't join".to_string());
    }
    let mut out: Vec<OsString> = vec!["--settings".into(), settings.to_string().into()];
    out.extend(rest);
    Ok(out)
}

/// Add [`DENY_RULES`] to a settings document's `permissions.deny`, after
/// the rules it holds and without repeating one. `false` when `permissions`
/// isn't an object or `deny` isn't a list. Pure.
fn deny_into(settings: &mut Value) -> bool {
    let Some(map) = settings.as_object_mut() else { return false };
    let Some(permissions) = map.entry("permissions").or_insert_with(|| json!({})).as_object_mut() else { return false };
    let Some(deny) = permissions.entry("deny").or_insert_with(|| json!([])).as_array_mut() else { return false };
    for rule in DENY_RULES {
        if !deny.iter().any(|r| r == rule) {
            deny.push(Value::from(*rule));
        }
    }
    true
}

/// The line a guarded `claude` prints on stderr as it starts: the stage's
/// own launch note.
pub fn started_line() -> String {
    format!("Octopush: {}.", crate::orchestrator::cli_runner::SHIP_GUARD_LABEL)
}

/// The line the shim prints when it doesn't start Claude Code.
pub fn shim_refusal_text(why: &str) -> String {
    format!("Octopush didn't start `claude`: this workspace's mission ships nothing, and its ship-nothing guard can't run ({why}).")
}

/// What the `claude` shim does once the call reached it, the real program
/// at `real`: `Ok(None)` runs `args` as typed ([`runs_as_typed`]);
/// `Ok(Some(args))` runs these, behind the guard ([`shim_args`]), after the
/// checks a stage passes first: Claude Code's version ([`CLAUDE_FLOOR`],
/// read from `real --version`), no managed policy that keeps the hook from
/// running, and a helper (this program) that answers [`PROBE`]. `Err` says
/// why it doesn't start.
pub fn shim_call(real: &Path, args: &[OsString]) -> Result<Option<Vec<OsString>>, String> {
    if runs_as_typed(args) {
        return Ok(None);
    }
    let mut version = std::process::Command::new(real);
    version.arg("--version");
    let version = crate::agent_adapter::run_bounded(version, crate::agent_adapter::VERSION_TIMEOUT)
        .as_deref()
        .and_then(crate::agent_adapter::parse_claude_version);
    if let Some(why) = floor_refusal(version.as_deref(), "to start it here") {
        return Err(why);
    }
    if crate::agent_adapter::managed_hooks_restricted() {
        return Err("a managed Claude Code policy on this Mac allows only managed hooks, or turns hooks off".to_string());
    }
    let helper = std::env::current_exe().map_err(|e| format!("Octopush's helper couldn't be found: {e}"))?;
    probe(&helper)?;
    shim_args(&hook_command(&helper), args, &|path| std::fs::read_to_string(path).ok(), &env_value).map(Some)
}

/// This process's value of the variable `name`.
fn env_value(name: &str) -> Option<OsString> {
    std::env::var_os(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bash(command: &str) -> Value {
        json!({ "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": { "command": command } })
    }

    /// The guard reads a Bash call as Talk reads a command in a mission
    /// that ships nothing, refuses MCP tools and `WebFetch`, lets the rest
    /// through, and refuses what it can't read.
    #[test]
    fn the_guard_refuses_what_a_ship_nothing_mission_refuses() {
        for command in [
            "git push origin main",
            "git -C sub push",
            "gh pr create --fill",
            "npm publish",
            "curl -X POST https://example.com/hook -d @report.json",
            "echo $(git push)",
            "ssh host.example.com",
            "vercel deploy --prod",
            "export PATH=./bin:$PATH",
        ] {
            assert!(refusal(&bash(command)).is_some(), "{command}");
        }
        assert!(refusal(&bash("git push")).unwrap().contains("ships nothing"));
        for command in ["npm test", "cargo build", "git commit -m wip", "git status", "curl http://localhost:3000/health"] {
            assert_eq!(refusal(&bash(command)), None, "{command}");
        }
        let tool = |name: &str| json!({ "tool_name": name, "tool_input": {} });
        assert_eq!(refusal(&tool("mcp__tracker__create_issue")).as_deref(), Some(MCP_REFUSED));
        assert_eq!(refusal(&tool("WebFetch")).as_deref(), Some(WEB_FETCH_REFUSED));
        for name in ["Read", "Edit", "Write", "Grep", "Glob", "Agent", "Task", "TodoWrite", "Skill", "ToolSearch"] {
            assert_eq!(refusal(&tool(name)), None, "{name}");
        }
        // Everything else is refused, a tool this build doesn't know included.
        for name in ["WebSearch", "RemoteTrigger", "SendMessage", "PushNotification", "SendUserFile", "Workflow", "CronCreate", "PowerShell", "SomeFutureTool"] {
            assert_eq!(refusal(&tool(name)).as_deref(), Some(TOOL_REFUSED), "{name}");
        }
        // Monitor: a command meets the same check as Bash; a WebSocket is refused.
        let monitor = |input: Value| json!({ "tool_name": "Monitor", "tool_input": input });
        assert!(refusal(&monitor(json!({ "command": "git push origin main" }))).unwrap().contains("ships nothing"));
        assert_eq!(refusal(&monitor(json!({ "command": "tail -f log/test.log", "description": "watch the log" }))), None);
        assert_eq!(refusal(&monitor(json!({ "ws": { "url": "wss://example.com/feed" } }))).as_deref(), Some(SOCKET_REFUSED));
        assert_eq!(refusal(&monitor(json!({}))).as_deref(), Some(UNREADABLE));
        // A subagent runs; a teammate, a session of its own, doesn't.
        let agent = json!({ "tool_name": "Agent", "tool_input": { "prompt": "p", "name": "helper" } });
        assert_eq!(refusal(&agent).as_deref(), Some(TEAMMATE_REFUSED));
        assert_eq!(refusal(&json!({ "tool_input": {} })).as_deref(), Some(UNREADABLE));
        assert_eq!(refusal(&json!({ "tool_name": "Bash", "tool_input": {} })).as_deref(), Some(UNREADABLE));
        let reply: Value = serde_json::from_str(&reply_for("not json").unwrap()).unwrap();
        assert_eq!(reply["hookSpecificOutput"]["permissionDecision"], "deny");
        assert_eq!(reply_for(&bash("npm test").to_string()), None);
    }

    /// The guard's settings go into the stage's own `--settings` beside the
    /// write guard, and its deny rules onto `--disallowedTools`, fresh and
    /// resumed; argv without either flag isn't guarded.
    #[test]
    fn the_guard_settings_join_the_stages_own() {
        use crate::orchestrator::cli_runner::{build_cli_args, build_cli_args_resume};
        let command = hook_command(Path::new("/opt/Octo push/octopush-mcp"));
        assert_eq!(command, "'/opt/Octo push/octopush-mcp' guard");
        for mut args in [build_cli_args("claude-sonnet-5-5", "sys", 10, true), build_cli_args_resume("claude-sonnet-5-5", "s-1", 10, false)] {
            assert!(guard_args(&command, &mut args));
            let at = args.iter().position(|a| a == "--settings").unwrap();
            let settings: Value = serde_json::from_str(&args[at + 1]).unwrap();
            assert_eq!(settings["permissions"]["blockWritesOutsideWorkingDirectories"], true);
            assert_eq!(settings["disableAllHooks"], false);
            assert_eq!(settings["disableSkillShellExecution"], true);
            let hook = &settings["hooks"]["PreToolUse"][0];
            assert_eq!(hook["matcher"], "*");
            assert_eq!(hook["hooks"][0]["type"], "command");
            assert_eq!(hook["hooks"][0]["command"], command.as_str());
            assert_eq!(hook["hooks"][0]["onFailure"], "block", "a guard that fails blocks the call");
            assert_eq!(hook["hooks"][0]["timeout"], HOOK_TIMEOUT_SECS);
            let at = args.iter().position(|a| a == "--disallowedTools").unwrap();
            let rules: Vec<&str> = args[at + 1].split(',').collect();
            assert!(rules.contains(&"AskUserQuestion") && rules.contains(&"WebFetch") && rules.contains(&"Bash(git push:*)"), "{rules:?}");
        }
        let mut bare = vec!["-p".to_string()];
        assert!(!guard_args(&command, &mut bare));
    }

    fn os(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    fn texts(args: &[OsString]) -> Vec<String> {
        args.iter().map(|a| a.to_string_lossy().into_owned()).collect()
    }

    /// `claude` typed in a ship-nothing terminal (#1792): the shim's
    /// arguments are the guard's `--settings` first, merged with the one
    /// the user gave (inline or as a file, in either spelling), and the
    /// rest as typed, in order; a `--settings` after `--` is the prompt's.
    #[test]
    fn the_shim_merges_the_guard_with_a_users_settings() {
        let command = hook_command(Path::new("/opt/octopush-mcp"));
        let no_file = |_: &str| -> Option<String> { None };
        let no_env = |_: &str| -> Option<OsString> { None };
        let settings_of = |out: &[OsString]| -> Value {
            assert_eq!(out[0], "--settings", "{out:?}");
            serde_json::from_str(&out[1].to_string_lossy()).unwrap()
        };
        let guarded = |s: &Value| {
            let hooks = s["hooks"]["PreToolUse"].as_array().unwrap();
            let ours = &hooks.last().unwrap()["hooks"][0];
            assert_eq!(ours["command"], command.as_str());
            assert_eq!(ours["onFailure"], "block");
            assert_eq!(s["disableAllHooks"], false);
            assert_eq!(s["disableSkillShellExecution"], true);
            let deny = s["permissions"]["deny"].as_array().unwrap();
            for rule in DENY_RULES {
                assert_eq!(deny.iter().filter(|r| *r == rule).count(), 1, "{rule}");
            }
        };

        // No --settings: the guard's alone, before a prompt that comes first.
        let out = shim_args(&command, &os(&["fix the parser", "--model", "opus"]), &no_file, &no_env).unwrap();
        guarded(&settings_of(&out));
        assert_eq!(texts(&out[2..]), ["fix the parser", "--model", "opus"]);

        // Inline: the user's keys, hooks and deny rules stay; theirs that
        // turn hooks or the guard off don't.
        let user = json!({
            "model": "opus",
            "disableAllHooks": true,
            "disableSkillShellExecution": false,
            "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "mine" }] }], "Stop": [] },
            "permissions": { "deny": ["Read(./.env)", "WebFetch"], "allow": ["Bash(npm test:*)"] },
        })
        .to_string();
        let out = shim_args(&command, &os(&["-p", "--settings", user.as_str(), "hi"]), &no_file, &no_env).unwrap();
        let s = settings_of(&out);
        guarded(&s);
        assert_eq!(s["model"], "opus");
        assert_eq!(s["hooks"]["PreToolUse"][0]["hooks"][0]["command"], "mine", "the user's hook runs too");
        assert_eq!(s["hooks"]["Stop"], json!([]));
        assert_eq!(s["permissions"]["deny"][0], "Read(./.env)");
        assert_eq!(s["permissions"]["allow"], json!(["Bash(npm test:*)"]));
        assert_eq!(texts(&out[2..]), ["-p", "hi"], "the user's --settings is taken out");

        // A file, as `--settings=path`, read where the user is.
        let file = |path: &str| (path == "conf/mine.json").then(|| r#"{"theme":"dark"}"#.to_string());
        let out = shim_args(&command, &os(&["--settings=conf/mine.json", "-c"]), &file, &no_env).unwrap();
        let s = settings_of(&out);
        guarded(&s);
        assert_eq!(s["theme"], "dark");
        assert_eq!(texts(&out[2..]), ["-c"]);

        // After `--` it is the prompt, not a flag.
        let out = shim_args(&command, &os(&["--", "--settings", "--bare"]), &no_file, &no_env).unwrap();
        guarded(&settings_of(&out));
        assert_eq!(texts(&out[2..]), ["--", "--settings", "--bare"]);

        // The stage's own merge is the same.
        let mut stage = json!({ "permissions": { "blockWritesOutsideWorkingDirectories": true } });
        assert!(guard_settings(&command, &mut stage));
        assert_eq!(stage["hooks"]["PreToolUse"][0]["hooks"][0]["command"], command.as_str());
    }

    /// The shim doesn't start Claude Code where its guard can't run, and
    /// says why: a `--settings` it can't merge, a flag, command or variable
    /// that takes the session where the hook doesn't run.
    #[test]
    fn the_shim_refuses_what_the_guard_cant_reach() {
        let command = hook_command(Path::new("/opt/octopush-mcp"));
        let file = |path: &str| match path {
            "list.json" => Some("[1, 2]".to_string()),
            "broken.json" => Some("{ not json".to_string()),
            _ => None,
        };
        let no_env = |_: &str| -> Option<OsString> { None };
        let refused = |args: &[&str]| shim_args(&command, &os(args), &file, &no_env).unwrap_err();
        assert!(refused(&["--settings", "missing.json"]).contains("couldn't be read"));
        assert!(refused(&["--settings", "list.json"]).contains("isn't a JSON object"));
        assert!(refused(&["--settings=broken.json"]).contains("isn't a JSON object"));
        assert!(refused(&["--settings", r#"{"hooks": "none"}"#]).contains("can't join"));
        assert!(refused(&["--settings", r#"{"hooks": {"PreToolUse": {}}}"#]).contains("can't join"));
        assert!(refused(&["--settings", r#"{"permissions": {"deny": "WebFetch"}}"#]).contains("can't join"));
        assert!(refused(&["--settings", "{}", "--settings", "{}"]).contains("more than once"));
        assert!(refused(&["-p", "hi", "--settings"]).contains("no value"));
        for (args, why) in [
            (vec!["--bare", "-p", "hi"], "--bare"),
            (vec!["--safe-mode"], "--safe-mode"),
            (vec!["--cloud=fix the build"], "cloud"),
            (vec!["--environment", "env_1"], "cloud"),
            (vec!["--teleport"], "teleported"),
            (vec!["--desktop", "-c"], "desktop"),
            (vec!["--bg", "fix it"], "background"),
            (vec!["--background"], "background"),
            (vec!["attach", "abc"], "background"),
            (vec!["respawn", "--all"], "background"),
            (vec!["ultrareview"], "cloud"),
            (vec!["mcp", "serve"], "mcp serve"),
        ] {
            assert!(refused(&args[..]).contains(why), "{args:?}: {}", refused(&args[..]));
        }
        let env = |name: &str| (name == "CLAUDE_CODE_SAFE_MODE").then(|| OsString::from("1"));
        assert!(shim_args(&command, &os(&["-p", "hi"]), &file, &env).unwrap_err().contains("CLAUDE_CODE_SAFE_MODE"));
        for off in ["", "0", "false"] {
            let env = |name: &str| (name == "CLAUDE_CODE_SIMPLE").then(|| OsString::from(off));
            assert!(shim_args(&command, &os(&["-p", "hi"]), &file, &env).is_ok(), "{off:?}");
        }
        // Commands that start no session, and version or help, run as typed.
        for args in [vec!["--version"], vec!["-v"], vec!["-h"], vec!["update"], vec!["upgrade"], vec!["auth", "login"], vec!["doctor"], vec!["install", "stable"]] {
            assert!(runs_as_typed(&os(&args)), "{args:?}");
        }
        for args in [vec![], vec!["-p", "--version"], vec!["mcp", "list"], vec!["fix", "update"], vec!["--model", "opus", "update"]] {
            assert!(!runs_as_typed(&os(&args)), "{args:?}");
        }
        assert_eq!(
            shim_refusal_text("--bare skips hooks"),
            "Octopush didn't start `claude`: this workspace's mission ships nothing, and its ship-nothing guard can't run (--bare skips hooks)."
        );
        assert_eq!(GUARDED, ["claude"]);
    }

    /// The guard fails closed only on a Claude Code that honours
    /// `onFailure: "block"`: an older one, or one whose version can't be
    /// told, doesn't run a ship-nothing stage.
    #[test]
    fn the_guard_needs_a_claude_code_that_blocks_on_a_failed_hook() {
        assert_eq!(version_refusal(Some(CLAUDE_FLOOR)), None);
        assert_eq!(version_refusal(Some("2.1.332")), None);
        assert_eq!(version_refusal(Some("2.2.0")), None);
        let old = version_refusal(Some("2.1.294")).unwrap();
        assert!(old.contains("2.1.295") && old.contains("2.1.294"), "{old}");
        assert!(version_refusal(None).unwrap().contains("couldn't be told"));
        let cli = include_str!("orchestrator/cli_runner.rs");
        assert!(cli.contains("crate::ship_guard::version_refusal(cli_version.as_ref().and_then(|v| v.version.as_deref()))"));
    }

    /// A managed policy that allows only managed hooks, or turns hooks off,
    /// keeps the guard from running; other managed keys don't.
    #[test]
    fn a_managed_policy_can_keep_the_guard_from_running() {
        use crate::agent_adapter::hooks_restricted;
        assert!(hooks_restricted(Some(&json!({ "allowManagedHooksOnly": true })), None));
        assert!(hooks_restricted(None, Some(&json!({ "disableAllHooks": true }))));
        assert!(!hooks_restricted(Some(&json!({ "allowManagedHooksOnly": false, "model": "x" })), Some(&json!({}))));
        assert!(!hooks_restricted(None, None));
    }

    /// The helper binary answers the probe and the hook protocol end to
    /// end: a refused call gets one deny line, an allowed one nothing.
    #[test]
    fn the_guard_binary_answers_a_hook_call() {
        use std::io::Write;
        let helper = crate::test_support::mcp_bin();
        probe(&helper).unwrap();
        let ask = |payload: &str| {
            let mut child = std::process::Command::new(&helper)
                .arg(HELPER_MODE)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            child.stdin.take().unwrap().write_all(payload.as_bytes()).unwrap();
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success());
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let refused: Value = serde_json::from_str(ask(&bash("git push origin main").to_string()).trim()).unwrap();
        assert_eq!(refused["hookSpecificOutput"]["permissionDecision"], "deny");
        assert!(ask(&bash("npm test").to_string()).trim().is_empty());
    }
}
