---
title: A stage refused on a path like tests/eval names the fix
kind: fix
area: app
---
On Claude Code before 2.1.337, a crew stage could have a command refused because it named a path or
branch such as `tests/eval` or `feature/x`. The stage's verdict now says 2.1.337 fixes this, and
the Readiness card recommends it.
