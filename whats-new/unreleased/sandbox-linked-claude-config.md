---
title: Sandboxed stages leave your linked Claude config alone
kind: fix
area: app
---
When a sandboxed mission's folder holds Claude Code config that `~/.claude` links to, such as a dotfiles repo, a stage can no longer edit that config or move its folders. The launch line says so, and a mission that is all config doesn't start: use one without the sandbox. A state folder or `$TMPDIR` that leads where `~/.config` or another closed folder is linked is left out too.
