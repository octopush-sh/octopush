---
title: Sandboxed stages leave your linked Claude config alone
kind: fix
area: app
---
When a sandboxed mission's folder holds Claude Code config that `~/.claude` links to, such as a dotfiles repo, a stage can no longer edit that config or move the folders it sits in; the rest of the repo works as before. Use a mission without the sandbox to edit it. A state folder or `$TMPDIR` that leads where `~/.config` or another closed folder is linked is left out too.
