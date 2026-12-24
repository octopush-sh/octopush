# Claude Code contract fixtures — v2.1.358 (partial, not a full recording)

Not a full recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. The one file here is a
real capture, not hand-written. When a full recording of 2.1.358 (or later) is
made, carry it into that recording by hand.

The change, from Claude Code 2.1.345's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)):
"Added to OpenTelemetry: `canonical_model`, which names a model the same way on
every provider, each request's cost". The monitoring docs
(code.claude.com/docs/en/monitoring-usage) don't list it yet.

## Provenance

| File | Surface | Source |
|---|---|---|
| `otel/logs-api-request.json` | one OTLP/HTTP JSON logs export (`ExportLogsServiceRequest`) of one `api_request` event, from `claude -p --model gateway/claude-sonnet-5-5` with `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_LOGS_EXPORTER=otlp` and `http/json`: `model` is the id as given (`gateway/claude-sonnet-5-5`), `canonical_model` the provider-neutral name (`claude-sonnet-5-5`), token counts as `intValue` numbers | **recorded** by the PM on 2026-12-24 (#1567) with the real Claude Code 2.1.358, against a local server that answers like the API (no login, no network, a throwaway home). User, session, prompt and request ids and the host are scrubbed to `sample` values. In the same session `--model my-team-alias` came back with `canonical_model` unchanged (`my-team-alias`), and a Bedrock id (`us.anthropic.claude-opus-5-5-v1:0`) as `claude-opus-5-5` |
