## Octopush 0.4.240

### Improvements

- **Readiness recommends Claude Code 2.1.354 for crews** — On older Claude Code, a crew stage's background subagents could be stopped after 10 minutes, the stage could end before its background subagents reported back, a stopped stage could return no reply, a resumed stage paid full price for its prompt again, and a resumed subagent could edit outside its own worktree. The Readiness card now recommends 2.1.354, which fixes all of these.

### Fixes

- **Bedrock crew stages wait as long as Claude Code does** — On Claude Code 2.1.354 or newer, a Claude Code stage routed to Amazon Bedrock now waits up to 15 minutes on a slow answer, as Claude Code does, instead of stopping after 5 minutes of silence. `CLAUDE_STREAM_IDLE_TIMEOUT_MS` changes the wait.
- **Setup and tests refuse when the barrier can't hold** — In a mission that ships nothing, a setup script or a test drawer command under bash, sh or dash no longer runs when its shell can't put the process barrier in place: a profile that marks PATH or a token readonly now stops it with exit 126 and one line saying why. A function or alias named `.` can't skip the barrier any more.

### Maintenance

Record a stage's turns in run_stages.turns (evals slice 1) (#2035)
