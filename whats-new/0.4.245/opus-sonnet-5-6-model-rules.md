---
title: Stages refused by Opus 5.6 or Sonnet 5.6 name the fix
kind: fix
area: app
highlight: true
steps:
  - open: settings/general
    target: settings-readiness-sonnet-thinking
    caption: Sonnet 5.6 refuses thinking set to disabled or between_tools. Readiness warns while CLAUDE_CODE_EXTRA_BODY sets it.
    action: none
---
A crew stage the API refuses because Opus 5.6 requires 30-day data retention, or because Sonnet 5.6 refuses the thinking override in `CLAUDE_CODE_EXTRA_BODY`, now halts on that rule with its two fixes instead of escalating. Readiness warns while such an override is set.
