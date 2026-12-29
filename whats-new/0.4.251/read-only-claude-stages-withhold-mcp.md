---
title: Read-only Claude stages no longer use MCP tools
kind: fix
area: app
highlight: true
scenario: default
steps:
  - open: mode/direct
    target: direct-launcher-stage-line
    caption: A review stage that runs on Claude Code gets no MCP tools, since Claude Code can't tell which ones only read.
  - target: direct-launcher-mcp-withheld
    caption: Hover this mark to see which of your MCP servers the stage goes without.
---
A read-only Claude Code stage, such as a reviewer, can no longer post to a tracker or open a PR through an MCP server. Every MCP tool is denied there, as read-only API stages already only get tools marked read-only. The launcher and the stage's journal name the servers withheld.
