---
title: bash, sh and dash terminals hold the ship-nothing barrier
kind: improvement
area: app
steps:
  - target: context-ships-nothing
    caption: In a mission that ships nothing, bash, sh and dash terminals now put the barrier back after your startup files, as zsh does, and prove it.
---
In a mission that ships nothing, a bash, sh or dash terminal now starts through the barrier's own
wrapper: your startup files run as they are, then the shims go back first and the tokens are
cleared, as in zsh. The setup script reads the barrier's finish step after your profile, then
hands over to the wrapper. bash isn't a login shell there, so `logout`, `~/.bash_logout` and
`huponexit` differ.
