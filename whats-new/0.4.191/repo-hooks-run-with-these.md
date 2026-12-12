---
title: Approve a repo's hooks once, and hear when they change
kind: feature
area: app
steps:
  - open: mode/direct
    target: direct-launcher-repo-hooks
    caption: What this repo's own Claude Code config runs in a crew.
  - target: direct-launcher-repo-hooks-ack
    caption: Run with these approves this version for the project. If the hooks change, Octopush asks again.
  - open: settings/general
    target: settings-readiness-repo-hooks
    caption: Readiness lists each open project whose hooks you haven't approved yet.
---
The note on a repo's committed hooks and MCP servers now has **Run with these**. Once approved, it shrinks to one quiet line. If the files change, it warns you and asks again. Routines and Readiness show the projects you haven't approved. Nothing waits on it: **Begin the run** always works.
