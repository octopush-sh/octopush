---
title: Open what a workspace builds
kind: feature
area: app
steps:
  - open: mode/run
    target: companion-run-open-it
    caption: Open it shows how Octopush would run or preview this workspace, and why.
    action: none
---
**Open it**, in Run's Companion or ⌘K, finds how to see what a workspace builds: a static page served read-only on
127.0.0.1, a dev server started in the background on the workspace's port, a CLI with `--help`, or the tests. It shows
the exact command and why, runs it only on your yes, and can keep the choice in `.octopush/run.json`. If the project
changed since you looked, it asks again. A command it can't follow end to end is shown in full and asks every time,
and one that starts a dev tool or a project file says it runs project code.
