---
title: An old workspace's disk no longer holds up the others
kind: fix
area: app
---
When a network drive or disk that has one of your workspaces stops answering, pushes, Review's git
actions and the test drawer in your other workspaces go on after a few seconds at most. In a folder
whose only workspace is archived, a refused push now says so, and to restore it or open a new one.
