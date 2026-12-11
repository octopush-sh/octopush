# Claude Code contract fixtures — v2.1.340 (partial, not a full recording)

Not a full recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.340 (or later) is made, carry these files into it by hand.

Claude Code 2.1.340's changelog: skills, commands and agents from a project or
plugin no longer load when the frontmatter at the top of their file is over
64 KB, and `/status` names the file
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)).

## Provenance

| File | Surface | Source |
|---|---|---|
| `skills/frontmatter-limit/SKILL.md` | a committed skill with a small frontmatter (`name`, `description`, `allowed-tools`) | **hand-written** for the test, in the documented syntax (code.claude.com/docs/en/skills). The test pads its `description` so the frontmatter is exactly 64 × 1024 bytes, then one byte more |
| `agents/frontmatter-limit.md` | a committed agent with a small frontmatter (`name`, `description`, `tools`, `model`) | **hand-written**, as above (code.claude.com/docs/en/sub-agents) |

Assumptions: "the frontmatter" is the bytes between the opening and closing
`---` lines, line breaks included and the fences left out, and "64 KB" is
65,536 bytes; a file of exactly that size still loads. Replace with a real
capture (a `/status` line naming the file) when one is made.
