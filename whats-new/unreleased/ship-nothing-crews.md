---
title: Crews run in a workspace that ships nothing
kind: improvement
area: app
steps:
  - target: context-ships-nothing
    caption: Crews run here now, and their stages meet the same check as Talk's commands.
---
A Test a ticket workspace can now run a crew. Its API stages and Claude Code stages meet the same ship-nothing check
as Talk's commands. Codex stages and the pull request, merge and release roles don't run there. Terminals that were
already open restart behind the check, in the folder they were in, and package scripts under npm, pnpm and Yarn 1
are checked too.
