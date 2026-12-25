# Claude Code contract fixtures — v2.1.353 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. Issue #1820 asks for a
recording of these three runs; the builder that wrote them had no Claude Code
sign-in to make one. When a recording of 2.1.353 (or later) is made, replace
these files with it and fix `cli_runner::BackgroundWatch` to the events it
shows.

The behaviour, from Claude Code's headless docs
([headless](https://code.claude.com/docs/en/headless)): after its turn a
`claude -p` run "can stay open to wait for background work that Claude
started"; for "Background subagents and workflows: the run stays open until
each one finishes or the 10-minute cap ends the wait"; and "a message such as a
task notification can follow a result and start another turn". The 2.1.353
changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/refs/heads/main/CHANGELOG.md))
added `earlier_results` to the JSON output for that case.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/background-subagent.jsonl` | a test stage starts the suite in a background subagent (`Agent` with `run_in_background`), answers that it is running (`result` 1), then the subagent's notification starts a second turn whose `result` holds the real answer and the session's running cost | **synthetic** — the two results and the notification between them are from the docs quoted above. The `system/task_started` and `system/task_notification` events, their `task_id` / `tool_use_id` / `task_type` fields and the `local_agent` / `local_bash` values are **assumed**; so is the notification's `user` message. Event shapes otherwise follow the 2.1.351 fixtures |
| `stream-json/background-command-ends.jsonl` | a stage starts a build with `Bash` `run_in_background`, answers, and the build's end brings a second turn | **synthetic**, as above. Whether a background command's end starts another turn is **assumed**; Octopush gives such a command only the 30s settle either way |
| `stream-json/background-dev-server.jsonl` | a stage starts a dev server with `Bash` `run_in_background` and answers; the server never ends | **synthetic**, as above |

Also **assumed**, and to check against a recording:

- **Each `result`'s `usage` is that turn's own tokens**, while `total_cost_usd`
  is the session's running total (in these files the second result's usage,
  260/9, is the second turn's message alone). `cli_runner::later_result_line`
  therefore adds each later result's usage to the earlier ones' and keeps the
  larger cost. If a recording shows usage as a running total too, take the
  last result's usage instead, or the stage double-counts its tokens.
- **A `task_notification` whose `status` isn't `completed`** (these files only
  have `completed`; `stopped` in the tests is a guess) means the work ended
  without its results, as when Claude Code's own wait ceiling stops it.
  `BackgroundWatch` reads any other status that way, and no status as
  completed.

The runner doesn't depend on the `task_*` shapes alone: any top-level
`assistant` or `user` message after a `result` starts a later turn, which
the stage reads to its own `result`.

The exit code isn't in the files; the tests pass it (0), and stand the
open pipe of a CLI still running behind each.

## How to record it

With Claude Code 2.1.353 installed and signed in, in a scratch project with a
`package.json` whose `test` script sleeps a minute and whose `dev` script
serves forever, run
`claude -p --output-format stream-json --verbose --permission-mode bypassPermissions`
three times, with prompts that ask Claude to (a) run the tests in a background
subagent and report the result, (b) run the build in the background and say
when it is done, (c) start the dev server in the background. Keep stdout (stop
run (c) after a minute) and scrub ids and paths as the 2.1.327 fixtures did.
