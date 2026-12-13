---
title: Run history sync re-sends only missing run details
kind: improvement
area: app
highlight: false
---
After each launch's sync, Octopush re-sends the journals, artifacts and diffs of this Mac's 10 newest runs only when your account is missing them, instead of re-sending all 10 every time. Settings › Sync says when a run's details are waiting for the run itself to arrive.
