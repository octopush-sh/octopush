---
title: Sandboxed stages trust fewer folders in your home
kind: fix
area: app
---
A sandboxed stage now skips these and says what to do: `~/.claude` or its state linked to a plain home folder, or directly in a cloud drive (a `dotfiles` folder works, at any depth); a `CLAUDE_CONFIG_DIR` outside home on this disk, or linked to a plain folder; state or a home `$TMPDIR` holding a Git repo; any of them in `~/.cache` or a shell, editor or npm folder; a `$TMPDIR` in `~/.claude`.
