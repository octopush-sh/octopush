---
title: A finished stage whose output was lost says so
kind: fix
area: app
---
Before Claude Code 2.1.333, a stage could finish and lose its last output, and the run read it as a
crash. It now halts with "Claude Code finished, but its last output was lost": the changes are in
the workspace, so accept them or re-run. Readiness recommends the update.
