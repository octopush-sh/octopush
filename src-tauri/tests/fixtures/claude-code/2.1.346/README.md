# Claude Code contract fixtures — v2.1.346 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.346 (or later) is made, carry these files into it by hand.

The change, from Claude Code 2.1.346's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)):
`claude -p` with text or JSON output exits with status 1, not 0, when a skill or
custom command can't build its prompt, such as when its shell command fails.

## Provenance

| File | Surface | Source |
|---|---|---|
| `skills/release-notes/SKILL.md` | a project skill whose `!` shell command exits non-zero in a repo with no tags (`git describe` exits 128) | **synthetic** — written for this fixture, the `!` syntax as in the 2.1.332 `skills/deploy-check/SKILL.md` |
| `stream-json/skill-prompt-failed.jsonl` | the `result` of `claude -p --output-format stream-json --verbose "/release-notes"` in that repo: `subtype: error_during_execution`, `is_error: true`, `num_turns: 0`, no spend, the failure in `errors`, no `startup_failure_reason`; exit 1 | **synthetic** — the behaviour is from the 2.1.346 changelog quoted above. The shape follows the 2.1.326 `settings-refused.jsonl` recording, another stop before the first turn. The wording, whether it comes in `errors`, on stderr or both, and whether a `startup_failure_reason` comes with it are **assumed**: `cli_runner::skill_prompt_failure` keys on a line that says a prompt couldn't be built (or a shell command failed) and names a skill or command (`skill /name`, `command "name"`, a line that starts with `/name`, or the words "skill", "custom command", "slash command"), in `errors`, the `result` text or stderr. Replace with a scrubbed real capture when one is made |
| `stream-json/skill-prompt-failed.stderr.txt` | that run's stderr: the same failure, with the shell command's own error | **synthetic**, as above |

The exit code isn't in the files; the tests pass it.

## How to record it

In a scratch git repo with no tags, put `skills/release-notes/SKILL.md` at
`.claude/skills/release-notes/SKILL.md`, then run
`claude -p --output-format stream-json --verbose "/release-notes"`. Keep stdout
as `skill-prompt-failed.jsonl` and stderr as `skill-prompt-failed.stderr.txt`,
and note the exit code (1 on 2.1.346, 0 before). Scrub ids and paths as the
2.1.327 fixtures did. If the result carries a `startup_failure_reason`, note
its value here.
