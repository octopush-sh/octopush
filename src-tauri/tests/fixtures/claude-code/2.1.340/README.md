<<<<<<< HEAD
# Claude Code contract fixtures — v2.1.340 (synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of `VERSION`,
so `claude_code_contract.rs` doesn't run the full recording suite on it; only
the tests that name these files read them.

## Provenance

| File | Surface | Source |
|---|---|---|
| `managed-settings/locked-effort.json` | managed settings that lock Claude Code's effort level (`lockedEffortLevel: "medium"`) | **synthetic** — the 2.1.340 changelog says "Added `lockedEffortLevel` to managed settings, so admins can lock the effort level for their organization" (https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). That the value is one of the `--effort` level tokens is **assumed**. Replace with a real document when available |
| `managed-settings/max-effort.json` | managed settings that cap Claude Code's effort level (`maxEffortLevel: "high"`) | **synthetic** — the same changelog names `maxEffortLevel` among the managed settings keys ("Fixed a mistyped `maxEffortLevel` … in managed settings being ignored without a warning"). The value's shape is **assumed**, as above |
| `managed-settings/mistyped-effort.json` | managed settings whose effort keys don't read: `lockedEffortLevel` as a number, `maxEffortLevel` misspelt (`"hihg"`) | **synthetic** — the same changelog entry; Octopush reads such a value as unset |
||||||| a9862660
=======
# Claude Code contract fixtures — v2.1.340 (partial, not a full recording)

Not a full recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.340 (or later) is made, carry these files into it by hand.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/sign-in-expired.jsonl` | a `claude -p --output-format stream-json --verbose` crew stage on a claude.ai sign-in (`apiKeySource: "none"`) whose Team or Enterprise login expired mid-run: some work, then a synthetic assistant message (`model: "<synthetic>"`, `error: "authentication_failed"`) and an error `result` that carries the same words; exit 1 | **synthetic** — the behaviour is from the 2.1.340 changelog ("Changed Claude Code to usually stop when a Team or Enterprise login expires, instead of continuing on a saved Console sign-in"). The shape follows the 2.1.314 `subscriber-rate-limit-rejected.jsonl` recording (its CLI notice and `is_error` result), and `authentication_failed` is a documented `StopFailure` matcher value. The message's exact wording is **assumed**: `cli_runner::apply_sign_in_expired` keys on the `authentication_failed` notice, or on the phrases "OAuth token has expired", "Please run /login" and a login or sign-in that "expired" in the error. Replace with a scrubbed real capture when one is made |

The exit code isn't in the file; the tests pass it.

## How to record it

Sign Claude Code in with a Team or Enterprise account, start a long
`claude -p --output-format stream-json --verbose` run in a scratch project, and
end the org login while it runs (an admin can revoke the session, or let it
reach its end). Keep the run from `system/init` to the `result` line, and the
CLI's stderr beside it as `sign-in-expired.stderr.txt` if it wrote any. Scrub
ids, paths and the account as the 2.1.327 fixtures did.
>>>>>>> origin/main
