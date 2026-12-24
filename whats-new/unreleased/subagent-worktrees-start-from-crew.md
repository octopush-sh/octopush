---
title: Subagent worktrees start from the crew's work
kind: improvement
area: app
highlight: false
---
When a Claude Code stage hands work to a subagent in its own worktree, that worktree now starts
from the crew's current branch instead of your default branch. Those checkouts under
`.claude/worktrees/` stay out of Review's untracked files and the collision radar.
