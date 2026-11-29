---
title: A Codex stage stops once at an OpenAI spend limit
kind: fix
area: app
---
When Codex 0.172.0 or newer reports that an OpenAI spend limit is reached, the stage now stops once and names the
limit: the API key's, its project's or its organization's. It doesn't escalate or run again. Raise the limit, then
resume or re-run. Readiness now recommends Codex 0.172.0.
