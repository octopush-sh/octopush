---
title: Your Run grid stays the way you set it up
kind: improvement
area: app
scenario: run-grid-solo
steps:
  - open: mode/run
    target: run-session-slot
    caption: A tab in your grid shows which pane its session sits in.
    action: none
  - target: run-session-off-grid
    caption: Click a session outside the grid. It opens on its own.
    action: click
  - target: run-solo-strip
    caption: Your panes wait in the grid, unchanged.
    action: none
  - target: run-solo-back
    caption: Back to the grid, or ⌘[, brings every pane back where it was.
    action: click
---
With two to four panes, clicking a session that isn't in the grid now shows it on its own instead
of replacing the focused pane. **Back to the grid** (⌘[) brings your panes back as you left them.
Each tab shows which pane its session sits in, and with four panes full, ⌥-click asks which pane to use.
