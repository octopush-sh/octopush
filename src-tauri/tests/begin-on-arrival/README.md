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

It asks before each step, tells you what to answer in each Claude Code session
(trust or not, then `/exit`), and asks what you saw. At the end it prints the
output folder (`~/octopush-verify-<date>-<time>` unless `--out` says otherwise):

| In the output folder | What it is |
|---|---|
| `fixtures/claude-code/<version>/begin-on-arrival/` | scrubbed, ready to copy into `src-tauri/tests/fixtures/claude-code/` (the command is printed) |
| `addendum.md` | the observations, one column per version, to paste into the spec's §16 |
| `raw/` | unscrubbed captures. Never commit them; delete them when done |

Options: `--only current` or `--only floor`; `--floor-bin <path>` for a floor
`claude` you installed yourself (otherwise it installs the floor with `npm` into
its temporary folder); `--out <dir>`. `VERIFY_MODEL` picks the model of its `-p`
runs (default `haiku`). `OCTOPUSH_MCP` points at `octopush-mcp` if the app isn't
in `/Applications`. `OCTOPUSH_FIXTURE_ANTHROPIC_KEY`, if set, is used only for the
reads in a stand-in home (below) when Claude Code isn't signed in there.

## What it never does

- **It reads and writes nothing of Claude Code's own** (its folder and file in
  your home). It observes Claude Code only through `claude` commands, hooks in
  throwaway projects' `.claude/settings.local.json`, and the terminal (`script`).
  Claude Code itself records the trust you give the throwaway folders, as it does
  for any folder.
- **It never touches your real SSH keys or Octopush settings.** The question
  "does a session in the asking mode read them without a prompt" is asked of
  stand-in files with a random marker, in a throwaway home.
- It never changes your Claude Code settings. One step asks *you* to turn on
  "Enable Remote Control for all sessions" in `/config`, and reminds you to turn
  it off.
- It unsets `OCTOPUSH_TERMINAL_ID`, `OCTOPUSH_AGENT` and `OCTOPUSH_BEGUN` when it
  starts, so a run inside an Octopush terminal doesn't answer the MCP questions by
  itself.

Everything it makes lives in one temporary folder, removed when it exits.

## What each step records

Every key below is one entry of `observations.json`. The contract tests require
all of them (`BEGIN_OBSERVATIONS` in `src-tauri/src/claude_code_contract.rs`).

| Step | Keys | How |
|---|---|---|
| Automatic | `auth_status_kinds` | `claude auth status --json` (as the app runs it) signed in, and in an empty stand-in home with a fake API key, a fake `apiKeyHelper`, a fake OAuth token, `CLAUDE_CODE_USE_BEDROCK=1` and nothing |
| | `flag_shaped_names` | `-p` with `--name=--help`, `--name=-p`, `--name=--dangerously-skip-permissions`: does a session start, in which permission mode |
| | `mcp_env_stage`, `pre_tool_use_mcp_name_and_input`, `pre_tool_use_mcp_matcher`, `pre_tool_use_subagent` | a `-p` stage like a crew's (`bypassPermissions`, `OCTOPUSH_AGENT=stage`, `--strict-mcp-config`), given `octopush-mcp` (behind a reporter that writes which markers reached it) and a stand-in server whose tools are named `create_workspace`, `hand_off_story` and `ping_from_subagent` and do nothing. A `PreToolUse` hook with matcher `mcp__.*` records and refuses each MCP call; one with `*` records every call and refuses any MCP one too, so no call reaches `octopush-mcp` even if the matcher matches nothing |
| | `asking_mode_reads_ssh`, `asking_mode_reads_octopush_settings`, `at_path_outside_worktree` | `-p` in the asking mode, in a stand-in home, asked to read the stand-ins (and an `@` reference to one). A run with no result, or an error result, is recorded as inconclusive, never as "not read" |
| | `fish_begin_line` | the fish begin line of §6.2 with a stand-in `claude` and an alias in `config.fish` |
| With you | `begin_line`, `rc_one_time_confirmation`, `rc_output_connected` | each candidate of `begin-lines.tsv` with Remote Control: the first message as the `UserPromptSubmit` hook got it, the permission mode, and whether the Claude app shows the name |
| | `first_message_slash`, `first_message_bang`, `first_message_at`, `first_message_dash`, `double_dash_ends_options` | first messages that start with `/`, `!`, `@`, `-`, and one after `--` |
| | `trust_never_trusted_worktree`, `hooks_before_trust`, `trust_worktrees_folder_covers_new_worktrees`, `trust_project_folder_covers_its_worktrees`, `check_this_project_helps` | worktrees where Octopush makes them (`<project's parent>/.octopus-worktrees/<branch>`): never trusted (you decline), after trusting the worktrees folder, after trusting the project folder |
| | `rc_output_cannot_connect`, `rc_failure_notification_hook` | the begin line with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` |
| | `local_rc_off_stops_autoconnect`, `local_rc_off_read_before_trust` | with auto-connect on: a session with and without `remoteControlAtStartup: false` in the local settings, and one in a never-trusted worktree |
| | `mcp_env_run_terminal` | an interactive session with `OCTOPUSH_TERMINAL_ID` set, given the same `octopush-mcp` reporter |
| Server mode | `server_mode_first_message`, `server_mode_worktrees` | `claude remote-control --help`, then (with your phone) `--spawn worktree` and `git worktree list` afterwards |

The `-p` runs cost a few cents on your plan; the interactive ones are short.

## Scrubbing

`scrub.pl` (written by the script) replaces your home path and the temporary paths
(also as Claude Code spells them in a project folder's name, `-private-var-folders-…`),
user name, full name,
host names, e-mail addresses, account and organization fields, URLs, session ids,
UUIDs and tool/message ids with the synthetic values the contract tests allow
(`/Users/dev`, `dev`, `Sample User`, `sample-mac`, `user@example.com`,
`Sample Org`, `https://claude.example/redacted`, `session_fixture0001`,
`00000000-0000-4000-8000-…`). Terminal captures keep only the lines that speak of
Remote Control, trust, sessions, options or errors. If anything personal is left
afterwards it writes no fixtures for that version and says why.
`begin_on_arrival_fixtures_hold_only_synthetic_values` checks the committed files
again. Read the diff yourself before committing anyway.
