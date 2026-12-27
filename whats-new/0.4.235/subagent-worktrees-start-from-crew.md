---
title: Subagent worktrees start from the crew's last commit
kind: improvement
area: app
highlight: false
---
A subagent that a Claude Code stage puts in its own worktree now starts from the last commit on the crew's branch, not from your default branch. Changes the crew hasn't committed aren't in that checkout. Checkouts under `.claude/worktrees/` stay out of Review's untracked files and the collision radar.
