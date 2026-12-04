---
title: A stage card's context figure agrees with its colour
kind: fix
area: app
scenario: direct-running-1m
steps:
  - open: mode/direct
    target: direct-stage-context
    caption: Where Claude Code compacts short of the window, the card reads how close the stage is to that point.
  - target: direct-focus-compact
    caption: The focus pane still shows the whole window and names the point.
---
On a 1M model that Claude Code compacts near 400k, a running stage's card now reads the share of that point
(`ctx 82%` at 330k), not of the whole window, so an amber or rouge reading no longer shows a mere third. Its
tooltip names the point.
