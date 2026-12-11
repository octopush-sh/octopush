# Claude Code contract fixtures — v2.1.334 (synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of `VERSION`,
so `claude_code_contract.rs` doesn't run the full recording suite on it; only
the tests that name these files read them.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/autocompact-thrashing.jsonl` | the `result` of a `claude -p --output-format stream-json --verbose` run that gave up because auto-compaction kept thrashing, on a CLI before 2.1.335: the error names no instruction file; exit 1 | **synthetic** — the 2.1.335 changelog says that release started naming the files ("Improved the "Autocompact is thrashing" error to name instruction files such as CLAUDE.md"), so an older message names none. Its exact wording, field and subtype are **assumed**, as in the 2.1.335 file. Replace with a scrubbed real capture when one is made |
| `managed-settings/split-cache-writes.json` | a managed `modelPricing` table using the keys 2.1.334 added: split cache writes only (both, and `cacheWrite1h` alone), split plus the legacy `cacheWrite`, a `claude-haiku-5-5` row with a `longPrompt` block, a row whose `longPrompt` is malformed (a rate as a string), a split rate above 10000 and a row with no cache-write rate | **synthetic** — the 2.1.334 changelog says "Added `cacheWrite5m`, `cacheWrite1h` and, for Haiku 5.5, `longPrompt` to `modelPricing`" (https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). The shape of `longPrompt` (the row's rate keys, each optional) and the 0–10000 bound on the new keys are **assumed**. Not a document an organization wrote; replace with a real one when available |
