---
title: Routines skip repo hooks you haven't approved
kind: improvement
area: app
steps:
  - open: settings/routines
    target: routines-skip-hooks-changed
    caption: This Routine didn't start, because its repo's hooks aren't approved for this version.
    action: none
  - target: routines-repo-hooks
    caption: Run with these approves this version, and the next fire runs.
    action: none
---
A Routine on Claude Code no longer starts while its repo's Claude Code config runs something you
haven't approved, or can't be read in full. Once, right before its crew starts, it checks the
hooks, MCP servers, skill shell commands and command settings in the checkout the crew runs in.
Its row says why it skipped, with **Run with these** when there's a version to approve.
