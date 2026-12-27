---
title: Readiness says when your Claude Code settings won't load
kind: improvement
area: app
steps:
  - open: settings/general
    target: settings-readiness-claude-settings
    caption: If your own Claude Code settings.json is broken, crew stages skip it. This row names the line to fix.
    action: none
  - open: mode/direct
    target: direct-launcher-user-settings
    caption: The launcher says it too, in amber, before a crew runs without your rules and hooks.
    action: none
---
Crew stages skip a `~/.claude/settings.json` that isn't valid JSON, and its permission rules,
hooks and sandbox settings with it. The Readiness card and the Direct launcher now say so, by line
number, before the run.
