---
title: Routines read skills linked inside the repo
kind: fix
area: app
---
A Routine no longer stops on a repo whose `.claude/skills` are relative links to `.agents/skills`, as skill installers lay them out. Links that stay inside the repo are read and their commands listed with where they came from; a link that leaves the repo still stops the Routine, and says why.
