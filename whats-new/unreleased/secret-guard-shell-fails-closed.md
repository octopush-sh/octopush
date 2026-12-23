---
title: The secret guard asks when it can't read a Talk push
kind: fix
area: app
---
A Talk command whose scan fails, or that pushes commits Octopush can't read here (a partial clone's missing files, a pull from another remote), now asks before it runs instead of going through unchecked. Commits an earlier step brings in, as in `git merge feature && git push origin main`, and every branch for `git push --all`, are checked too.
