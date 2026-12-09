## Octopush 0.4.182

### Features

- **Export a crew run's provenance as an in-toto statement** — When a settled crew run's stages made a commit, **Export provenance** in the Direct Companion saves an in-toto statement of it: the crew, each stage's model and cost (unpriced stays unpriced), your gate decisions and their times. No prompts or code; nothing is uploaded. A commit made in the same worktree during a stage, from a terminal or Talk, counts as the run's.
- **Run cost can come from Claude Code's own telemetry** — Turn on **Read Run cost from Claude Code's telemetry** in Settings › Usage, and Claude Code in the Run terminals you open next sends its telemetry to Octopush over 127.0.0.1. Octopush keeps each request's model, tokens and ids and books it within seconds; nothing leaves your Mac. If you have your own telemetry setup for Claude Code, Octopush leaves it alone.
