---
title: The stage context meter knows where Claude Code compacts
kind: fix
area: app
highlight: true
scenario: direct-running-1m
steps:
  - open: mode/direct
    target: direct-focus-context
    caption: On a current 1M model, the reading turns amber and rouge as it nears where Claude Code compacts, not the window's end.
  - target: direct-focus-compact
    caption: Here it says where that is. It reads "may compact near 400k" on Claude Code's own setting, "compacts near" on a window you set.
---
Claude Code 2.1.334 is rolling out compaction near 400K on current 1M models, so a Direct stage's context meter now
warns against that point instead of the whole window and says it "may compact near 400k"; your own
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` sets a point it is sure of. When Claude Code compacts a stage, its journal says so
and the meter starts over.
