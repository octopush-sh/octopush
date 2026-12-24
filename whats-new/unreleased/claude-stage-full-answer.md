---
title: A Claude Code stage hands on its whole answer
kind: fix
area: app
highlight: false
steps:
  - open: settings/general
    target: settings-readiness-claude-note
    caption: Below 2.1.352, Readiness recommends the fix for a stage's answer and for resumed stages.
    action: none
---
Claude Code before 2.1.352 could return only the end of a stage's answer, or nothing when it ended in thinking. Octopush now keeps the whole answer from the stage's stream, so the next stage reads the full plan or review, and the journal says so. Readiness recommends Claude Code 2.1.352.
