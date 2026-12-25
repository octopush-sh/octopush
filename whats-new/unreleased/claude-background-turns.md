---
title: Claude stages wait for their background subagents
kind: fix
area: app
---
A Claude Code stage that hands work to a background subagent, workflow or Monitor now waits for the turn that reads its results, instead of stopping 30 seconds after its first answer. Earlier answers stay in the journal, and a stage stopped while such work still ran says so.
