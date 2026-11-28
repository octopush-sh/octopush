# Codex CLI contract fixtures — v0.172.0

Constructed from the public source at rust-v0.172.0, not recorded; replace with a real recording when one exists.

A real spend-limit event needs a signed-in CLI on an account that has hit its
limit, and the recorder must not use credentials. The tests in
`src-tauri/src/codex_contract.rs` (`a_spend_limit_*`) and `src-tauri/src/tests.rs`
(`a_codex_spend_limit_*`) feed this file to the production code
(`orchestrator::cli_runner::codex_fold_event`, `build_codex_outcome`,
`codex_resume_failure`) by its path.

There is no `VERSION` file: every test in `codex_contract.rs` runs over each
directory that has one, and those tests need the recorded `--version` and
`--help` output, which this directory doesn't have. A real recording adds
them and the `VERSION` file together.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/spend-limit.jsonl` | a `codex exec --json` turn stopped by the API key's spend limit: `thread.started`, `turn.started`, one `error`, then `turn.failed` with the same message, and no assistant message | **constructed**, not recorded. The event shapes and the message are from the source below; the `thread_id` is the one the `0.169.0` fixtures use |

## What the source says (openai/codex at tag `rust-v0.172.0`, 3d86e43b07)

- `codex-rs/codex-api/src/error.rs`: a provider error whose `code` is
  `api_key_spend_limit_exceeded`, `project_spend_limit_exceeded` or
  `organization_spend_limit_exceeded` (no status, or HTTP 429) becomes a
  spend-limit error for that scope.
- `codex-rs/protocol/src/error.rs`: its message is "Your API key has reached
  its spend limit." (`project` and `organization` for the other two scopes),
  and Codex never retries it. `to_error_event` sends that message as is.
- `codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs`: the turn error
  built from it has no additional details.
- `codex-rs/exec/src/exec_events.rs`: the `error` event and `turn.failed`'s
  `error` hold a `message` and nothing else. The code that names the limit
  does not reach `codex exec --json`, so the message is the one field to match.
- `codex-rs/exec/src/event_processor_with_jsonl_output.rs`: an `error`
  notification is written as `{"type":"error","message":…}` (with
  ` (<details>)` appended only when there are details), and the failed turn as
  `turn.failed` carrying the turn's error, the same message.
- `codex-rs/core/tests/suite/quota_exceeded.rs`: a spend-limit failure emits
  exactly one error event, with that message, after one request.
