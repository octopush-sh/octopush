---
title: A repo config Octopush can't read is no longer missed
kind: fix
area: app
steps:
  - open: mode/direct
    target: direct-launcher-repo-hooks
    caption: When Octopush can't read a repo's .mcp.json or settings file, this line says so, and why.
    action: none
---
The launcher and Readiness now list a `.mcp.json` or `.claude/settings.json` that Octopush can't read, with the reason a Routine would stop on it. Before, they showed what the other files run and said nothing about it.
