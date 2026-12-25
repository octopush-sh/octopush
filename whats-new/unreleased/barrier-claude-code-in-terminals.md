---
title: Claude Code in a ship-nothing terminal gets the guard
kind: improvement
area: app
steps:
  - target: context-ships-nothing
    caption: In a mission that ships nothing, claude typed in a terminal starts behind the same guard a crew stage gets.
---
In a mission that ships nothing, `claude` typed in a terminal now starts behind the ship-nothing
guard a crew stage gets: Octopush's hook checks each tool call, and your own `--settings` is merged
in. Where the guard can't run (an older Claude Code, `--bare`, a cloud or background session), it
doesn't start and says why.
