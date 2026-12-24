---
title: Know when crews skip your ~/.claude instructions
kind: fix
area: app
highlight: true
steps:
  - open: settings/general
    target: settings-readiness-home-instructions
    caption: With CLAUDE_CONFIG_DIR set, Claude Code 2.1.347+ skips ~/.claude/CLAUDE.md. Readiness says so.
    action: none
  - open: mode/direct
    target: direct-launcher-home-instructions
    caption: The launcher notes it too, for a crew with a Claude Code stage.
    action: none
---
Claude Code 2.1.347 stopped loading `~/.claude/CLAUDE.md` and `~/.claude/rules/` when `CLAUDE_CONFIG_DIR` is set. Readiness, the Direct launcher and each Claude Code stage's journal now say when your crews skip them, and how to bring them back.
