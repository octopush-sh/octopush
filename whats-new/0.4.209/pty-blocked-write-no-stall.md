---
title: A stuck terminal no longer freezes the others
kind: fix
area: app
---
When a program in one terminal stopped reading its input (suspended with Ctrl+Z, busy, or given a large paste), typing, resizing and opening every other terminal could hang. Each terminal now queues its own input, so only the stuck one waits.
