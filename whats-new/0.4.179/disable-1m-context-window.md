---
title: Context meters follow CLAUDE_CODE_DISABLE_1M_CONTEXT
kind: fix
area: app
scenario: direct-running
steps:
  - open: mode/direct
    target: direct-focus-context
    caption: With 1M context turned off, a stage reads against the 200K window Claude Code holds it to.
---
With `CLAUDE_CODE_DISABLE_1M_CONTEXT` on, a Direct stage's context meter and Run's Context section now read against
200K, the window Claude Code holds the model to, instead of 1M. `no` and `off` now count as off for Claude Code's
on/off variables, as they do in Claude Code.
