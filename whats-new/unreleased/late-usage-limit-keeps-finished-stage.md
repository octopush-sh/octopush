---
title: A stage that answered no longer halts on a late limit
kind: fix
area: app
highlight: false
---
When Claude Code before 2.1.354 reported a usage limit after a stage had answered, it exited 1 and
the stage halted, claiming its session couldn't be saved (disk full or quota?). The stage now
finishes with its work, and its journal says Claude Code exited after its answer. In rarer cases
such a late limit could also park the run until the plan window reset; it no longer does.
