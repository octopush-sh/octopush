# Claude Code contract fixtures — v2.1.341 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.341 (or later) is made, carry these files into it by hand.

The change, from Claude Code 2.1.341's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/refs/heads/main/CHANGELOG.md)):
`claude -p` stops before continuing a session that began on another account or
API key (rolling out), and `--allow-account-switch` or
`CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` lets it continue.

## Provenance

| File | Surface | Source |
|---|---|---|
| `stream-json/resume-account-switch-refused.jsonl` | the `result` of a `claude -p --output-format stream-json --verbose --resume <id>` whose session began on another account or API key: `subtype: error_during_execution`, `is_error: true`, `num_turns: 0`, no spend, the refusal in `errors` (not in `result`); exit 1 | **synthetic** — the behaviour is from the 2.1.341 changelog quoted above. The shape follows the 2.1.326 `settings-refused.jsonl` recording, another stop before the first turn. The message's wording, and whether it comes in `errors`, on stderr or both, are **assumed**: `cli_runner::apply_account_switch_refused` keys on the two switches the changelog names (`--allow-account-switch`, `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`) and on a session that began on, or belongs to, another account or API key, anywhere in the result line or stderr. Replace with a scrubbed real capture when one is made |
| `stream-json/resume-account-switch-refused.stderr.txt` | that run's stderr: the same refusal | **synthetic**, as above |

The exit code isn't in the files; the tests pass it.

## How to record it

Sign Claude Code in to one account (or set `ANTHROPIC_API_KEY`), run a short
`claude -p --output-format stream-json --verbose` task in a scratch project and
note its `session_id`. Sign in to another account (or switch between the key
and a claude.ai sign-in), then run
`claude -p --output-format stream-json --verbose --resume <session_id>` with a
short prompt on stdin. Keep stdout as `resume-account-switch-refused.jsonl` and
stderr as `resume-account-switch-refused.stderr.txt`, and note the exit code.
Scrub ids, paths and the accounts as the 2.1.327 fixtures did. The rollout is
gradual, so the stop may not show on every account yet.
