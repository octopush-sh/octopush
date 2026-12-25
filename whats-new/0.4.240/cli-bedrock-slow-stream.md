---
title: Bedrock crew stages wait as long as Claude Code does
kind: fix
area: app
highlight: false
steps:
  - open: mode/direct
    target: direct-halt-cause
    caption: If a Bedrock stream stays silent past Claude Code's wait, the halt names the window and the variable that shortens it.
    action: none
---
On Claude Code 2.1.354 or newer, a Claude Code stage routed to Amazon Bedrock now waits up to 15 minutes on a slow answer, as Claude Code does, instead of stopping after 5 minutes of silence. `CLAUDE_STREAM_IDLE_TIMEOUT_MS` changes the wait.
