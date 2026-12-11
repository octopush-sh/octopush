---
title: A stage with an unsaved transcript restarts on loop-back
kind: fix
area: app
highlight: false
steps:
  - open: settings/general
    target: settings-readiness-claude-note
    caption: Below 2.1.340, Readiness recommends the fix for stopped and resumed crew stages.
    action: none
---
When Claude Code warns that it couldn't save a stage's transcript, the stage stays done and the
journal says why. A review loop-back then starts it fresh with a hand-off instead of a resume that
would fail. Readiness also recommends Claude Code 2.1.340 for crew stages that are stopped and resumed.
