---
title: Run cost counts stopped and retried replies
kind: fix
area: app
steps:
  - open: settings/usage
    target: usage-source-estimated
    caption: "≈ means some replies ended early, so Claude Code may have estimated their output tokens. Hover to see how many."
---
With Run cost from Claude Code's telemetry on, every try of a retried request is booked, and so is a reply you stopped before it began, unless your gateway sends no request ids. A cost that includes a stopped or broken-off reply shows as ≈ in the Companion and in Usage, because Claude Code may have estimated its output tokens.
