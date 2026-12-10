# Claude Code contract fixtures — v2.1.335 (partial, not a full recording)

Not a full recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.335 (or later) is made, carry these files into it by hand.

## Provenance

| File | Surface | Source |
|---|---|---|
| `hooks/interrupt.json` | the JSON an `Interrupt` command hook reads on stdin when the user stops a turn (Esc). Claude Code 2.1.335's changelog: "Added an `Interrupt` hook event that fires when a turn is interrupted" | **synthetic** — only the fields every hook payload carries (`session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`); whatever else 2.1.335 adds is unknown. `parse_hook_event` reads `hook_event_name` and `session_id` only. Replace with a scrubbed real capture when one is made |
| `hooks/stop-failure-rate-limit.json` | the JSON a `StopFailure` command hook reads when a turn ends on an API error, here a rate limit: the common fields, then `error` (the error type, one of the event's documented matcher values), `error_details` and `last_assistant_message` | **synthetic** — field names as the hooks reference (code.claude.com/docs/en/hooks) gives them; the details and message text are made up. **The error-type field name is not verified against a live payload** (`agent_adapter::STOP_FAILURE_ERROR_FIELD`): if 2.1.335 names it otherwise, every failure still reads as one, of an unknown kind (`stopped: error`), until the constant is corrected. Replace with a scrubbed real capture when one is made |
| `hooks/stop-failure-billing.json` | the same for a billing error (`error: "billing_error"`) | **synthetic**, as above |
| `stream-json/autocompact-thrashing.jsonl` | the `result` of a `claude -p --output-format stream-json --verbose` run that gave up because auto-compaction kept thrashing: `subtype: error_during_execution`, `is_error: true`, the error in `result`, naming the instruction files the context loads on every turn; exit 1 | **synthetic** — the behaviour is from the 2.1.335 changelog ("Improved the "Autocompact is thrashing" error to name instruction files such as CLAUDE.md"). The message's exact wording, the field it arrives in and the subtype are **assumed**: the parser keys only on the phrase "Autocompact is thrashing" (in `result`, an `errors` entry or stderr) and keeps only the `.md` paths after it. Replace with a scrubbed real capture when one is made |
| `stream-json/worktree-path-refused.jsonl` | a `claude -p --output-format stream-json --verbose` crew stage in a worktree whose two Bash calls naming a slashed path or branch (`pytest tests/eval -q`, `git checkout feature/eval-split`) Claude Code refused, then a `success` `result` listing both in `permission_denials` (`tool_name`, `tool_use_id`, `tool_input`); exit 0 | **synthetic** — the field names are those of the 2.1.326 `result-with-denials.jsonl`; the refusal is the bug the 2.1.337 changelog fixes ("Fixed worktree sessions and subagents refusing commands that name a path or branch such as `tests/eval` or `x/source`"). The refusal's tool-result wording is **assumed**: the parser reads only `permission_denials`. Replace with a scrubbed real capture when one is made |

The 2.1.334 directory holds the same compaction failure on an older CLI, whose
message names no files. The exit code isn't in the files; the tests pass it.

## How to record them

In a scratch project with `StopFailure` and `Interrupt` command hooks in
`.claude/settings.local.json` that copy stdin to a file: press Esc in a running
turn for `Interrupt`; for `StopFailure`, a turn that hits an API error (an
exhausted plan gives `rate_limit`; a key with no credit gives `billing_error`;
a revoked key gives `authentication_failed`). Scrub ids and paths as the
2.1.327 fixtures did, and keep `error_details` / `last_assistant_message` as
recorded unless they hold account data.

For `stream-json/autocompact-thrashing.jsonl`, run `claude -p --output-format
stream-json --verbose` in a project whose CLAUDE.md and other instruction files
fill most of the context window, give it a long task, and keep the final
`result` line once it gives up; scrub paths and ids the same way.

For `stream-json/worktree-path-refused.jsonl`, run the same command with
2.1.335 or 2.1.336 inside a git worktree and ask it to run `pytest tests/eval`
and check out `feature/<name>`; keep the run if either call is refused.
