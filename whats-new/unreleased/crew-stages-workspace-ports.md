---
title: Crew stages run on their workspace's ports
kind: fix
area: app
steps:
  - target: header-ports
    caption: This workspace's ports. Its crew stages now read the first one from OCTOPUSH_PORT too.
---
Claude Code, Codex and API stages in a crew now get their workspace's `OCTOPUSH_PORT` and
`OCTOPUSH_PORT_COUNT`, and are told to start servers there, so two crews running at once no
longer fight over the same dev server port. On every kind of stage, a port your shell profile
already exports is kept.
