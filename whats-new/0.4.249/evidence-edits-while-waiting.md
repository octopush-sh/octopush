---
title: The evidence line sees edits made while a stage waits
kind: fix
area: app
---
If you edit files while a stage waits at its gate or a question, the checks it ran before now read as run before the last edit, not as passing. Downloads and in-place edits count as edits too, and "`npm test` passes" and "41 passed" as claims. A pytest run that collects no test no longer reads as failed, and a run whose output can't show that a test ran reads as unknown.
