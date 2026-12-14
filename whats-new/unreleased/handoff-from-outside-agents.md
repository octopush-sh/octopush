---
title: Agents outside Octopush can hand work over to you
kind: feature
area: app
steps:
  - open: mission-control
    target: mission-control-waiting
    caption: What an agent handed over through Octopush's MCP server waits here until you begin it.
    action: none
  - target: mission-control-waiting-card
    caption: One click opens it. A brief lands in Talk; a staged run opens in Direct, ready to begin.
    action: none
  - open: mode/talk
    target: talk-handoff-note
    caption: The brief waits in the composer, unsent, until you send or dismiss it, with a line saying where it came from.
    action: none
---
An agent outside Octopush can pass a **brief** when it creates a workspace through Octopush's MCP server. You get a notification, Mission Control lists it under **Waiting to begin** with runs it staged, and opening it puts the brief in Talk, unsent, until you send or dismiss it. Nothing starts until you do.
