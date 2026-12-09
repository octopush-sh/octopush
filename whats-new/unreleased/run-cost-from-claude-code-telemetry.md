---
title: Run cost can come from Claude Code's own telemetry
kind: feature
area: app
steps:
  - open: settings/usage
    target: settings-usage-telemetry
    caption: Off by default. When on, Claude Code in new Run terminals sends its telemetry to Octopush on this Mac, which books each request.
    action: none
---
Turn on **Read Run cost from Claude Code's telemetry** in Settings › Usage, and Claude Code in the Run terminals you open next sends its telemetry to Octopush over 127.0.0.1. Octopush keeps each request's model, tokens and ids and books it within seconds; nothing leaves your Mac. If you have your own telemetry setup for Claude Code, Octopush leaves it alone.
