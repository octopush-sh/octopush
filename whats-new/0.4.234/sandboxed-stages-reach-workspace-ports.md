---
title: Sandboxed stages can reach their workspace's ports
kind: improvement
area: app
highlight: true
scenario: direct-running
steps:
  - open: mode/direct
    target: direct-focus-pane
    caption: Under Claude Code's own sandbox, a stage's launch line names the ports it may reach, its workspace's and no other.
    action: none
---
With Claude Code's own Bash sandbox turned on, a crew stage can now connect to its workspace's ports, so its tests reach the dev server that workspace serves. It can't reach any other workspace's. This needs Claude Code 2.1.352 or newer; on an older one, the stage's journal says so.
