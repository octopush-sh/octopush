## Octopush 0.4.178

### Fixes

- **A resumed stage that compacts keeps its conversation** — When Claude Code compacts a resumed stage's conversation before its first reply, Octopush no longer mistakes the smaller summary for an empty resume, so the stage continues instead of rerunning fresh.
- **Popovers close when you start dragging the window** — Pressing the window bar to move the window now closes Talk's composer help, Review's More menu, its tests popover, the Commit menu and the navigator opened over the canvas, instead of leaving them open while the window moves.
- **Run's result card waits for the agent to leave** — In Run, the result card no longer appears each time an agent stops at its own prompt between turns. It shows once the agent has actually left the terminal, or its session exited.

### Maintenance

Correct design-system §5 intro to two sanctioned ⟶ sites (#1461)
