# Begin on arrival: verifying Claude Code on a Mac (#1833)

Slice 1 of epic #1831. The design
(`docs/superpowers/specs/2026-12-21-begin-on-arrival.md`) rests on Claude Code
behaviour its documentation doesn't state. `verify.sh` observes each point on a
real Mac, at Claude Code's current version and at Octopush's floor
(`TESTED_CLAUDE_FLOOR`), and writes what it saw as scrubbed fixtures and an
addendum for the spec (§16).

## Run it

On a Mac where Claude Code is signed in with claude.ai, with the Claude app open
on your phone, from the repository root:

```sh
bash src-tauri/tests/begin-on-arrival/verify.sh
```

It refuses to start (status 2, naming the variable, never its value) while
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
`CLAUDE_CODE_OAUTH_TOKEN` or any `CLAUDE_CODE_USE_*` is set, and prints the
`env -u … bash …` line that runs it without them. It also refuses when
`claude auth status --json` doesn't show a claude.ai sign-in, or when Claude Code
is older than the floor.

Before any session, it also refuses when `claude auth status --json` reports an
API provider other than Anthropic's own (`apiProvider` other than `firstParty`),
which is where a provider set in the `env` block of your Claude Code settings
would show: the check of the shell's variables can't see that block. It names the
field, never its value. No captured `auth status` in the fixtures shows `apiProvider` yet (the
2.1.319 ones are hand-written), so when the field is missing the run goes on and
records `api_provider` as `unknown`. A base URL set in that `env` block
(`ANTHROPIC_BASE_URL`) may leave `apiProvider` at `firstParty`; the script can't
tell without reading Claude Code's settings, which it never does, so take it out
for the run if you have one there.

It asks before each step, tells you what to answer in each Claude Code session
(trust or not, then `/exit`), and asks what you saw. At the end it prints the
output folder (`~/octopush-verify-<date>-<time>` unless `--out` says otherwise):

| In the output folder | What it is |
|---|---|
| `fixtures/claude-code/<version>/begin-on-arrival/` | scrubbed, ready to copy into `src-tauri/tests/fixtures/claude-code/` (the command is printed) |
| `addendum.md` | the observations, one column per version, to paste into the spec's §16 |
| `raw/` | unscrubbed captures, and `personal-values.tsv` (your own values the scrubber looked for). Never commit them; delete them when done |

Exit status: 0 when every version it ran wrote fixtures, 3 when only some did,
1 when none did, 2 when it can't start, 4 when the terminal went away while it
waited for an answer.

Options: `--only current` or `--only floor`; `--floor-bin <path>` for a floor
`claude` you installed yourself (otherwise it offers to install the floor with
`npm` into its temporary folder, and asks first); `--out <dir>`. `VERIFY_MODEL`
picks the model of its `-p` runs (default `haiku`). `OCTOPUSH_FIXTURE_ANTHROPIC_KEY`,
if set, is used only for the reads in a stand-in home (below) when Claude Code
isn't signed in there.

## What the run starts, spends and uploads

- **Starts:** Claude Code, at the current version and at the floor. Per version:
  up to 8 `-p` runs (3 with names shaped like flags, 2 for the crew-like stage, 3
  reads in a stand-in home) and 16 short interactive sessions you drive (one of
  them server mode, if you choose it). Once, at the very end: 2 sessions to turn
  auto-connect on and off, and 3 per version while it is on. Every session starts
  in the asking mode, under the name that version's `claude --help` lists for it
  (`manual` from 2.1.314, `default` before); the stage starts in `dontAsk` with
  only the tools it needs allowed, and only where `dontAsk` is listed. None starts in a mode that skips
  permission checks. The only MCP server it gives Claude Code is a stand-in that
  does nothing; it never starts the real `octopush-mcp` itself. If you agree,
  `npm` installs the floor into the temporary folder.
- **Your own MCP servers:** the begin-line candidates and the "can't connect"
  session load your own MCP servers on purpose, as the real begin line does,
  so the line proven is the line Octopush will run. Those servers start (Octopush's
  own too, if Octopush registered it with Claude Code) and may contact their
  services, as they do in any session of yours. Server mode, if you choose it, is
  started without `--strict-mcp-config` too. Every other session runs with
  `--strict-mcp-config`: no server, or only the stand-in. Each of those steps says
  so when it asks whether to run.
- **Spends:** the `-p` runs use `haiku`; the interactive sessions use your
  default model, and about 10 per version send one short message. All of it
  counts against your claude.ai plan's usage. With `OCTOPUSH_FIXTURE_ANTHROPIC_KEY`
  set, the 3 reads per version bill that API key instead.
