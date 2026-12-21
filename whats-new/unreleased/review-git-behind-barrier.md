---
title: Review's git holds the barrier in ship-nothing missions
kind: fix
area: app
---
In a mission that ships nothing, Review's Commit, Amend, Continue, Abort, Fetch, Pull, branch switch and cherry-pick now run behind the process barrier, so no git hook runs and nothing is pushed. Agents there can't set `core.hooksPath` or `core.fsmonitor` either.
