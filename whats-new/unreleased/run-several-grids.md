---
title: Keep several grids in one workspace
kind: feature
area: app
scenario: run-grid-solo
steps:
  - open: mode/run
    target: run-session-off-grid
    caption: Click a session outside your grid. It opens on its own.
    action: click
  - target: run-open-beside
    caption: Its menu holds what you can do with it.
    action: click
  - target: run-start-grid
    caption: Start a new grid with it. Your first grid stays as you composed it.
    action: click
  - target: run-session-slot
    caption: Each grid's tabs sit together. Click any of them to show that grid.
    action: none
---
Run now keeps several grids per workspace. **Start a new grid** from a session's menu or the
Show in pane picker, then fill it with ⌘D as usual. Clicking a tab shows its grid exactly as you
left it, and both grids come back after a relaunch.
