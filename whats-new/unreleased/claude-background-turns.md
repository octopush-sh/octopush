---
title: Claude stages wait for their background subagents
kind: fix
area: app
---
A Claude Code stage that leaves a subagent or workflow running in the background now waits for its
results, up to 10.5 minutes after each answer, instead of stopping after 30 seconds. The hand-off keeps
every answer in order and says so when one came before the results. **Stop** during the wait keeps the
cost and the answer already reported.
