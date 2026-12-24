# Claude Code contract fixtures — v2.1.349 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.349 (or later) is made, carry these files into it by hand.

The change, from Claude Code 2.1.349's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/refs/heads/main/CHANGELOG.md)):
OpenTelemetry `api_request` events are now sent for stopped and retried
replies, billed auto mode checks, background requests and startup checks;
each try of a request has its own event; and `request_status` marks a reply
that ended early. The attributes are the ones the monitoring docs
([monitoring-usage](https://code.claude.com/docs/en/monitoring-usage)) list:
`request_id` only when the response carried a request id header,
`client_request_id` (the id Claude Code sends as `x-client-request-id`), and
`request_status` `cancelled` (Claude Code stopped reading the response) or
`failed` (the response stream broke), with which `output_tokens` may be an
estimate.

## Provenance

| File | Surface | Source |
|---|---|---|
| `otel/logs-api-request-tries.json` | one OTLP/HTTP JSON logs export (`OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`) from a Run terminal: three tries of one request (two `failed`, one that answered), each with its own `request_id` and `client_request_id`; a `cancelled` reply with a `client_request_id` and no `request_id` (stopped before its headers); a `failed` reply with neither id; and a `user_prompt` event between them | **synthetic** — the record shape follows the 2.1.332 `logs-api-request.json`; the new attributes and their meaning are from the changelog and docs quoted above. The value of `request_status` on a reply that ended normally, and whether a try that never reached the API carries tokens, are **assumed** (`otel_receiver::parse_logs` treats only `cancelled` and `failed` as ended early). Ids, the e-mail and the organisation are placeholders. Replace with a scrubbed real capture when one is made |

## How to record it

Point a Run terminal's Claude Code at a local OTLP/HTTP JSON logs collector
(the variables in `otel_run_cost::telemetry_env`), ask for a long answer and
press Esc before the first words arrive, then again mid-answer. For a retried
request, run behind a proxy that drops the first two connections mid-stream.
Keep the collector's request bodies, and scrub ids, the e-mail and the
organisation as the 2.1.332 fixture did.
