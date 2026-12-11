# Claude Code contract fixtures — v2.1.340 (partial, synthetic only)

Not a full recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.340 (or later) is made, carry these files into it by hand.

Changes from Claude Code 2.1.340's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)):

- skills, commands and agents from a project or plugin no longer load when the
  frontmatter at the top of their file is over 64 KB, and `/status` names the
  file;
- a Team or Enterprise login that expires usually stops the run instead of
  continuing on a saved Console sign-in;
- managed settings can lock (`lockedEffortLevel`) or cap (`maxEffortLevel`)
  the effort level.

## Provenance

| File | Surface | Source |
|---|---|---|
| `skills/frontmatter-limit/SKILL.md` | a committed skill with a small frontmatter (`name`, `description`, `allowed-tools`) | **hand-written** for the test, in the documented syntax (code.claude.com/docs/en/skills). The test pads its `description` so the frontmatter is exactly 64 × 1024 bytes, then one byte more |
| `agents/frontmatter-limit.md` | a committed agent with a small frontmatter (`name`, `description`, `tools`, `model`) | **hand-written**, as above (code.claude.com/docs/en/sub-agents) |
| `stream-json/sign-in-expired.jsonl` | a `claude -p --output-format stream-json --verbose` crew stage on a claude.ai sign-in (`apiKeySource: "none"`) whose Team or Enterprise login expired mid-run: some work, then a synthetic assistant message (`model: "<synthetic>"`, `error: "authentication_failed"`) and an error `result` that carries the same words; exit 1 | **synthetic** — the behaviour is from the 2.1.340 changelog ("Changed Claude Code to usually stop when a Team or Enterprise login expires, instead of continuing on a saved Console sign-in"). The shape follows the 2.1.314 `subscriber-rate-limit-rejected.jsonl` recording (its CLI notice and `is_error` result), and `authentication_failed` is a documented `StopFailure` matcher value. The message's exact wording is **assumed**: `cli_runner::apply_sign_in_expired` keys on the `authentication_failed` notice, or on the phrases "OAuth token has expired", "Please run /login" and a login or sign-in that "expired" in the error. Replace with a scrubbed real capture when one is made |
| `stream-json/transcript-not-saved.jsonl` · `stream-json/transcript-not-saved.stderr.txt` | a `claude -p --output-format stream-json --verbose` crew stage that finished its work but couldn't write its transcript (a read-only `~/.claude/projects/<slug>` dir): a `system` notification warning so, the agent's reply and a `success` result; exit 0. The stderr file is the same warning as the CLI might print it there | **synthetic** — the behaviour is from the 2.1.340 changelog ("Added warnings … when `claude -p` can't save its transcript"). The notification's shape follows the 2.1.314 `notification.jsonl` recording. Whether the warning reaches stderr, the stream or both, and its exact wording, are **assumed**: `cli_runner::transcript_not_saved_text` keys on "transcript" next to a failed save or write, in either order. Replace with a scrubbed real capture when one is made |
| `managed-settings/locked-effort.json` | managed settings that lock Claude Code's effort level (`lockedEffortLevel: "medium"`) | **synthetic** — the 2.1.340 changelog says "Added `lockedEffortLevel` to managed settings, so admins can lock the effort level for their organization" (https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). That the value is one of the `--effort` level tokens is **assumed**. Replace with a real document when available |
| `managed-settings/max-effort.json` | managed settings that cap Claude Code's effort level (`maxEffortLevel: "high"`) | **synthetic** — the same changelog names `maxEffortLevel` among the managed settings keys ("Fixed a mistyped `maxEffortLevel` … in managed settings being ignored without a warning"). The value's shape is **assumed**, as above |
| `managed-settings/mistyped-effort.json` | managed settings whose effort keys don't read: `lockedEffortLevel` as a number, `maxEffortLevel` misspelt (`"hihg"`) | **synthetic** — the same changelog entry; Octopush reads such a value as unset |

The exit code isn't in the stream-json file `sign-in-expired.jsonl`; the tests
pass it.

Assumptions for the frontmatter files: "the frontmatter" is the bytes between
the opening and closing `---` lines, line breaks included and the fences left
out, and "64 KB" is 65,536 bytes; a file of exactly that size still loads.
Replace with a real capture (a `/status` line naming the file) when one is made.

## How to record the sign-in expiry

Sign Claude Code in with a Team or Enterprise account, start a long
`claude -p --output-format stream-json --verbose` run in a scratch project, and
end the org login while it runs (an admin can revoke the session, or let it
reach its end). Keep the run from `system/init` to the `result` line, and the
CLI's stderr beside it as `sign-in-expired.stderr.txt` if it wrote any. Scrub
ids, paths and the account as the 2.1.327 fixtures did.

For the unsaved transcript: in a scratch project, make its
`~/.claude/projects/<slug>` dir read-only (`chmod a-w`), run a short
`claude -p --output-format stream-json --verbose` task, and keep stdout as
`transcript-not-saved.jsonl` and stderr as `transcript-not-saved.stderr.txt`.
Note the exit code. Restore the dir's permissions afterwards.

For the managed-settings files, copy an organization's `managed-settings.json`
(or a drop-in from `managed-settings.d/`) that sets `lockedEffortLevel` or
`maxEffortLevel`, keeping only the effort keys.
