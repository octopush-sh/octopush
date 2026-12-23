---
title: Ship nothing says what holds in each terminal
kind: improvement
area: app
steps:
  - target: context-ships-nothing
    caption: In Talk, crews and zsh terminals the tools on PATH are checked; in bash, sh or fish only git push is.
    action: hover
---
A mission that ships nothing now says exactly what its barrier holds. A Run terminal whose shell
isn't zsh gets one line naming its shell and what its startup files can undo, and the mission's
help and the header's tooltip say the same.
