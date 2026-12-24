---
title: Readiness recommends Codex 0.179.0 for read-only stages
kind: improvement
area: app
highlight: false
steps:
  - open: settings/general
    target: settings-readiness-codex
    caption: Below 0.179.0, the Codex row turns amber and names the symlinked-folder fix.
    action: none
---
Readiness now recommends Codex 0.179.0. Before it, a read-only Codex stage, such as a review,
could write through a symlinked folder in its worktree, like a linked dependency folder. The row
shows only when a crew or Routine has a Codex stage.
