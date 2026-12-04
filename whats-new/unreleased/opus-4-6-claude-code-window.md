---
title: Opus 4.6 stages read against Claude Code's 200K window
kind: fix
area: app
scenario: direct-running
steps:
  - open: mode/direct
    target: direct-focus-context
    caption: A Claude Code stage reads against the window Claude Code runs its model at, 200K here; plain Opus 4.6 now does too.
---
A Direct stage on plain `claude-opus-4-6` now measures its context against 200K, the window Claude Code runs it at
without `[1m]`, instead of 1M. Run's Context meter leaves the window out until the session shows which one it has.
