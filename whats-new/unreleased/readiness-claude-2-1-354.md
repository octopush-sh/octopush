---
title: Readiness recommends Claude Code 2.1.354 for crews
kind: fix
area: app
highlight: false
steps:
  - open: settings/general
    target: settings-readiness-claude-note
    caption: Below 2.1.354, Readiness recommends the fixes for background subagents and resumed stages.
    action: none
---
On older Claude Code, a crew stage's background subagents could be stopped after 10 minutes or end
before they reported back, a stopped stage could return no reply, a resumed stage paid full price
for its prompt again, and a resumed subagent could edit outside its own worktree. The Readiness
card now recommends 2.1.354, which fixes all four, so crews that park at a plan limit and resume
finish.
