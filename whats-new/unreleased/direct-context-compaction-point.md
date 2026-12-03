---
title: The stage context meter knows where Claude Code compacts
kind: fix
area: app
highlight: true
scenario: direct-running-1m
steps:
  - open: mode/direct
    target: direct-focus-context
    caption: On a 1M model, the reading turns amber and rouge as it nears where Claude Code compacts, not the window's end.
  - target: direct-focus-compact
    caption: Here it says where that is, "compacts near 400k", or "may compact near 400k" while that setting rolls out.
---
Claude Code 2.1.334 is rolling out compaction near 400K on most current 1M models, so a Direct stage's context meter
now warns against that point instead of the whole window, and says where it is; your own
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` sets that point too. When Claude Code compacts a stage, its journal says so and the
meter starts over.
