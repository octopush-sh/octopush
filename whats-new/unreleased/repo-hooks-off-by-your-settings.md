---
title: Repo hooks your own settings turn off need no approval
kind: fix
area: app
steps:
  - target: direct-launcher-repo-hooks-off
    caption: Hooks your own Claude Code settings turn off are listed here, with nothing to approve.
---
With Claude Code 2.1.353 or later, when `disableAllHooks` or `disableSkillShellExecution` is on in your `~/.claude/settings.json`, the launcher lists the repo's hooks or skill shell commands as off and doesn't ask you to approve them. Routines no longer skip on them.
