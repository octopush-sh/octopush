---
title: Claude stages wait for their background subagents
kind: fix
area: app
---
A Claude Code stage that leaves a subagent or workflow running in the background now waits for its
results, up to 10.5 minutes after each answer, instead of stopping after 30 seconds. The hand-off keeps
every answer in order, and a review's PASS from before those results doesn't count alone. **Stop** during
the wait keeps the answer and its cost.
