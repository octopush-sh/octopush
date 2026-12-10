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

## How to record them

In a scratch project with `StopFailure` and `Interrupt` command hooks in
`.claude/settings.local.json` that copy stdin to a file: press Esc in a running
turn for `Interrupt`; for `StopFailure`, a turn that hits an API error (an
exhausted plan gives `rate_limit`; a key with no credit gives `billing_error`;
a revoked key gives `authentication_failed`). Scrub ids and paths as the
2.1.327 fixtures did, and keep `error_details` / `last_assistant_message` as
recorded unless they hold account data.
