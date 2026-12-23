---
title: The secret guard reads a Talk push the way git sends it
kind: fix
area: app
---
A `git push` typed in Talk is now checked for all the command can send: the branch it names, your current one and, after a merge, a checkout or a change of folder, every local branch. A secret scan that can't finish, for a commit, a push or a pull request, now asks instead of passing. A URL or an unfetched remote counts as having nothing yet.
