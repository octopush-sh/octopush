# Claude Code contract fixtures — v2.1.353 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.353 (or later) is made, carry these files into it by hand.

The change, from Claude Code 2.1.353's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/refs/heads/main/CHANGELOG.md)):
with `ANTHROPIC_AUTH_TOKEN` and a custom `ANTHROPIC_BASE_URL`, Claude Code no
longer sets `x-api-key` from the token; only `ANTHROPIC_API_KEY`,
`apiKeyHelper` or a custom header does. A gateway that reads `x-api-key`
answers 401 (#1819). The headless docs
([headless](https://code.claude.com/docs/en/headless)) say a retryable API
error emits a `system/api_retry` event before each retry.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/api-retry-401.jsonl` | a stage on a gateway that answers 401 to every request: `system/init`, three `system/api_retry` events with `error_status: 401`, Claude Code's own `<synthetic>` error message, then an `is_error` result | **synthetic** — the `api_retry` fields follow the 2.1.314 `api-retry.jsonl` fixture and the headless docs; the error message and result follow the 2.1.340 `sign-in-expired.jsonl` fixture. **Assumed**: that a 401 is retried at all, its `error` value (`authentication_failed`), the `apiKeySource` a gateway token reports, and the gateway's reply text |
| `stream-json/background-subagent.jsonl` | a stage starts its tests in a background subagent (`Agent` with `run_in_background`), answers that they run (`result` 1), and the subagent's report starts a second turn with the real answer (`result` 2) (#1820) | **synthetic** — from the headless docs: the run stays open for background subagents and workflows until each finishes or a 10-minute cap ends the wait, and "a message such as a task notification can follow a result and start another turn". The other event shapes follow the 2.1.351 fixture; the rest is assumed, below |

The exit code isn't in the file; the tests pass it (1).

## How to record it

With Claude Code 2.1.353 or later installed, start a local server that answers
like the API but returns 401 unless the request carries `x-api-key`. Set
`ANTHROPIC_BASE_URL` to it and `ANTHROPIC_AUTH_TOKEN` to any value, unset
`ANTHROPIC_API_KEY`, and run
`claude -p --output-format stream-json --verbose "Say ok."` in a scratch
project. Keep stdout and scrub ids and paths as the 2.1.327 fixtures did.

## What `background-subagent.jsonl` assumes

To check against a recording, and to fix in `cli_runner::BackgroundWatch`:

- the `system/task_started` and `system/task_notification` events, their
  `task_id`, `tool_use_id`, `task_type` and `status` fields, the `local_agent`
  and `local_workflow` types, and `stopped` for work Claude Code stopped;
- that a background subagent's call comes back before the subagent streams
  anything, and a foreground one's after;
- that each `result`'s `usage` is its own turn's while `total_cost_usd` is the
  session's (`joined_result_line` also takes a running `usage`);
- when a task's notification comes, relative to the `result`.

The line Claude Code writes on stderr when its cap runs out isn't here: two
wordings of it are in `tests.rs` (`background_wait_tests`), from public reports.

To record it: in a scratch project whose tests take a minute, run
`claude -p --output-format stream-json --verbose --permission-mode bypassPermissions`
with a prompt that asks for the tests in a background subagent and then for
their result. Keep stdout and stderr, and scrub ids and paths.
