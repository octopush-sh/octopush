---
title: Gateway crews on Claude Code 2.1.353 name a missing key
kind: fix
area: app
highlight: true
steps:
  - open: settings/general
    target: settings-readiness-gateway-key
    caption: Claude Code 2.1.353 stopped sending your gateway token as x-api-key. Readiness says what to set.
    action: none
---
Claude Code 2.1.353 no longer sends `ANTHROPIC_AUTH_TOKEN` as `x-api-key`, so some gateways answer 401. Readiness warns when nothing else sets that header, and a crew stage refused that way now halts on the cause instead of escalating.
