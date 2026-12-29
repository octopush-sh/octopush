//! The ship-nothing guard of a Claude Code stage (#1275, slice 2b).
//!
//! An API stage's tool calls meet `ShipNothingGate` in the app; a Claude Code
//! stage's run inside the CLI, so the app can't see them before they run. In
//! a run that ships nothing (`orchestrator::launch::run_ships_nothing`) such a
//! stage starts with:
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
//! Claude Code started by name behind the barrier gets the same guard through
//! its PATH shim ([`shim_call`], #1792). No terminal is behind it any more
//! (#2155), and a session started in one from before that is let through
//! ([`unheld_reply`]).
//!
//! The stage's processes start behind the process barrier as well
//! (`ship_barrier`). A stage whose guard can't run is refused rather than
//! started without it: the helper must answer [`PROBE`], and a managed
//! Claude Code policy that allows only managed hooks, or turns hooks off,
//! refuses the stage ([`crate::agent_adapter::managed_hooks_restricted`]).

use serde_json::{json, Value};
use std::collections::HashSet;
use crate::ship_barrier::Caller;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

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
pub const MCP_REFUSED: &str = "Not called: this run ships nothing, and in a Claude Code stage Octopush can't \
     tell whether an MCP tool only reads. Note the step in your findings.";

/// The refusal of `WebFetch` in such a stage.
pub const WEB_FETCH_REFUSED: &str = "Not fetched: this run ships nothing, and a request to another host could \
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
pub const TOOL_REFUSED: &str = "Not called: this run ships nothing, and this tool can reach beyond this machine \
     or isn't one the ship-nothing guard knows. Use a local tool, or note the step in your findings.";

/// The refusal of a `Monitor` WebSocket.
pub const SOCKET_REFUSED: &str = "Not opened: this run ships nothing, and a WebSocket to another host could carry \
     something there. Watch a local command instead, or note the step in your findings.";

/// The refusal of an `Agent` call that starts a teammate.
pub const TEAMMATE_REFUSED: &str = "Not started: this run ships nothing, and a teammate is a session of its own \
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
pub const UNREADABLE: &str = "Not run: this run ships nothing, and the ship-nothing guard couldn't read this tool \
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
    reply_with(text, refusal)
}

/// [`reply_for`] with the session's own `refusal`.
fn reply_with(text: &str, refusal: impl Fn(&Value) -> Option<String>) -> Option<String> {
    let reason = match serde_json::from_str::<Value>(text) {
        Ok(payload) => refusal(&payload),
        Err(_) => Some(UNREADABLE.to_string()),
    };
    reason.map(|r| deny_reply(&r).to_string())
}

