---
title: Context meters turn red before Claude Code compacts
kind: fix
area: app
scenario: direct-running-1m
steps:
  - open: mode/direct
    target: direct-focus-context
    caption: The reading turns amber, then rouge, before Claude Code compacts the stage, not after.
  - target: direct-focus-compact
    caption: The figures and the point stay as they were; only the warning comes earlier.
---
Claude Code compacts a little before its window or auto-compact point is full, about 33K tokens short. The stage
context meter and Run's Context section now warn against that, so rouge shows before the compaction instead of after
it. Talk's meter is unchanged: its conversations don't compact.
