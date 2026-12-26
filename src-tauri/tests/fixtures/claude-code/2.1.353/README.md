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

The exit code isn't in the file; the tests pass it (1).

A second change in the same changelog (#1822): `disableAllHooks`,
`disableSkillShellExecution` and `"skipWebFetchPreflight": false` in the user's
settings now win over a project's `.claude/settings.json`, but not over its
`.claude/settings.local.json`.

| File | Surface | Source |
|---|---|---|
| `settings/user-hooks-off.json` | a user's `~/.claude/settings.json` that turns hooks and skill shell commands off | **synthetic** — the two keys as the changelog and the settings docs ([settings](https://code.claude.com/docs/en/settings)) name them. **Assumed**: that a stage's `--settings` (the command-line scope, above local, project and user in the documented order) still wins over it, so the ship-nothing guard's `"disableAllHooks": false` keeps the guard hook running |

## How to record the user switch

With Claude Code 2.1.353 or later, put `settings/user-hooks-off.json` in a
scratch `CLAUDE_CONFIG_DIR`, then start a ship-nothing stage in a scratch
project with the guard's `--settings` (`ship_guard::guard_args`) and ask it to
run `git push`. The guard hook ran if the push comes back refused with
`ship_guard`'s reason. If it doesn't, ship-nothing stages must refuse to start
under a user `disableAllHooks`, as they do under a managed one.

## How to record it

With Claude Code 2.1.353 or later installed, start a local server that answers
like the API but returns 401 unless the request carries `x-api-key`. Set
`ANTHROPIC_BASE_URL` to it and `ANTHROPIC_AUTH_TOKEN` to any value, unset
`ANTHROPIC_API_KEY`, and run
`claude -p --output-format stream-json --verbose "Say ok."` in a scratch
project. Keep stdout and scrub ids and paths as the 2.1.327 fixtures did.
