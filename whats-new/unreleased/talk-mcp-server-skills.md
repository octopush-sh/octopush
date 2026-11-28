---
title: Talk lists the skills your MCP servers serve
kind: feature
area: app
scenario: talk-mcp
steps:
  - open: mode/talk
    target: companion-can-use-skills
    caption: Skills an MCP server serves are listed here as server:skill, after this workspace's own.
---
Talk now speaks MCP's newer protocol revision with servers that support it, and lists the skills they serve in the
Companion's **skills** list as `server:skill`. For now they are listed only: Talk doesn't load them yet, and no skill
file is read.
