---
title: A resumed stage that compacts keeps its conversation
kind: fix
area: app
highlight: false
---
When Claude Code compacts a resumed stage's conversation before its first reply, Octopush no longer mistakes the smaller summary for an empty resume, so the stage continues instead of rerunning fresh.