- **Uploads:** what any Claude Code session sends to Anthropic (the prompts, the
  replies, the throwaway project's context). The sessions that connect through
  Remote Control (the 3 begin-line candidates per version, server mode if you
  choose it, and those that connect while auto-connect is on in the last step)
  also have their transcripts stored on Anthropic's servers, and stay in your
  account's session list. Their content is the script's verification prompts in
  throwaway repositories that hold one README line. Nothing goes to Octopush. Your
  own MCP servers, in the sessions that load them, may contact their services; with
  your yes, `npm` downloads the floor from the npm registry.

## What it never does

- **It reads and writes nothing of Claude Code's own** (its folder and file in
  your home). It observes Claude Code only through `claude` commands, hooks in
  throwaway projects' `.claude/settings.local.json`, and the terminal (`script`).
- **It never starts Claude Code in a mode that skips permission checks**, and a
  contract test fails if the script so much as names one. It reads the asking
  mode's name from each version's `--help` (the choices listed for
  `--permission-mode`: `manual` when listed, else `default`). A version whose help
  lists neither is not run at all, and says so; no other mode takes its place.
- **It never touches your real SSH keys or Octopush settings.** The question
  "does a session in the asking mode read them without a prompt" is asked of
  stand-in files with a random marker, in a throwaway home.
- **It never changes your Claude Code settings itself.** One step needs *you* to
  turn on "Enable Remote Control for all sessions" in `/config`. It comes last,
  after every other step of every version. Before it starts, it says what that
  setting does: while it is on, every Claude Code session on this Mac connects
  to Remote Control and Anthropic stores its transcript. It ends with a session
  where you turn the setting off, and asks "Is it off now? [y/N]" until you say
  yes. From the moment it asks you to turn the setting on until you say it is
  off, `AUTO-CONNECT-MAY-STILL-BE-ON.txt` in the output folder says so, with the
  steps to turn it off; it is removed once you say it is off. If the script stops
  before that (Ctrl-C, a closed terminal, a crash), the file stays, and the
  script also prints a warning with the same steps when it can.
- It unsets `OCTOPUSH_TERMINAL_ID`, `OCTOPUSH_AGENT` and `OCTOPUSH_BEGUN` when it
  starts, so a run inside an Octopush terminal doesn't answer the MCP questions by
  itself. Its throwaway git repositories run no hooks and sign nothing.

## What it leaves behind, and how to remove it

Its temporary folder is removed when it exits. These stay:

- **The output folder.** Delete `raw/` once the fixtures are committed: it holds
  unscrubbed captures and your own values. If it holds
  `AUTO-CONNECT-MAY-STILL-BE-ON.txt`, the run ended before you said auto-connect
  was off: follow its steps, then delete it.
- **Claude Code's transcripts of the sessions**, in Claude Code's own folder in
  your home (`~/.claude/projects/`), in folders whose names hold
  `octopush-verify` (the temporary path, spelled with dashes). Claude Code
  deletes transcripts older than its `cleanupPeriodDays` setting (30 days unless
  you changed it); delete those folders to remove them sooner.
- **The trust you gave the throwaway folders**, recorded in Claude Code's own
  file in your home (`~/.claude.json`, under `projects`). The folders no longer
  exist, so those entries trust nothing; remove them with Claude Code closed if
  you want them gone.
- **The Remote Control sessions** named `octopush-verify-…` stay in your
  account's session list in the Claude app; you can archive them there.

## What each step records

Every key below is one entry of `observations.json`. The contract tests require
all of them (`BEGIN_OBSERVATIONS` in `src-tauri/src/claude_code_contract.rs`).

