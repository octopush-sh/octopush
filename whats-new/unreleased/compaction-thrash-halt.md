---
title: A stage that keeps compacting says what fills the room
kind: improvement
area: app
steps:
  - open: mode/direct
    target: direct-halt-cause
    caption: Claude Code kept compacting. The halt names the files that leave too little room.
  - target: direct-halt-carry
    caption: What every request of this project carries, in tokens and dollars. Trim it, then resume.
---
When Claude Code gives up because it kept compacting, the stage now halts with that cause and the
instruction files Claude Code 2.1.335 names, beside what every request of the project carries.
It is never retried or escalated, since the same context would fill up again: trim, then resume.
