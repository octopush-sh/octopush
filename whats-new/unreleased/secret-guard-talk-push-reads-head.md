---
title: The secret guard reads a Talk push the way git sends it
kind: fix
area: app
---
A `git push` typed in Talk is also checked for what the rest of its command adds, such as a merge or a checkout before it. A secret scan that can't finish, for a commit, a push or a pull request, now asks instead of passing, and files you resolved after a merge conflict are read. A push after rebasing on `main` no longer asks about a key that `main` already has on the remote.
