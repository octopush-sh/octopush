## Octopush 0.4.179

### Improvements

- **Run's context meter knows where Claude Code compacts** — On a current 1M model, the Run Companion's Context meter now warns as a Claude Code session nears where it may compact (near 400K on Claude Code 2.1.334 or newer), marks that point on the bar and says how sure it is. Once a session runs clearly past it, the meter goes back to the whole window.

### Fixes

- **A resumed stage's compaction point comes back** — A stage that resumed a conversation already past 400k runs on the whole window until Claude Code compacts it, then compacts near 400k again. Its context meter now shows "may compact near 400k" again after that compaction.
- **Context meters turn red before Claude Code compacts** — Claude Code compacts a little before its window or auto-compact point is full, about 33K tokens short. The stage context meter and Run's Context section now warn against that, so rouge shows before the compaction instead of after it. Talk's meter is unchanged: its conversations don't compact.
- **Context meters follow CLAUDE_CODE_DISABLE_1M_CONTEXT** — With `CLAUDE_CODE_DISABLE_1M_CONTEXT` on, a Direct stage's context meter and Run's Context section now read against 200K, the window Claude Code holds the model to, instead of 1M. `no` and `off` now count as off for Claude Code's on/off variables, as they do in Claude Code.
- **Opus 4.6 stages read against Claude Code's 200K window** — A Direct stage on plain `claude-opus-4-6` now measures its context against 200K, the window Claude Code runs it at without `[1m]`, instead of 1M. Run's Context meter leaves the window out until the session shows which one it has.
- **A stage card's context figure agrees with its colour** — On a 1M model that Claude Code compacts near 400k, a running stage's card now reads the share of that point (`ctx 82%` at 330k), not of the whole window, so an amber or rouge reading no longer shows a mere third. Its tooltip names the point.
