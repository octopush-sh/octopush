# Claude Code contract fixtures — v2.1.351 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.351 (the last release before the fix) is made, carry these files into it by
hand.

The change, from Claude Code 2.1.352's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/refs/heads/main/CHANGELOG.md)):
older releases could leave only the last part of Claude's answer in a
`claude -p` result, or nothing when the reply ended in thinking (#1766).

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/result-suffix.jsonl` | a plan stage that reads a file, then answers in two text blocks with a thinking block between them; its `result` holds only the second | **synthetic** — the behaviour is from the changelog quoted above. Event shapes follow the 2.1.335 `worktree-path-refused.jsonl` fixture and the recordings' empty `thinking` blocks. Which part `result` kept (the text after the last thinking block) is **assumed** |
| `stream-json/result-empty-after-thinking.jsonl` | the same stage whose reply ends in a thinking block: `result` is `""` | **synthetic**, as above |
| `stream-json/result-whole.jsonl` | the same stage answering in one text block, `result` equal to it: nothing to rebuild | **synthetic**, as above |

The exit code isn't in the files; the tests pass it (0).

## How to record it

With Claude Code 2.1.351 installed, run
`claude -p --output-format stream-json --verbose --permission-mode plan` in a
scratch project with a prompt that asks for a short plan after reading one
file, on a model with thinking on, until a run's `result` is shorter than the
text its last assistant messages streamed. Keep stdout and scrub ids and paths
as the 2.1.327 fixtures did. A run that ends in thinking gives the empty case.
