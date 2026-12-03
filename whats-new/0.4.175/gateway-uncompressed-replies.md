---
title: Uncompressed replies for proxies that cut them
kind: improvement
area: app
steps:
  - open: settings/models
    target: settings-models-uncompressed
    caption: On a gateway behind a proxy that cuts compressed replies, ask Claude Code for uncompressed ones, then save.
---
An Anthropic gateway in Settings › Models, or Anthropic with its own base URL, can now ask Claude Code for
uncompressed replies, so crew stages and Run sessions behind such a proxy stop failing mid-reply. It needs
Claude Code 2.1.331 or newer, and the run journal says when a stage asked.