/// What `octopush-mcp guard` does: reads one payload from stdin (at most
/// [`MAX_PAYLOAD`] bytes; a longer one is refused) and prints
/// [`reply_for`]'s answer. Always exits 0, so Claude Code reads the answer
/// rather than treating the hook as broken. With [`TERMINAL`] it lets every
/// call of a person's own session through ([`unheld_reply`]), and answers any
/// other `caller` as [`terminal_refusal`] does. [`PROBE`] answers
/// [`PROBE_REPLY`], and [`STARTED`] is the `SessionStart` hook
/// ([`started_main`]).
pub fn guard_main(args: Vec<std::ffi::OsString>, caller: Caller) -> i32 {
    use std::io::Read;
    if args.len() == 1 && args[0] == PROBE {
        println!("{PROBE_REPLY}");
        return 0;
    }
    if args.first().is_some_and(|a| a == STARTED) {
        return started_main(args.get(1), caller);
    }
    let terminal = args.first().is_some_and(|a| a == TERMINAL);
    let refusal = |payload: &Value| match terminal {
        true => terminal_refusal(payload).map(|why| caller.told(why)),
        false => refusal(payload),
    };
    let mut bytes = Vec::new();
    let read = std::io::stdin().take(MAX_PAYLOAD + 1).read_to_end(&mut bytes);
    let reply = match read {
        _ if terminal && caller == Caller::Person => unheld_reply(&String::from_utf8_lossy(&bytes)),
        Ok(n) if (n as u64) <= MAX_PAYLOAD => reply_with(&String::from_utf8_lossy(&bytes), refusal),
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
/// the document holds already; `disableAllHooks: false`,
/// `disableSkillShellExecution: true` and, in its `env`, the two switches
/// the guard needs off ([`UNGUARDED_ENV`]), whatever it said. `false` when
/// `settings` isn't a JSON object or its `hooks` or `env` can't take the
/// guard's. Pure.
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
    let Some(env) = map.entry("env").or_insert_with(|| json!({})).as_object_mut() else { return false };
    for name in UNGUARDED_ENV {
        env.insert(name.to_string(), Value::from("0"));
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
//
// The guard proves itself: a `SessionStart` hook in the same settings says
// it is on ([`started_main`]), so nothing says so where Claude Code didn't
// load them. Settings that hold the user's own are first given to a Claude
// Code that starts no conversation, and the call is refused unless that
// hook runs ([`loads`]). Claude Code is the judge both times: a list of the
// values it takes, kept here, would go stale with each setting it adds.

/// The programs a ship-nothing PATH shim starts behind this guard instead
/// of reading their call with the ship-nothing check.
pub const GUARDED: &[&str] = &["claude"];

/// [`HELPER_MODE`]'s argument in a session a person started in a terminal
/// ([`terminal_refusal`]).
const TERMINAL: &str = "--terminal";

/// [`HELPER_MODE`]'s argument for the `SessionStart` hook ([`started_main`]).
const STARTED: &str = "--started";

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

/// Claude Code commands (and a subcommand, when only that one) that reach a
/// session the guard didn't start, run sessions it doesn't reach, or run
/// its tools for another program.
const UNGUARDED_COMMANDS: &[(&str, Option<&str>, &str)] = &[
    ("agents", None, "`claude agents` starts background sessions, which run outside this terminal"),
    ("attach", None, "an attached background session was started outside this terminal"),
    ("respawn", None, "a respawned background session runs outside this terminal"),
    ("remote-control", None, "Remote Control starts sessions the guard doesn't reach"),
    ("rc", None, "Remote Control starts sessions the guard doesn't reach"),
    ("ultrareview", None, "a cloud review runs where the guard doesn't"),
    ("mcp", Some("serve"), "`claude mcp serve` runs its tools for another program, where the guard doesn't"),
    ("plugin", Some("eval"), "a plugin eval runs sessions the guard doesn't reach"),
    ("plugins", Some("eval"), "a plugin eval runs sessions the guard doesn't reach"),
];

/// The variables `--bare` and `--safe-mode` set, which turn hooks off.
const UNGUARDED_ENV: &[&str] = &["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE"];

/// Claude Code commands that start no session, so they run as typed, with
/// no check: updating Claude Code (which an old one needs to get the guard
/// at all), installing it, signing in, its health check, and reading or
/// ending a background session, which Claude Code takes for a prompt when a
/// flag comes first.
const SESSIONLESS: &[&str] =
    &["update", "upgrade", "install", "auth", "setup-token", "doctor", "logs", "stop", "kill", "rm"];

/// Flags that only print, which Claude Code takes alone.
const INFO_FLAGS: &[&str] = &["-v", "--version", "-h", "--help"];

/// The common Claude Code flags that take no value, so the word after one
/// is the command or the prompt. Any other flag may take the words after it
/// ([`command_words`]).
pub(crate) const PLAIN_FLAGS: &[&str] = &[
    "-p",
    "--print",
    "-c",
    "--continue",
    "--verbose",
    "--dangerously-skip-permissions",
    "--fork-session",
    "--ide",
    "--chrome",
];

/// Common Claude Code flags that take one value, always the next word, so
/// the word after that is the command or the prompt.
pub(crate) const VALUE_FLAGS: &[&str] = &["--model", "-n", "--name", "--permission-mode", "--effort", "--settings"];

/// A `matcher` no hook event ever has, so an entry with it never runs.
const NEVER: &str = "octopush-never";

/// How long [`loads`] gives Claude Code to start and exit.
const LOADS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// The folder beside a workspace's shims that holds the settings files of
/// the sessions started with a settings file of the user's
/// ([`private_file`]).
const SETTINGS_FOLDER: &str = "claude";

/// How long such a file is kept after its last start: as long as Claude Code
/// keeps a conversation by default, so one can be resumed with it.
const SETTINGS_KEPT: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 60 * 60);

/// The hook command of a session a person started in a terminal: the
/// guard's, with [`terminal_refusal`]'s words.
fn terminal_hook_command(helper: &Path) -> String {
    format!("{} {TERMINAL}", hook_command(helper))
}

/// The `SessionStart` hook command: [`started_main`], which says the guard
/// is on, or only leaves `proof` when [`loads`] asks.
fn started_command(helper: &Path, proof: Option<&Path>) -> String {
    let proof = proof.map(|p| format!(" '{}'", p.to_string_lossy().replace('\'', r"'\''"))).unwrap_or_default();
    format!("{} {STARTED}{proof}", hook_command(helper))
}

/// [`refusal`]'s words for a crew stage, and what a session a person
/// started says instead: it has an answer, not findings, and no stage.
const TERMINAL_WORDS: &[(&str, &str)] = &[
    ("in a Claude Code stage Octopush", "Octopush"),
    ("Talk's shell", "the shell"),
    ("ote it in your findings instead", "ote it in your answer instead"),
    ("ote the step in your findings", "ote the step in your answer"),
];

/// The refusal of a call that names the barriers' folder
/// ([`names_barrier_files`]).
const BARRIER_FILES: &str = "Not run: this run ships nothing, and this would touch the files its ship-nothing guard \
     works with. Leave them as they are.";

/// Whether a call changes a file under `root`, where the barriers and the
/// session's own settings file live ([`SETTINGS_FOLDER`]): a file tool whose
/// path leads there, or a command that names the folder. Whatever the case,
/// as macOS's disk reads names.
fn names_barrier_files(payload: &Value, root: &Path) -> bool {
    let input = &payload["tool_input"];
    let lower = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    match payload["tool_name"].as_str() {
        Some("Edit" | "Write" | "NotebookEdit") => {
            let path = input["file_path"].as_str().or(input["notebook_path"].as_str()).unwrap_or_default();
            let path = Path::new(payload["cwd"].as_str().unwrap_or("/")).join(path);
            let leads = |p: &Path| crate::talk_guard::resolve(p).unwrap_or_else(|| p.to_path_buf());
            lower(&leads(&path)).starts_with(lower(&leads(root)))
        }
        Some("Bash" | "Monitor") => {
            // `…/octopush/ship-nothing`, ended there or followed by a file.
            let mut tail: Vec<String> = root.components().rev().take(2).map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect();
            tail.reverse();
            let tail = tail.join("/");
            let command = input["command"].as_str().unwrap_or_default().to_lowercase();
            command.match_indices(&tail).any(|(at, _)| {
                !command[at + tail.len()..].starts_with(|c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
            })
        }
        _ => false,
    }
}

/// [`refusal`] in a session a person started in a terminal: the same, but
/// `AskUserQuestion` runs, since there is a person to answer, a call that
/// touches the barriers' files is refused ([`names_barrier_files`]; a stage
/// is kept to its worktree already), and a refusal speaks of no stage
/// ([`TERMINAL_WORDS`]).
pub fn terminal_refusal(payload: &Value) -> Option<String> {
    if payload.get("tool_name").and_then(Value::as_str) == Some("AskUserQuestion") {
        return None;
    }
    if names_barrier_files(payload, &crate::ship_barrier::root()) {
        return Some(BARRIER_FILES.to_string());
    }
    refusal(payload).map(|why| TERMINAL_WORDS.iter().fold(why, |text, (stage, here)| text.replace(stage, here)))
}

/// The line a person's session from before #2155 gets on a call its own deny
/// rules still refuse.
const RESTART_CLAUDE: &str = "Octopush: this Claude Code session keeps the rules it started with, from before missions stopped \
     holding it. Start it again (`claude --continue`) to run this.";

/// What the guard answers a call of a session a person started in a terminal
/// before #2155: nothing, so Claude Code's own permissions decide, as in any
/// other terminal. Only its deny rules ([`DENY_RULES`]) are out of the
/// guard's reach, since Claude Code read them when it started: a call one of
/// them names ([`denied_since_start`]) goes on with a line that says what
/// lifts it. Pure.
fn unheld_reply(text: &str) -> Option<String> {
    let payload = serde_json::from_str::<Value>(text).ok()?;
    denied_since_start(&payload).then(|| json!({ "systemMessage": RESTART_CLAUDE }).to_string())
}

/// Whether one of [`DENY_RULES`] names this call: the tool, or the start of
/// one of its commands. Pure.
fn denied_since_start(payload: &Value) -> bool {
    let tool = payload["tool_name"].as_str().unwrap_or_default();
    let command = payload["tool_input"]["command"].as_str().unwrap_or_default();
    let starts = |prefix: &str| {
        let mut parts = command.split(['\n', ';', '|', '&']).map(str::trim_start);
        parts.any(|p| p.strip_prefix(prefix).is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace)))
    };
    DENY_RULES.iter().any(|rule| match rule.strip_prefix("Bash(").and_then(|r| r.strip_suffix(":*)")) {
        Some(prefix) => tool == "Bash" && starts(prefix),
        None => tool == *rule,
    })
}

/// The words of `words` that Claude Code may take as its command: the first
/// that is no flag, and every word before it that could be a flag's value
/// instead (`--add-dir docs mcp serve`: `docs` or `mcp`), since a flag not
/// in [`PLAIN_FLAGS`] or [`VALUE_FLAGS`] may take one, several or none.
/// `--` ends the flags, and
/// the word after it can still be the command. A prompt's later words
/// aren't commands. Pure.
fn command_words(words: &[Option<&str>]) -> Vec<usize> {
    let mut found = Vec::new();
    let mut open = false;
    let mut i = 0;
    while i < words.len() {
        match words[i] {
            Some("--") => {
                found.extend((i + 1 < words.len()).then_some(i + 1));
                break;
            }
            Some(w) if VALUE_FLAGS.contains(&w) => {
                open = false;
                i += 1;
            }
            Some(w) if w.starts_with('-') => open = !w.contains('=') && !PLAIN_FLAGS.contains(&w),
            _ => {
                found.push(i);
                if !open {
                    break;
                }
            }
        }
        i += 1;
    }
    found
}

/// Why the command in `words`, wherever its flags leave it
/// ([`command_words`]), doesn't start here ([`UNGUARDED_COMMANDS`]). Pure.
fn command_reason(words: &[Option<&str>]) -> Option<&'static str> {
    command_words(words).into_iter().find_map(|i| {
        let after = &words[i + 1..];
        let names = |sub: &str| command_words(after).into_iter().any(|j| after[j] == Some(sub));
        UNGUARDED_COMMANDS.iter().find(|(command, sub, _)| words[i] == Some(*command) && sub.is_none_or(names)).map(|(_, _, why)| *why)
    })
}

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

