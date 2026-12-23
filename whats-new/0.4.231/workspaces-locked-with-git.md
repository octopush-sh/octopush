---
title: Workspaces are locked with git
kind: improvement
area: app
highlight: false
---
The worktrees Octopush makes for its workspaces are now locked with git, so `git worktree remove` (even with one `--force`) and `git worktree prune` from a terminal or another tool leave them alone. Archive or delete a workspace in Octopush to release its lock.
