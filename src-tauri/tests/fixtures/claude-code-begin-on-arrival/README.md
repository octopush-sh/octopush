# Begin on arrival, slice 1: what Claude Code does on a Mac

Recorded output of the real `claude` CLI, for epic #1831 (design:
`docs/superpowers/specs/2026-12-21-begin-on-arrival.md`, §2.2 and §15 slice 1). Each
`<version>/` directory is one Claude Code version: the floor (`TESTED_CLAUDE_FLOOR`) and the
one that was current when the owner ran the script.

**Nothing is recorded yet.** The design's addendum (§16) holds placeholders until the owner
runs the script once on a signed-in Mac.

## Recording

From the repository, on a Mac with Claude Code installed:

```sh
python3 -I src-tauri/tests/begin-on-arrival/verify.py
```

It prints where its output went. It gives every `claude` it starts a home of its own
(`HOME` and `CLAUDE_CONFIG_DIR` in a fresh temporary folder): it never reads or writes
`~/.claude`, `~/.claude.json`, `~/.ssh` or `~/.octopush/settings.json`, and the
sensitive-file checks read stand-ins in that temporary home. It watches Claude Code only
through command output, the terminal's screen and hooks it writes into throwaway
worktrees. A few steps need the person (signing in with claude.ai, answering a question
Claude Code asks, looking at the Claude app); it says what to do each time.

The floor is installed with `npm install @anthropic-ai/claude-code@<floor>` into the
temporary folder (`--floor-claude <path>` uses a binary instead). `octopush-mcp` comes
from this checkout (`cargo build --bin octopush-mcp`, or `OCTOPUSH_MCP=<path>`), because the
environment check needs its `--report-markers` flag.

## What a version directory holds

| File | What |
|---|---|
| `VERSION` | the version, as `claude --version` printed it |
| `observations.json` | one entry per item of slice 1 (`observed`, `evidence`, `how`: `auto`, `screen` or `owner`), and `begin_line.working_forms` |
| `observations.md` | the same as a table, for the design's addendum |
| `screens/*.txt` | the terminal's screen as plain text (escapes removed), one per session |
| `hooks/<case>/*.jsonl` | the payloads of the `SessionStart`, `UserPromptSubmit`, `Notification` and `SessionEnd` hooks the script wrote into each worktree; `hooks/begin-form-<n>/message.txt` is the first message that form sent |
| `auth-status/*.json` | `claude auth status` (exit code, output with every value but `loggedIn`, `authMethod`, `apiProvider`, `apiKeySource` and `subscriptionType` replaced) for no sign-in, claude.ai, an API key, a long-lived token, a third-party provider and an `apiKeyHelper` |
| `mcp/markers-*.json` | what `octopush-mcp --report-markers` saw: `OCTOPUSH_TERMINAL_ID` and `OCTOPUSH_AGENT`, yes or no |
| `stage-hooks/` | a `-p` stage's `PreToolUse` payloads under an `mcp__.*` matcher and a `*` matcher, and the tool calls in its stream |
| `stand-in/argv.txt` | the begin line in every shell on the Mac, against a stand-in `claude` |
| `server-mode/` | `claude remote-control --help`, and the worktrees a server made |

The contract tests (`src-tauri/src/claude_code_contract.rs`) check, once a recording is here:
the floor is among them; every item has an observation; the form Octopush uses
(`handoff_begin::BEGIN_FORM`) delivered the message as the first turn in the asking mode; and
a real `PreToolUse` payload for an MCP tool is one `ship_guard` reads and refuses.

## Scrubbing

The script scrubs before it copies anything here, and refuses to copy when its leak check
still finds something; the contract tests grep every file again. Replaced:

- the account: every value `claude auth status` printed but the five above → `redacted`;
  any other email → `dev@example.com`;
- paths: the temporary home → `/Users/dev`, the temporary folder → `/Users/dev/verify`, your
  home → `/Users/dev`;
- the host name and computer name → `sample-mac`; your user name → `dev`;
- UUIDs → `aaaaaaaa-0000-4000-8000-…`; `session_…` → `session_fixtureNNNN`;
- URLs → the host if it is `claude.ai`, `code.claude.com` or `anthropic.com`, otherwise
  `example.invalid`, with the path replaced by `/redacted`;
- `sk-ant-…` keys → `sk-ant-fixture-redacted`; `org_…` → `org-redacted`.

The raw output stays in the temporary folder the script names, for you to read and delete.
Review the diff yourself before committing it.