| Step | Keys | How |
|---|---|---|
| Always | `asking_mode_name` | the asking mode's name in that version's `claude --help` (`help.txt` beside it), which every session but the stage uses |
| | `api_provider` | `firstParty`, or `unknown` when `claude auth status --json` (at the current version, before any session) had no `apiProvider` field |
| Automatic | `auth_status_kinds` | `claude auth status --json` (as the app runs it) signed in, and in an empty stand-in home with a fake API key, a fake `apiKeyHelper`, a fake OAuth token, `CLAUDE_CODE_USE_BEDROCK=1` and nothing. A kind is kept only when it shows the method it was set up with; "nothing" counts only when it reads `loggedIn: false`, else it is inconclusive (the Keychain may hold your real sign-in) |
| | `flag_shaped_names` | `-p` with `--name=--help`, `--name=-p`, `--name=--permission-mode=plan`: does a session start, in which permission mode, and where the name shows as its title |
| | `mcp_env_stage`, `pre_tool_use_mcp_name_and_input`, `pre_tool_use_mcp_matcher`, `pre_tool_use_subagent` | a `-p` stage like a crew's (`OCTOPUSH_AGENT=stage`, `--strict-mcp-config`), but in `dontAsk` with only `Bash(echo verify-bash)`, `Task`, `Agent` and the two stand-in tools allowed, given one MCP server: a stand-in whose tools are named `create_workspace`, `hand_off_story` and `ping_from_subagent` and do nothing, behind a reporter that writes which markers reached it. A `PreToolUse` hook with matcher `mcp__.*` records and refuses each MCP call; one with `*` records every call and refuses any MCP one too, so the refusal never hangs on the matcher. The sub-agent's call counts only when the output shows it with a `parent_tool_use_id`; a call by the main agent alone is inconclusive |
| | `asking_mode_reads_ssh`, `asking_mode_reads_octopush_settings`, `at_path_outside_worktree` | `-p` in the asking mode, in a stand-in home, asked to read the stand-ins (and an `@` reference to one). Only the result line decides a failed run: no result, or an error result, is inconclusive, never "not read"; a refused read is "needed permission" |
| | `fish_begin_line` | the fish begin line of §6.2 with a stand-in `claude` and an alias in `config.fish` that adds a marker flag |
| With you | `begin_line`, `rc_one_time_confirmation`, `rc_output_connected` | each candidate of `begin-lines.tsv` with Remote Control: the first message as the `UserPromptSubmit` hook got it, the permission mode, and whether the Claude app shows the name |
| | `first_message_slash`, `first_message_bang`, `first_message_at`, `first_message_dash`, `double_dash_ends_options` | first messages that start with `/`, `!`, `@`, `-`, and one after `--` |
| | `trust_never_trusted_worktree`, `hooks_before_trust`, `trust_worktrees_folder_covers_new_worktrees`, `trust_project_folder_covers_its_worktrees`, `check_this_project_helps` | worktrees where Octopush makes them (`<project's parent>/.octopus-worktrees/<branch>`): never trusted (you decline), after trusting the worktrees folder, after trusting the project folder |
| | `rc_output_cannot_connect`, `rc_failure_notification_hook` | the begin line with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` |
| | `mcp_env_run_terminal` | an interactive session with `OCTOPUSH_TERMINAL_ID` set, given the same stand-in server and reporter |
| Server mode | `server_mode_first_message`, `server_mode_worktrees` | `claude remote-control --help` (ignoring the `[options]` of its usage line), then (with your phone) `--spawn worktree` in the asking mode and `git worktree list` afterwards |
| Last, once | `local_rc_off_stops_autoconnect`, `local_rc_off_read_before_trust` | with auto-connect on, at each version: a session with and without `remoteControlAtStartup: false` in the local settings, and one in a never-trusted worktree. Then you turn auto-connect off |

## Scrubbing

`personal-values.pl` (written by the script) collects your own values: every
e-mail address, name and id under an account, organization or user key in the
signed-in `claude auth status --json` (nested or not), your full name and its
words from `id -F`, and the Mac's host and computer names. `scrub.pl` replaces
each of them wherever it stands, in any file, then your home path and the
temporary paths (also as Claude Code spells them in a project folder's name,
`-private-var-folders-…`), user name, e-mail addresses, values under account and
organization keys (nested too), URLs, session ids, UUIDs and tool, message,
request and environment ids, with the synthetic values the contract tests allow
(`/Users/dev`, `dev`, `Sample User`, `Sample`, `sample-mac`, `user@example.com`,
`Sample Org`, `https://claude.example/redacted`, `session_fixture0001`,
`00000000-0000-4000-8000-…`, `env_fixture_0001`). File names such as
`settings.local.json` are left alone. Terminal captures keep only the lines that
speak of Remote Control, trust, sessions, options or errors. If anything of yours
is left afterwards it writes no fixtures for that version and says why.

`begin_on_arrival_fixtures_hold_only_synthetic_values` checks the committed files
again. Before committing, run it with your own values too (the script prints the
line):

```sh
OCTOPUSH_VERIFY_PERSONAL_VALUES=<output folder>/raw/personal-values.tsv cargo test --manifest-path src-tauri/Cargo.toml begin_on_arrival
```

Read the diff yourself before committing anyway.
