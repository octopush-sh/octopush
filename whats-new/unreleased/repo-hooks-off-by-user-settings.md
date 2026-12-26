---
title: Hooks your Claude Code settings turn off aren't asked about
kind: fix
area: app
steps:
  - open: mode/direct
    target: direct-launcher-repo-hooks-off
    caption: Hooks your own Claude Code settings turn off are listed here, and need no approval.
---
On Claude Code 2.1.353 or newer, when your user settings set `disableAllHooks` or
`disableSkillShellExecution`, the crew launcher no longer asks you to approve a repo's hooks
or skill shell commands that won't run, and a Routine no longer skips on them.
