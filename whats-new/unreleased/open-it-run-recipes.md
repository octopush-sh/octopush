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
**Open it**, in Run's Companion or ⌘K, finds how to see what a workspace builds: a static page, a dev server on the
workspace's port, a CLI with `--help`, or the tests. It shows the exact command and why, runs it only on your yes, and
can keep the choice in `.octopush/run.json`. A command it can't follow end to end asks every time, and it asks again
if the project changed since you looked.
