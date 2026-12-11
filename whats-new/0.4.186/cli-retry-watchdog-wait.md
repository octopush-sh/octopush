---
title: Crews wait out an API outage when you set the watchdog
kind: fix
area: app
highlight: false
steps:
  - open: mode/direct
    target: direct-halt-cause
    caption: If the API is still down when a long wait the watchdog asked for runs out, the halt says so.
    action: none
---
With `CLAUDE_CODE_RETRY_WATCHDOG` on, in your environment or a Claude Code settings file, a Claude Code stage now waits out the retry delay Claude Code reports, up to the stage's 60-minute cap, instead of timing out after about 10 minutes. The journal notes each long wait as it starts.
