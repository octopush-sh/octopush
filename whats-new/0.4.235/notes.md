## Octopush 0.4.235

### Improvements

- **Run cost prices gateway aliases as Claude Code names them** — With **Read Run cost from Claude Code's telemetry** on, a request on a gateway alias Octopush doesn't know is priced at the rates of the model Claude Code 2.1.345+ names for it. An alias you list without a price stays unpriced, and a price you set for it yourself replaces the other at the next launch or pricing refresh. When neither name has a price, the request stays unpriced.
- **Subagent worktrees start from the crew's last commit** — A subagent that a Claude Code stage puts in its own worktree now starts from the last commit on the crew's branch, not from your default branch. Changes the crew hasn't committed aren't in that checkout. Checkouts under `.claude/worktrees/` stay out of Review's untracked files and the collision radar.

### Fixes

- **A Claude Code stage hands on its whole answer** — Claude Code before 2.1.352 could return only the end of a stage's answer, or nothing when it ended in thinking. Octopush now keeps the whole answer from the stage's stream, so the next stage reads the full plan or review, and the journal says so. Readiness recommends Claude Code 2.1.352.
- **Run cost counts stopped and retried replies** — With Run cost from Claude Code's telemetry on, every try of a retried request is booked, and so is a reply you stopped before it began, unless your gateway sends no request ids. A cost that includes a stopped or broken-off reply shows as ≈ in the Companion and in Usage, because Claude Code may have estimated its output tokens.
- **The command check asks less and reads further** — In Talk, ordinary tests such as `if [ -r a.txt ]; then …` no longer raise an approval card, nor does a `cd` after a finished `if` or loop. The check also reads what a command runs inside it (`$(…)`, `eval`, an alias, a script it writes) from the folders the command may stand in, and its card leads with Deny when it stops short near credentials.