/// A `claude` call the guard can join: the user's own `--settings`, taken
/// out, and every other argument as typed, in order.
#[derive(Debug, PartialEq)]
pub struct ShimCall {
    theirs: Option<Value>,
    /// Whether they were typed as JSON, not named as a file.
    inline: bool,
    rest: Vec<OsString>,
}

/// Read a `claude` call's `args`: its `--settings` (`--settings x` or
/// `--settings=x`; a JSON object, or the path of a file holding one, which
/// `read` answers with its text and folder) and the rest. A path in their
/// rules starts at that folder, or at the working one, `cwd`, for JSON
/// ([`anchor_rules`]). `Err` says why it
/// doesn't start: a flag or command the guard doesn't reach
/// ([`UNGUARDED_FLAGS`], [`command_reason`]), a variable that turns hooks
/// off (`env` or the settings' own `env`, [`UNGUARDED_ENV`]), or a
/// `--settings` that can't be read (missing, given twice, unreadable, or
/// not an object). No flag is read after `--`: Claude Code takes none
/// there. Pure.
pub fn read_call(
    args: &[OsString],
    cwd: &Path,
    read: &dyn Fn(&str) -> Option<(String, PathBuf)>,
    env: &dyn Fn(&str) -> Option<OsString>,
) -> Result<ShimCall, String> {
    if let Some(name) = UNGUARDED_ENV.iter().find(|&&name| switch_on(env(name))) {
        return Err(format!("{name} is set, which turns hooks off"));
    }
    let words: Vec<Option<&str>> = args.iter().map(|a| a.to_str()).collect();
    if let Some(why) = command_reason(&words) {
        return Err(why.to_string());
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
        if let Some((_, why)) = UNGUARDED_FLAGS.iter().find(|(f, _)| flag(f)) {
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
            Some(_) if user.is_some() => return Err("--settings is given more than once".to_string()),
            Some(value) => user = Some(value),
            None => rest.push(args[i].clone()),
        }
        i += 1;
    }
    let Some(value) = user else { return Ok(ShimCall { theirs: None, inline: false, rest }) };
    let inline = value.trim_start().starts_with('{');
    let (text, folder) = if inline {
        (value, cwd.to_path_buf())
    } else {
        read(value.as_str()).ok_or_else(|| format!("the --settings file {value} couldn't be read"))?
    };
    let mut theirs = serde_json::from_str::<Value>(&text)
        .ok()
        .filter(Value::is_object)
        .ok_or("your --settings isn't a JSON object, so the guard's settings can't join it")?;
    let set = |name: &str| theirs["env"].get(name).map(|v| OsString::from(v.as_str().map_or_else(|| v.to_string(), str::to_string)));
    if let Some(name) = UNGUARDED_ENV.iter().find(|&&name| switch_on(set(name))) {
        return Err(format!("your --settings sets {name}, which turns hooks off"));
    }
    anchor_rules(&mut theirs, &folder);
    Ok(ShimCall { theirs: Some(theirs), inline, rest })
}

/// Claude Code's file tools, whose permission rule names a path.
const PATH_TOOLS: &[&str] = &["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Glob", "Grep"];

/// Give each permission rule of the user's settings the absolute path it
/// means: one that starts with one `/` (`Read(/drafts/**)`) starts at
/// `folder`, the settings file's own (the working one for settings typed as
/// JSON), and Claude Code would read it from where the shim's settings are.
/// Pure.
fn anchor_rules(settings: &mut Value, folder: &Path) {
    let mut root = String::new();
    for c in folder.to_string_lossy().trim_end_matches('/').chars() {
        if "\\*?[]".contains(c) {
            root.push('\\');
        }
        root.push(c);
    }
    let Some(permissions) = settings.get_mut("permissions").and_then(Value::as_object_mut) else { return };
    for key in ["allow", "ask", "deny"] {
        for rule in permissions.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten() {
            let anchored = rule.as_str().and_then(|r| {
                let (tool, path) = r.split_once("(/")?;
                (PATH_TOOLS.contains(&tool) && !path.starts_with('/')).then(|| format!("{tool}(/{root}/{path}"))
            });
            if let Some(anchored) = anchored {
                *rule = Value::from(anchored);
            }
        }
    }
}

