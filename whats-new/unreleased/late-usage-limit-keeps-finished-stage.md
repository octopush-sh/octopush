---
title: A limit reported after a stage's answer no longer parks it
kind: fix
area: app
highlight: false
---
When Claude Code reports a usage limit after a stage has already answered, the stage now finishes
with its work instead of waiting for the plan window to reset. Claude Code before 2.1.354 exits 1
in that case; the stage's journal says so.
