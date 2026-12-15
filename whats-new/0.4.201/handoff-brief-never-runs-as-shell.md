---
title: A handed-over brief never runs as a shell command
kind: fix
area: app
steps:
  - target: talk-handoff-note
    caption: While the draft holds an agent's brief, a `$` command in it doesn't run. This line says why.
---
If you typed a `$` command and then opened an agent's brief, Send now runs nothing and says why, so the brief can't become part of a shell script. Take the brief out and your command runs, then the brief comes back to the draft. Hand-off notifications are capped at three a minute, and a `/run` brief reaches the agent without a stray backslash.
