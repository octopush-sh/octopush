---
title: Sandboxed stages trust fewer folders in your home
kind: fix
area: app
---
A sandboxed stage now writes Claude Code's state only in `~/.claude`, a folder it links into under `~/dotfiles`, `~/.config/claude` or a cloud folder, another disk, or a `CLAUDE_CONFIG_DIR` in your home. Shell, editor and Git folders, `~/.cache` and whole cloud drives are refused, as is a `$TMPDIR` in `~/.claude`. The launch line names each one left out.
