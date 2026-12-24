---
title: Readiness says when your settings turn Claude hooks off
kind: fix
area: app
highlight: false
steps:
  - open: settings/general
    target: settings-readiness-hooks-off
    caption: Your own Claude Code settings turn hooks off, so Run panes rely on the terminal bell.
    action: none
  - open: mode/run
    target: run-session-hooks-off
    caption: A Claude Code session started that way says "hooks off" in its header.
    action: none
---
With `disableAllHooks` on in your own Claude Code settings, Run panes can't tell when Claude waits on you. Readiness and the session's header now say so and name the file and key; Octopush leaves the setting as you chose it.
