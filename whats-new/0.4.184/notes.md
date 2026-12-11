## Octopush 0.4.184

### Improvements

- **A stage that keeps compacting says what fills the room** — When Claude Code gives up because it kept compacting, the stage now halts with that cause and the instruction files Claude Code 2.1.335 names, beside what every request of the project carries. It is never retried or escalated, since the same context would fill up again: trim, then resume.

### Fixes

- **Readiness recommends Claude Code 2.1.335 for crews** — On older Claude Code, a crew stage that is stopped and later resumed can lose what its running command printed, so it resumes without that result. The Readiness card now recommends 2.1.335, which keeps it.
- **A stage refused on a path like tests/eval names the fix** — On Claude Code before 2.1.337, a crew stage could have a command refused because it named a path or branch such as `tests/eval` or `feature/x`. The stage's verdict now says 2.1.337 fixes this, and the Readiness card recommends it.
- **Codex reviews can run tests again on Codex 0.174.0** — On Codex 0.174.0 or newer, read-only Codex stages (reviews and verify) followed the approval policy in your `~/.codex/config.toml`, so commands such as tests could be declined. They now always run without approval prompts, still inside Codex's read-only sandbox.
- **Review says when a file's changes are still being read** — In Review, a changed file whose lines haven't reached the diff yet now shows a reading state instead of a bare sentence, and says plainly if it still has no lines a few seconds later. The Companion's "files to review" leaves such a file out and names it apart.
