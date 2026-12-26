---
title: Repo hooks your own settings turn off need no approval
kind: fix
area: app
steps:
  - target: direct-launcher-repo-hooks-off
    caption: Hooks your own Claude Code settings turn off are listed here, with nothing to approve.
---
With `disableAllHooks` or `disableSkillShellExecution` on in your Claude Code settings (2.1.353 or later), crews and Routines no longer ask you to approve the repo hooks or skill shell commands they turn off, and a run that starts that way keeps them off to its end. If they would run again, in a mission that ships nothing for example, Octopush asks first.
