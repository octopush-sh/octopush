---
title: Run cost can come from Claude Code's own telemetry
kind: feature
area: app
steps:
  - open: settings/usage
    target: settings-usage-telemetry
    caption: Off by default. When on, Claude Code in new Run terminals reports each request's model and tokens to Octopush on this Mac.
    action: none
---
Turn on **Read Run cost from Claude Code's telemetry** in Settings › Usage, and Claude Code in the Run terminals you open next sends its usage events to Octopush over 127.0.0.1. Each request is booked by model a few seconds after it is made; nothing leaves your Mac. If you already send Claude Code's telemetry somewhere, Octopush leaves it alone.
