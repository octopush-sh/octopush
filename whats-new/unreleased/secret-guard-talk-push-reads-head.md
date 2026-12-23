---
title: The secret guard reads a Talk push the way git sends it
kind: fix
area: app
---
A `git push origin main` typed in Talk now also checks the commits on your current branch, so `git merge feature && git push origin main` is caught. A remote named in the command wins over `--repo`, a URL or an unfetched remote counts as having nothing yet, and one damaged remote ref no longer skips the check.
