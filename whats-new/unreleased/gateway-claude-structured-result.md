---
title: AI review works on Claude 5.5 models through a gateway
kind: fix
area: app
---
Reaching Opus 5.5, Sonnet 5.5, Fable 5.1/5.2 or Mythos 5.1/5.2 through an OpenAI-compatible gateway no longer fails the review pass and commit drafts with a 400. Those models get the result shape as a JSON schema instead of a forced tool call.