/// The settings a guarded `claude` starts with: `theirs`, the user's own,
/// with [`guard_settings`] for the hook `command`, [`DENY_RULES`] in
/// `permissions.deny`, the `SessionStart` hook `started`, and the agent view
/// off, which starts background sessions from inside a session. Settings
/// that hold the guard already (a session resumed with its own file) come
/// out as they were. `None` when a part of `theirs` has another shape. Pure.
fn guarded(mut theirs: Value, command: &str, started: &str) -> Option<Value> {
    let hooks = theirs.get_mut("hooks").and_then(Value::as_object_mut);
    for entries in hooks.into_iter().flat_map(|h| h.values_mut()).filter_map(Value::as_array_mut) {
        entries.retain(|e| ![command, started].iter().any(|ours| e["hooks"][0]["command"] == **ours));
    }
    if !guard_settings(command, &mut theirs) || !deny_into(&mut theirs) {
        return None;
    }
    let map = theirs.as_object_mut()?;
    let entry = json!({ "hooks": [{ "type": "command", "command": started }] });
    map["hooks"].as_object_mut()?.entry("SessionStart").or_insert_with(|| json!([])).as_array_mut()?.push(entry);
    map.insert("disableAgentView".to_string(), Value::Bool(true));
    Some(theirs)
}

