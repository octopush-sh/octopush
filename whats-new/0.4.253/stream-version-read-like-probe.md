---
title: Crew stages read Claude Code's version more reliably
kind: fix
area: app
---
A Claude Code CLI stage now reads the version its stream reports the way Octopush reads `claude --version`, so `v2.1.352` or `2.1.352 (Claude Code)` count. When the stream names no version it can read, the version Octopush checked before the stage started is used instead.
