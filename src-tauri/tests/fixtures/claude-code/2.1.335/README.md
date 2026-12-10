# Claude Code contract fixtures — v2.1.335 (synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of `VERSION`,
so `claude_code_contract.rs` doesn't run the full recording suite on it; only
the tests that name these files read them. When a real 2.1.335 (or later)
recording is made, replace these files with a scrubbed capture.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/autocompact-thrashing.jsonl` | the `result` of a `claude -p --output-format stream-json --verbose` run that gave up because auto-compaction kept thrashing: `subtype: error_during_execution`, `is_error: true`, the error in `result`, naming the instruction files the context loads on every turn; exit 1 | **synthetic** — the behaviour is from the 2.1.335 changelog ("Improved the "Autocompact is thrashing" error to name instruction files such as CLAUDE.md"). The message's exact wording, the field it arrives in and the subtype are **assumed**: the parser keys only on the phrase "Autocompact is thrashing" (in `result`, an `errors` entry or stderr) and keeps only the `.md` paths after it. Replace with a scrubbed real capture when one is made |

The 2.1.334 directory holds the same failure on an older CLI, whose message
names no files. The exit code isn't in the files; the tests pass it.
