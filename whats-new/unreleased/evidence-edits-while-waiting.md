---
title: The evidence line sees edits made while a stage waits
kind: fix
area: app
---
If you edit files while a stage waits at its gate or a question and then let it go on, the checks it ran before now read as run before the last edit, not as passing. Downloads and in-place edits now count as edits, "`npm test` passes" and "41 passed" count as claims, and runs whose output can't show that a test ran read as unknown.
