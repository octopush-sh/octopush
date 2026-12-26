---
title: See every field of a repo's MCP servers
kind: improvement
area: app
steps:
  - open: mode/direct
    target: direct-launcher-repo-hooks
    caption: Each MCP server in .mcp.json lists its variables, headers and other fields under it.
    action: none
---
Before you approve what a repo runs, the row of each MCP server shows every field of its entry in `.mcp.json`, not just its command or URL. A value that may be a secret says so, and where to read it. An entry with neither a command nor a URL is listed too.