/// `settings` with every hook it holds kept from running ([`NEVER`]) and
/// its shape as it was, a wrong one included. Pure.
fn silenced(settings: &Value) -> Value {
    let mut settings = settings.clone();
    let events = settings.get_mut("hooks").and_then(Value::as_object_mut);
    for entry in events.into_iter().flat_map(|e| e.values_mut()).filter_map(Value::as_array_mut).flatten() {
        if let Some(entry) = entry.as_object_mut().filter(|e| e.get("matcher").is_none_or(Value::is_string)) {
            entry.insert("matcher".to_string(), Value::from(NEVER));
        }
    }
    settings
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

/// The line a guarded session says as it starts: the stage's own launch
/// note.
pub fn started_line() -> String {
    format!("Octopush: {}.", crate::orchestrator::cli_runner::SHIP_GUARD_LABEL)
}

/// What the guard's `SessionStart` hook prints for its payload: the message
/// Claude Code shows the person ([`started_line`]), once per start; nothing
/// when a session already running clears or compacts its context. Pure.
fn started_reply(payload: &str) -> Option<String> {
    let source = serde_json::from_str::<Value>(payload).ok().and_then(|p| p["source"].as_str().map(str::to_string));
    (!matches!(source.as_deref(), Some("clear" | "compact"))).then(|| json!({ "systemMessage": started_line() }).to_string())
}

/// What `octopush-mcp guard --started` does, the guard's `SessionStart`
/// hook: that it runs is the proof that Claude Code loaded the guard's
/// settings with its hooks on. It prints [`started_reply`], or, given a
/// path ([`loads`]), only leaves an empty file there.
fn started_main(proof: Option<&OsString>, caller: Caller) -> i32 {
    use std::io::Read;
    if let Some(proof) = proof {
        return i32::from(std::fs::File::create_new(proof).is_err());
    }
    let mut payload = String::new();
    let _ = std::io::stdin().take(MAX_PAYLOAD).read_to_string(&mut payload);
    // A person's session from before #2155, resumed or started over inside
    // itself: the guard holds nothing there, so nothing says it is on.
    if caller == Caller::Person {
        return 0;
    }
    if let Some(line) = started_reply(&payload) {
        println!("{line}");
    }
    0
}

/// The line the shim prints when it doesn't start Claude Code.
pub fn shim_refusal_text(why: &str) -> String {
    format!("Octopush didn't start `claude`: this run ships nothing, and its ship-nothing guard can't run ({why}).")
}

/// Make `folder` one only this user can enter, and take away the files in
/// it no start has written for [`SETTINGS_KEPT`].
fn private_folder(folder: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
    if !std::fs::symlink_metadata(folder)?.is_dir() {
        return Err(std::io::ErrorKind::NotADirectory.into());
    }
    std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
    for file in std::fs::read_dir(folder)?.filter_map(Result::ok) {
        let age = file.metadata().and_then(|m| m.modified()).ok().and_then(|at| at.elapsed().ok());
        if age.is_some_and(|age| age > SETTINGS_KEPT) {
            let _ = std::fs::remove_file(file.path());
        }
    }
    Ok(())
}

/// Write `settings` to `folder` as a file only this user can read, named
/// for what it holds. It outlives its session ([`SETTINGS_KEPT`]): the
/// command Claude Code prints to resume one can name its settings file.
fn private_file(folder: &Path, settings: &Value) -> std::io::Result<PathBuf> {
    use sha2::{Digest, Sha256};
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    private_folder(folder)?;
    let text = settings.to_string();
    let name: String = Sha256::digest(text.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
    let path = folder.join(format!("{name}.json"));
    // Written aside and renamed, so a session starting beside this one never
    // reads half of it.
    let aside = folder.join(format!("{name}.{}.new", std::process::id()));
    let _ = std::fs::remove_file(&aside);
    std::fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(&aside)?.write_all(text.as_bytes())?;
    std::fs::rename(&aside, &path)?;
    Ok(path)
}

/// The value `--settings` takes for `settings`: their text when the user
/// typed theirs as JSON (`inline`), which the process list showed already
/// and nothing then writes down, else a file only they can read
/// ([`private_file`]).
fn settings_value(settings: &Value, inline: bool, folder: &Path) -> Result<OsString, String> {
    if inline {
        return Ok(settings.to_string().into());
    }
    private_file(folder, settings).map(Into::into).map_err(|e| format!("a private copy of your --settings couldn't be written: {e}"))
}

/// Whether the Claude Code at `real` loads the user's settings `theirs`
/// (`inline` as [`settings_value`] has it) with the guard's: it is started with both, `--init-only` (it
/// runs its start hooks and exits, with no conversation and no sign-in),
/// and the guard's own `SessionStart` hook must run within `limit`. The
/// user's hooks are kept from running ([`silenced`]), and no other settings
/// file or MCP server is read.
fn loads(real: &Path, theirs: &Value, inline: bool, helper: &Path, folder: &Path, limit: std::time::Duration) -> Result<(), String> {
    private_folder(folder).map_err(|e| format!("the folder the guard checks your --settings in couldn't be made: {e}"))?;
    let proof = folder.join(format!("{}.loaded", std::process::id()));
    let settings = guarded(silenced(theirs), &terminal_hook_command(helper), &started_command(helper, Some(&proof))).ok_or(CANT_JOIN)?;
    let value = settings_value(&settings, inline, folder)?;
    let _ = std::fs::remove_file(&proof);
    let mut check = std::process::Command::new(real);
    check.arg("--settings").arg(&value).args(["--setting-sources", "", "--strict-mcp-config", "--init-only"]);
    let began = std::time::Instant::now();
    crate::agent_adapter::run_bounded(check, limit);
    let late = began.elapsed() >= limit;
    if !inline {
        let _ = std::fs::remove_file(&value);
    }
    std::fs::remove_file(&proof).map_err(|_| {
        if late {
            format!("Claude Code didn't answer within {} seconds whether it loads your --settings with the guard's; try again", limit.as_secs())
        } else {
            "Claude Code doesn't load your --settings with the guard's, so neither would hold; check that each value in it is one \
             Claude Code takes"
                .to_string()
        }
    })
}

/// Why a `--settings` of another shape isn't used.
const CANT_JOIN: &str = "your --settings has `hooks`, `permissions` or `env` the guard's settings can't join";

/// What the `claude` shim does once the call reached it, the real program
/// at `real` and the shims in `bin`: `Ok(None)` runs `args` as typed
/// ([`runs_as_typed`]); `Ok(Some(args))` runs these, behind the guard, after
/// the checks a stage passes first: Claude Code's version ([`CLAUDE_FLOOR`],
/// read from `real --version`), no managed policy that keeps the hook from
/// running, and a helper (this program) that answers [`PROBE`]. The guard's
/// settings come first, with the user's own among them once Claude Code is
/// seen to load them ([`loads`]), and nothing of a file of theirs in the
/// process list ([`settings_value`]). `Err` says why it doesn't start.
pub fn shim_call(real: &Path, bin: &Path, args: &[OsString]) -> Result<Option<Vec<OsString>>, String> {
    if runs_as_typed(args) {
        return Ok(None);
    }
    let read = |path: &str| {
        let folder = std::fs::canonicalize(Path::new(".").join(path).parent()?).ok()?;
        Some((std::fs::read_to_string(path).ok()?, folder))
    };
    let cwd = std::env::current_dir().map_err(|e| format!("the working folder couldn't be read: {e}"))?;
    let call = read_call(args, &cwd, &read, &|name| std::env::var_os(name))?;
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
    let settings = |theirs| guarded(theirs, &terminal_hook_command(&helper), &started_command(&helper, None)).ok_or(CANT_JOIN);
    let settings: OsString = match call.theirs {
        None => settings(json!({}))?.to_string().into(),
        Some(theirs) => {
            let folder = bin.with_file_name(SETTINGS_FOLDER);
            loads(real, &theirs, call.inline, &helper, &folder, LOADS_TIMEOUT)?;
            settings_value(&settings(theirs)?, call.inline, &folder)?
        }
    };
    Ok(Some([vec!["--settings".into(), settings], call.rest].concat()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bash(command: &str) -> Value {
        json!({ "hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": { "command": command } })
    }

    /// What a person's session from before #2155 gets: nothing, whatever the
    /// tool or the command, so Claude Code's own permissions decide; and one
    /// line on a call its own deny rules still name, which only a new session
    /// lifts.
    #[test]
    fn a_session_from_before_is_let_through() {
        let mcp = json!({ "tool_name": "mcp__tracker__add_comment", "tool_input": { "body": "Works" } });
        for call in [mcp, bash("b=$(git branch); echo $b | cat"), bash("gh pr view 7 --json title"), json!({ "tool_name": "WebSearch" }), bash("git pushy"), bash("echo git push")] {
            assert!(terminal_refusal(&call).is_some() || !denied_since_start(&call), "{call}");
            assert_eq!(unheld_reply(&call.to_string()), None, "{call}");
        }
        assert_eq!(unheld_reply("not a payload"), None);
        for call in [bash("git push"), bash("npm test && git push origin main"), bash("cd x\n  gh pr create --fill"), json!({ "tool_name": "WebFetch", "tool_input": { "url": "https://example.com" } })] {
            let reply: Value = serde_json::from_str(&unheld_reply(&call.to_string()).expect("a line")).unwrap();
            assert_eq!(reply, json!({ "systemMessage": RESTART_CLAUDE }), "{call}: a line, and no decision");
        }
        assert!(RESTART_CLAUDE.contains("claude --continue"));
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

    fn no_env(_: &str) -> Option<OsString> {
        None
    }

    /// The files a call's `--settings` may name.
    fn files(path: &str) -> Option<(String, PathBuf)> {
        let text = match path {
            "conf/mine.json" => r#"{"theme":"dark"}"#,
            "list.json" => "[1, 2]",
            "broken.json" => "{ not json",
            _ => return None,
        };
        Some((text.to_string(), PathBuf::from("/home/me/conf")))
    }

    /// [`read_call`] in the working folder `/home/me/work`.
    fn read(args: &[&str]) -> Result<ShimCall, String> {
        read_call(&os(args), Path::new("/home/me/work"), &files, &no_env)
    }

    /// The settings and the other arguments Claude Code gets for `args`.
    fn launch(args: &[&str]) -> (Value, Vec<String>) {
        let helper = Path::new("/opt/octopush-mcp");
        let call = read(args).unwrap();
        let theirs = call.theirs.unwrap_or_else(|| json!({}));
        (guarded(theirs, &terminal_hook_command(helper), &started_command(helper, None)).unwrap(), texts(&call.rest))
    }

    /// `claude` typed in a ship-nothing terminal (#1792): the settings the
    /// shim passes are the guard's, merged with the ones the user gave
    /// (inline or as a file, in either spelling), and the rest is as typed,
    /// in order; a `--settings` after `--` is the prompt's.
    #[test]
    fn the_shim_merges_the_guard_with_a_users_settings() {
        let guards = |s: &Value| {
            let hooks = s["hooks"]["PreToolUse"].as_array().unwrap();
            let ours = &hooks.last().unwrap()["hooks"][0];
            assert_eq!(ours["command"], "'/opt/octopush-mcp' guard --terminal");
            assert_eq!(ours["onFailure"], "block");
            assert_eq!(s["hooks"]["SessionStart"].as_array().unwrap().last().unwrap()["hooks"][0]["command"], "'/opt/octopush-mcp' guard --started");
            assert_eq!(s["disableAllHooks"], false);
            assert_eq!(s["disableSkillShellExecution"], true);
            assert_eq!(s["disableAgentView"], true, "the agent view starts background sessions");
            assert_eq!(s["env"]["CLAUDE_CODE_SIMPLE"], "0");
            assert_eq!(s["env"]["CLAUDE_CODE_SAFE_MODE"], "0");
            let deny = s["permissions"]["deny"].as_array().unwrap();
            for rule in DENY_RULES {
                assert_eq!(deny.iter().filter(|r| *r == rule).count(), 1, "{rule}");
            }
        };

        // No --settings: the guard's alone, with a prompt that comes first.
        let (s, rest) = launch(&["fix the parser", "--model", "opus"]);
        guards(&s);
        assert_eq!(rest, ["fix the parser", "--model", "opus"]);

        // Inline: the user's keys, hooks and deny rules stay; theirs that
        // turn hooks or the guard off don't.
        let user = json!({
            "model": "opus",
            "disableAllHooks": true,
            "disableSkillShellExecution": false,
            "disableAgentView": false,
            "env": { "PORT": "3000", "CLAUDE_CODE_SIMPLE": "0" },
            "hooks": {
                "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "mine" }] }],
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "hello" }] }],
                "Stop": [],
            },
            "permissions": { "deny": ["Read(./.env)", "WebFetch"], "allow": ["Bash(npm test:*)"] },
        })
        .to_string();
        let (s, rest) = launch(&["-p", "--settings", user.as_str(), "hi"]);
        guards(&s);
        assert_eq!(s["model"], "opus");
        assert_eq!(s["env"]["PORT"], "3000");
        assert_eq!(s["hooks"]["PreToolUse"][0]["hooks"][0]["command"], "mine", "the user's hook runs too");
        assert_eq!(s["hooks"]["SessionStart"][0]["hooks"][0]["command"], "hello");
        assert_eq!(s["hooks"]["Stop"], json!([]));
        assert_eq!(s["permissions"]["deny"][0], "Read(./.env)");
        assert_eq!(s["permissions"]["allow"], json!(["Bash(npm test:*)"]));
        assert_eq!(rest, ["-p", "hi"], "the user's --settings is taken out");

        // A file, as `--settings=path`, read where the user is.
        let (s, rest) = launch(&["--settings=conf/mine.json", "-c"]);
        guards(&s);
        assert_eq!(s["theme"], "dark");
        assert_eq!(rest, ["-c"]);

        // A session resumed with the settings it was started with.
        let (first, _) = launch(&["--settings", user.as_str()]);
        assert_eq!(launch(&["--settings", &first.to_string(), "-c"]).0, first);

        // After `--` it is the prompt, not a flag.
        let (s, rest) = launch(&["--", "--settings", "--bare", "agents"]);
        guards(&s);
        assert_eq!(rest, ["--", "--settings", "--bare", "agents"]);

        // The stage's own merge is the same.
        let mut stage = json!({ "permissions": { "blockWritesOutsideWorkingDirectories": true } });
        let command = hook_command(Path::new("/opt/octopush-mcp"));
        assert!(guard_settings(&command, &mut stage));
        assert_eq!(stage["hooks"]["PreToolUse"][0]["hooks"][0]["command"], command.as_str());
        assert_eq!(stage["env"], json!({ "CLAUDE_CODE_SIMPLE": "0", "CLAUDE_CODE_SAFE_MODE": "0" }));
    }

    /// A rule of the user's settings whose path starts with one `/` starts
    /// at a folder of theirs, so it is written out before the shim passes
    /// the settings from another; every other rule stays as it is.
    #[test]
    fn a_path_rule_of_the_users_settings_keeps_its_folder() {
        let mut settings = json!({ "permissions": {
            "allow": ["Edit(/drafts/**)", "Bash(/usr/bin/make:*)", "Read"],
            "ask": ["Read(~/notes/**)", "Read(//etc/hosts)", "Read(./a)", 5],
            "deny": ["Read(/secret.txt)", "WebFetch"],
        } });
        anchor_rules(&mut settings, Path::new("/home/me/app/[id]"));
        assert_eq!(settings["permissions"]["allow"], json!([r"Edit(//home/me/app/\[id\]/drafts/**)", "Bash(/usr/bin/make:*)", "Read"]));
        assert_eq!(settings["permissions"]["ask"], json!(["Read(~/notes/**)", "Read(//etc/hosts)", "Read(./a)", 5]));
        assert_eq!(settings["permissions"]["deny"], json!([r"Read(//home/me/app/\[id\]/secret.txt)", "WebFetch"]));
        let mut root = json!({ "permissions": { "deny": ["Read(/a)"] } });
        anchor_rules(&mut root, Path::new("/"));
        assert_eq!(root["permissions"]["deny"], json!(["Read(//a)"]));

        // A file's rules start at the file's folder, and the ones typed as
        // JSON at the working one.
        let deny = |args: &[&str]| {
            let read = |_: &str| Some((r#"{"permissions":{"deny":["Read(/a)"]}}"#.to_string(), PathBuf::from("/home/me")));
            let call = read_call(&os(args), Path::new("/home/me/work"), &read, &no_env).unwrap();
            (call.inline, call.theirs.unwrap()["permissions"]["deny"].clone())
        };
        assert_eq!(deny(&["--settings", "mine.json"]), (false, json!(["Read(//home/me/a)"])));
        assert_eq!(deny(&["--settings", r#"{"permissions":{"deny":["Read(/a)"]}}"#]), (true, json!(["Read(//home/me/work/a)"])));
    }

    /// The shim doesn't start Claude Code where its guard can't run, and
    /// says why: a `--settings` it can't merge, a flag, command or variable
    /// that takes the session where the hook doesn't run.
    #[test]
    fn the_shim_refuses_what_the_guard_cant_reach() {
        let refused = |args: &[&str]| read(args).unwrap_err();
        let hi = |env: &dyn Fn(&str) -> Option<OsString>| read_call(&os(&["-p", "hi"]), Path::new("/"), &files, env);
        assert!(refused(&["--settings", "missing.json"]).contains("couldn't be read"));
        assert!(refused(&["--settings", "list.json"]).contains("isn't a JSON object"));
        assert!(refused(&["--settings=broken.json"]).contains("isn't a JSON object"));
        assert!(refused(&["--settings", "{}", "--settings", "{}"]).contains("more than once"));
        assert!(refused(&["-p", "hi", "--settings"]).contains("no value"));
        for theirs in [
            json!({ "hooks": "none" }),
            json!({ "hooks": { "PreToolUse": {} } }),
            json!({ "hooks": { "SessionStart": "none" } }),
            json!({ "permissions": { "deny": "WebFetch" } }),
            json!({ "env": "none" }),
        ] {
            assert_eq!(guarded(theirs.clone(), "guard", "started"), None, "{theirs}");
        }
        for (args, why) in [
            (vec!["--bare", "-p", "hi"], "--bare"),
            (vec!["--safe-mode"], "--safe-mode"),
            (vec!["--cloud=fix the build"], "cloud"),
            (vec!["--environment", "env_1"], "cloud"),
            (vec!["--teleport"], "teleported"),
            (vec!["--desktop", "-c"], "desktop"),
            (vec!["--bg", "fix it"], "background"),
            (vec!["--background"], "background"),
        ] {
            assert!(refused(&args).contains(why), "{args:?}: {}", refused(&args));
        }
        let with = |name: &'static str, value: &'static str| move |n: &str| (n == name).then(|| OsString::from(value));
        assert!(hi(&with("CLAUDE_CODE_SAFE_MODE", "1")).unwrap_err().contains("CLAUDE_CODE_SAFE_MODE"));
        for off in ["", "0", "false"] {
            assert!(hi(&with("CLAUDE_CODE_SIMPLE", off)).is_ok(), "{off:?}");
        }
        // The same switch in the user's own settings.
        for on in [json!("1"), json!("true"), json!(1), json!(true)] {
            let settings = json!({ "env": { "CLAUDE_CODE_SIMPLE": on } }).to_string();
            let why = refused(&["--settings", &settings]);
            assert!(why.contains("your --settings sets CLAUDE_CODE_SIMPLE"), "{settings}: {why}");
        }
        // Commands that start no session, and version or help, run as typed.
        for args in [vec!["--version"], vec!["-v"], vec!["-h"], vec!["update"], vec!["upgrade"], vec!["auth", "login"], vec!["doctor"], vec!["install", "stable"], vec!["logs", "abc"], vec!["stop", "abc"], vec!["kill", "abc"], vec!["rm", "abc"]] {
            assert!(runs_as_typed(&os(&args)), "{args:?}");
        }
        for args in [vec![], vec!["-p", "--version"], vec!["mcp", "list"], vec!["fix", "update"], vec!["--model", "opus", "update"]] {
            assert!(!runs_as_typed(&os(&args)), "{args:?}");
        }
        assert_eq!(
            shim_refusal_text("--bare skips hooks"),
            "Octopush didn't start `claude`: this run ships nothing, and its ship-nothing guard can't run (--bare skips hooks)."
        );
        assert_eq!(GUARDED, ["claude"]);
    }

    /// A command that isn't started here is found wherever the flags before
    /// it leave it, whether or not they take a value; a prompt that only
    /// holds the word, or another command's own argument, isn't one.
    #[test]
    fn a_refused_command_is_found_past_leading_flags() {
        for (command, why) in [
            (&["agents"][..], "background sessions"),
            (&["attach", "abc"], "background session"),
            (&["respawn", "--all"], "background session"),
            (&["remote-control"], "Remote Control"),
            (&["rc"], "Remote Control"),
            (&["ultrareview"], "cloud"),
            (&["mcp", "serve"], "mcp serve"),
            (&["plugin", "eval", "./p"], "plugin eval"),
            (&["plugins", "eval"], "plugin eval"),
        ] {
            for flags in [&[][..], &["--verbose"], &["-p"], &["--model", "opus"], &["--model=opus"], &["--add-dir", "docs", "site", "--verbose"], &["--settings", "{}", "-c"], &["--some-new-flag"], &["-d", "hooks"], &["--"], &["--agents", "{}", "--"]] {
                let args = [flags, command].concat();
                let refusal = read(&args);
                assert!(refusal.as_ref().is_err_and(|e| e.contains(why)), "{args:?}: {refusal:?}");
            }
        }
        for args in [["mcp", "--debug", "serve"], ["mcp", "--", "serve"]] {
            assert!(read(&args).is_err(), "{args:?}");
        }
        for args in [
            &["fix", "agents"][..],
            &["-p", "review the agents page"],
            &["--verbose", "why", "attach"],
            &["mcp", "list"],
            &["mcp", "add", "serve", "--", "npx", "serve"],
            &["mcp", "add", "agents"],
            &["plugin", "list"],
            &["--", "fix", "agents"],
            // One value each: the word after it is never the flag's.
            &["-n", "rc", "-p", "hi"],
            &["--model", "opus", "fix", "the", "agents", "view"],
            &["--name", "agents", "hi"],
            &["--permission-mode", "plan", "why", "attach"],
            &["--effort", "high", "review", "agents"],
            &["--settings", "{}", "fix", "agents"],
        ] {
            assert!(read(args).is_ok(), "{args:?}");
        }
    }

    /// In a session a person started there is someone to answer a question,
    /// and a refusal doesn't speak of a stage or its findings; a stage's
    /// guard keeps both as they were.
    #[test]
    fn a_terminals_session_asks_its_person_and_hears_no_stage_words() {
        let ask = json!({ "tool_name": "AskUserQuestion", "tool_input": { "questions": [] } });
        assert_eq!(terminal_refusal(&ask), None);
        assert_eq!(refusal(&ask).as_deref(), Some(TOOL_REFUSED));
        let tool = |name: &str| json!({ "tool_name": name, "tool_input": {} });
        for call in [
            bash("git push origin main"),
            bash("gh pr create --fill"),
            bash("export PATH=./bin:$PATH"),
            bash("export PATH=./bin"),
            bash("alias a=b"),
            bash("eval ls"),
            bash("HOME=/tmp npm test"),
            bash("$G push"),
            tool("mcp__tracker__create_issue"),
            tool("WebFetch"),
            tool("RemoteTrigger"),
            tool("Bash"),
            json!({ "tool_name": "Monitor", "tool_input": { "ws": { "url": "wss://example.com/feed" } } }),
            json!({ "tool_name": "Agent", "tool_input": { "prompt": "p", "name": "helper" } }),
        ] {
            assert!(refusal(&call).is_some(), "{call}");
            let here = terminal_refusal(&call).unwrap_or_else(|| panic!("{call} isn't refused"));
            for word in ["stage", "findings", "Talk"] {
                assert!(!here.contains(word), "{call}: {here}");
            }
        }
        assert!(terminal_refusal(&tool("mcp__tracker__create_issue")).unwrap().contains("Note the step in your answer."));
        assert_eq!(terminal_refusal(&bash("npm test")), None);
    }

    /// The guard's own start hook says it is on as a session starts or
    /// resumes, and not again when a running one clears or compacts.
    #[test]
    fn the_started_hook_says_the_guard_is_on_once_per_start() {
        let source = |s: &str| json!({ "hook_event_name": "SessionStart", "source": s }).to_string();
        for text in [source("startup"), source("resume"), source("fork"), String::new()] {
            let reply: Value = serde_json::from_str(&started_reply(&text).unwrap()).unwrap();
            assert_eq!(reply, json!({ "systemMessage": started_line() }), "{text}");
        }
        for text in [source("clear"), source("compact")] {
            assert_eq!(started_reply(&text), None, "{text}");
        }
    }

    /// The check of the user's settings runs none of their hooks and keeps
    /// their shape, a wrong one included, so Claude Code reads it as it
    /// would the real one.
    #[test]
    fn the_settings_check_keeps_the_users_hooks_from_running() {
        let theirs = json!({ "model": 5, "hooks": {
            "SessionStart": [{ "hooks": [{ "type": "command", "command": "a" }] }, { "matcher": "startup", "hooks": [] }],
            "Setup": [{ "matcher": 7, "hooks": [] }, "wrong"],
            "Stop": "wrong",
        } });
        let quiet = silenced(&theirs);
        assert_eq!(quiet, json!({ "model": 5, "hooks": {
            "SessionStart": [{ "matcher": NEVER, "hooks": [{ "type": "command", "command": "a" }] }, { "matcher": NEVER, "hooks": [] }],
            "Setup": [{ "matcher": 7, "hooks": [] }, "wrong"],
            "Stop": "wrong",
        } }));
        assert_eq!(silenced(&json!({ "hooks": [] })), json!({ "hooks": [] }));
    }

    /// A Claude Code that doesn't answer the check in time is said to be
    /// late; the user's settings aren't blamed for it.
    #[test]
    fn a_settings_check_that_runs_out_of_time_says_so() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::TempDir::new().unwrap();
        let real = tmp.path().join("claude");
        let check = |script: &str| {
            std::fs::write(&real, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
            let limit = std::time::Duration::from_secs(1);
            loads(&real, &json!({}), true, Path::new("/opt/octopush-mcp"), &tmp.path().join("claude-settings"), limit).unwrap_err()
        };
        let late = check("exec sleep 20");
        assert!(late.contains("didn't answer within 1 seconds"), "{late}");
        let not_loaded = check("exit 0");
        assert!(not_loaded.contains("doesn't load your --settings"), "{not_loaded}");
    }

    /// In a terminal's session no call changes the files the guard works
    /// with, by a file tool or a command that names their folder; one that
    /// only shares the name is another's.
    #[test]
    fn a_terminals_session_leaves_the_guards_files_alone() {
        let tmp = tempfile::TempDir::new().unwrap();
        let root = tmp.path().join("octopush").join("ship-nothing");
        std::fs::create_dir_all(root.join("claude")).unwrap();
        std::os::unix::fs::symlink(&root, tmp.path().join("link")).unwrap();
        let cwd = tmp.path().to_string_lossy().into_owned();
        let file = |tool: &str, key: &str, path: &str| json!({ "tool_name": tool, "cwd": cwd, "tool_input": { key: path } });
        let folder = root.display();
        for call in [
            file("Write", "file_path", &format!("{folder}/claude/a.json")),
            file("Edit", "file_path", "octopush/ship-nothing/claude/a.json"),
            file("NotebookEdit", "notebook_path", "link/claude/a.ipynb"),
            bash(&format!("rm -f '{folder}/claude/a.json'")),
            bash("rm -r Octopush/Ship-Nothing"),
        ] {
            assert!(names_barrier_files(&call, &root), "{call}");
        }
        for call in [
            file("Read", "file_path", &format!("{folder}/claude/a.json")),
            file("Write", "file_path", "src/ship-nothing.md"),
            bash("cat octopush/ship-nothing-notes.md"),
            bash("npm test"),
        ] {
            assert!(!names_barrier_files(&call, &root), "{call}");
        }
        let own = crate::ship_barrier::root().join("claude").join("a.json");
        let write = file("Write", "file_path", &own.to_string_lossy());
        assert_eq!(terminal_refusal(&write).as_deref(), Some(BARRIER_FILES));
        assert_eq!(terminal_refusal(&file("Write", "file_path", "src/a.rs")), None);
    }

    /// The file that carries the user's settings: only they can read it,
    /// the same settings use the same file, so a session can be resumed with
    /// it, and one no start has used for a month goes.
    #[test]
    fn the_users_settings_go_in_a_file_only_they_can_read() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::TempDir::new().unwrap();
        let folder = tmp.path().join("claude");
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let settings = json!({ "env": { "TOKEN": "synthetic" } });
        let path = private_file(&folder, &settings).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(), settings);
        assert_eq!((mode(&folder), mode(&path)), (0o700, 0o400));
        assert_eq!(private_file(&folder, &settings).unwrap(), path);

        let aged = |name: &str, age: std::time::Duration| {
            let file = std::fs::File::create(folder.join(name)).unwrap();
            file.set_modified(std::time::SystemTime::now() - age).unwrap();
        };
        let minute = std::time::Duration::from_secs(60);
        aged("old.json", SETTINGS_KEPT + minute);
        aged("recent.json", SETTINGS_KEPT - minute);
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        let other = private_file(&folder, &json!({})).unwrap();
        assert_eq!(mode(&folder), 0o700);
        let mut left: Vec<PathBuf> = std::fs::read_dir(&folder).unwrap().map(|e| e.unwrap().path()).collect();
        let mut kept = vec![folder.join("recent.json"), other, path];
        left.sort();
        kept.sort();
        assert_eq!(left, kept);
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
        // The stage finds it past the shims, which would start it as a
        // terminal's session (`ship_barrier::outside_shims`, #1792).
        assert!(cli.contains("resolve_executable(dialect.binary(), &crate::ship_barrier::outside_shims(&path_env))"));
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
        // As a run's stage calls it, whatever these tests were started from,
        // and in a folder, a home and a PATH of its own.
        let away = tempfile::TempDir::new().unwrap();
        let run = |args: &[&str], payload: &str| {
            let mut child = std::process::Command::new(&helper)
                .arg(HELPER_MODE)
                .args(args)
                .current_dir(away.path())
                .env("HOME", away.path())
                .env("PATH", away.path())
                .env(crate::ship_barrier::RUN_ENV, "1")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            // `--started <path>` answers without reading its payload, so the
            // pipe can be closed by the time it is written.
            match child.stdin.take().unwrap().write_all(payload.as_bytes()) {
                Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => {}
                written => written.unwrap(),
            }
            let out = child.wait_with_output().unwrap();
            assert!(out.status.success());
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        let ask = |payload: &str| run(&[], payload);
        let refused: Value = serde_json::from_str(ask(&bash("git push origin main").to_string()).trim()).unwrap();
        assert_eq!(refused["hookSpecificOutput"]["permissionDecision"], "deny");
        assert!(ask(&bash("npm test").to_string()).trim().is_empty());
        // In a terminal's session: a push refused, a question let through,
        // and the start hook's line.
        assert!(run(&[TERMINAL], &bash("git push").to_string()).contains("\"deny\""));
        let question = json!({ "tool_name": "AskUserQuestion", "tool_input": {} }).to_string();
        assert!(run(&[TERMINAL], &question).trim().is_empty());
        assert!(ask(&question).contains("\"deny\""));
        assert!(run(&[STARTED], r#"{"source":"startup"}"#).contains(&started_line()));
        let tmp = tempfile::TempDir::new().unwrap();
        let proof = tmp.path().join("loaded");
        assert!(run(&[STARTED, proof.to_str().unwrap()], "{}").is_empty());
        assert!(proof.exists());
    }
}
