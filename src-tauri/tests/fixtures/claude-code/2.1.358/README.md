<<<<<<< HEAD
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
||||||| 5cfa6e8b
=======
# Claude Code contract fixtures — v2.1.358 (partial, observed by hand)

Not a recording of this suite's surfaces. This directory holds a `SYNTHETIC`
file instead of `VERSION`, so `claude_code_contract.rs` doesn't run the full
recording suite on it; only the tests that name these files read them. When a
full recording of 2.1.358 (or later) is made, carry these files into it by hand.

The change, from Claude Code 2.1.352's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)):
it added `sandbox.network.allowLocalPorts` "to let sandboxed commands on macOS
connect to specific localhost ports". The settings reference doesn't list the
key yet, so its value shape comes from the observation below (#1768).

## What Claude Code 2.1.358 did with each value

Observed by the PM on 2026-12-23 with the real `claude -p --settings <file>`
against a local server that answers like the API, with no login. Each row is
one `--settings` file whose `sandbox.network.allowLocalPorts` held the value:

| `sandbox.network.allowLocalPorts` | Answer |
|---|---|
| `[40030,40031]` | loads |
| `["40030-40039"]`, `["40030"]` | "Expected number, but received string" |
| `40030`, `{"from":40030}` | "Expected array" |
| `[70000]` | "Too big: expected number to be <=65535" |
| `[0]` | "Number must be greater than or equal to 1" |

So the key takes an **array of whole numbers from 1 to 65535**, with no
ranges. A wrong value is not ignored: none of that settings file loads
(nothing in it is in effect, hooks, permission rules and sandbox settings
included), and with the sandbox configured Claude Code refuses to start.
What a managed `allowLocalPorts` list does to one passed in `--settings` was
not checked.

## Provenance

| File | Surface | Source |
|---|---|---|
| `settings/allow-local-ports.txt` | one value per line: `loads` or `refused`, a space, then the value as JSON | **observed** — the table above, by hand on 2.1.358. `cli_runner::allow_local_ports_value` writes only values of the shape that loads (`allow_local_ports_fixture_pins_the_shape_we_write`) |

## How to record it

On a Mac with Claude Code 2.1.352 or later, write a settings file per row
above, `{"sandbox":{"enabled":true,"network":{"allowLocalPorts":<value>}}}`,
and run `claude -p --settings <file> "Say ok."` in a scratch project. Note
whether it answers or refuses, and with what message; keep each output,
scrubbed, beside `allow-local-ports.txt`. Then check that a sandboxed Bash
command can reach a server on a listed port and not on one left out.
>>>>>>> origin/main
