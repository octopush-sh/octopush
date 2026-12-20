---
title: Ship-nothing terminals say when the barrier isn't held
kind: improvement
area: app
steps:
  - target: context-ships-nothing
    caption: In a mission that ships nothing, a zsh terminal now reports its barrier after its startup files, and the pane says when it isn't held.
---
In a mission that ships nothing, a zsh terminal now reports what its startup files left, and the
pane says when the barrier isn't held there, can't be proven (a bash terminal, for now), or its
shell was replaced. It only says so: the terminal is never restarted for it.
