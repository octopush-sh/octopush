---
title: Run sessions say when a turn stopped or failed
kind: fix
area: app
highlight: true
steps:
  - open: mode/run
    target: run-session-line
    caption: 'A session whose turn hit an API error reads "stopped: rate limit" and needs you; one you stopped reads "stopped by you".'
---
A Claude Code session in Run no longer reads as working after its turn ends on an API error or
you stop it with Esc. It reads **stopped: rate limit** (or billing error, sign-in failed, server
error) and counts as needing you, or **stopped by you**, which doesn't.
