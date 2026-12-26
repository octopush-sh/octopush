---
title: Claude Code in a ship-nothing terminal gets the guard
kind: improvement
area: app
steps:
  - target: context-ships-nothing
    caption: In a mission that ships nothing, claude typed in a terminal starts behind the same guard a crew stage gets.
---
In a mission that ships nothing, `claude` typed in a terminal starts behind the guard crew stages get, and says so, or doesn't start and says why. The guard is a hook, so there, and only there, it runs even if your settings turn hooks off (`disableAllHooks`). A full path, an alias or wrapper to one, `npx`, or a fish that puts the real folder first isn't covered.
