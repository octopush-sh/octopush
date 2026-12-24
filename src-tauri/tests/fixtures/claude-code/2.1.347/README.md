# Claude Code contract fixtures — v2.1.347 (partial, synthetic only)

Not a recording. This directory holds a `SYNTHETIC` file instead of
`VERSION`, so `claude_code_contract.rs` doesn't run the full recording suite on
it; only the tests that name these files read them. When a full recording of
2.1.347 (or later) is made, carry these files into it by hand.

The change, from Claude Code 2.1.347's changelog
([CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md)),
listed as breaking: when `CLAUDE_CONFIG_DIR` is set, the instructions in
`~/.claude` stop loading.

## Provenance

| File | Surface | Source |
|---|---|---|
| `config-dir/home-instructions.txt` | the `~/.claude` instruction files a `claude -p` run no longer loads when `CLAUDE_CONFIG_DIR` points at another absolute dir, one per line (a trailing `/` marks a folder) | **synthetic** — the behaviour is from the 2.1.347 changelog quoted above. Which files "instructions" covers is **assumed**: `CLAUDE.md` and the `rules/` folder, the two `~/.claude` instruction sources Octopush already treats as instructions (`orchestrator/sandbox.rs`). `agent_adapter::home_instructions_skipped` checks exactly the files listed here (`home_instructions_fixture_names_what_the_check_reads`). Replace with the files a real run shows it skipped |

## How to record it

On a Mac with Claude Code 2.1.347 or later, put a line in `~/.claude/CLAUDE.md`
and a file in `~/.claude/rules/` that each ask the model to say a distinct
code word. Make an empty dir, then run
`CLAUDE_CONFIG_DIR=<that dir> claude -p "List every instruction file you loaded, then say any code words they ask for."`
in a scratch project (signed in through `ANTHROPIC_API_KEY`, since the new
config dir has no login). Run it again without `CLAUDE_CONFIG_DIR`. List each
`~/.claude` file the first run skipped and the second loaded in
`home-instructions.txt`, and keep both outputs, scrubbed, beside it.
