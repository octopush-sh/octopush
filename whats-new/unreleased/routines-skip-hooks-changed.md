---
title: Routines skip repo hooks you haven't approved
kind: improvement
area: app
steps:
  - open: settings/routines
    target: routines-skip-hooks-changed
    caption: This Routine didn't start, because its repo's hooks changed since you approved them.
    action: none
  - target: routines-repo-hooks
    caption: Run with these approves this version, and the next fire runs.
    action: none
---
A Routine on Claude Code no longer starts while its repo's hooks, MCP servers or skill shell
commands run something you haven't approved for this version. Its row says it skipped, with
**Run with these**, and Readiness lists the project.
