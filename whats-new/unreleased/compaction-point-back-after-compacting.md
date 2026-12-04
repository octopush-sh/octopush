---
title: A resumed stage's compaction point comes back
kind: fix
area: app
scenario: direct-running-1m
steps:
  - open: mode/direct
    target: direct-focus-compact
    caption: After Claude Code compacts a resumed stage near the window's end, this note comes back.
---
A stage that resumed a conversation already past 400k runs on the whole window until Claude Code compacts it,
then compacts near 400k again. Its context meter now shows "may compact near 400k" again after that compaction.
