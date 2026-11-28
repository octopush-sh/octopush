---
title: Talk lists the skills your MCP servers serve
kind: feature
area: app
scenario: talk-mcp
steps:
  - open: mode/talk
    target: companion-can-use-skills
    caption: Skills an MCP server serves are listed here as server:skill, after this workspace's own.
    action: click
---
Skills that MCP servers serve over MCP's skills extension now show in the Companion's **skills** menu as
`server:skill`, read in the background so no server start or turn waits for them. For now they are listed only:
Talk doesn't load them yet, and no skill file is read.
