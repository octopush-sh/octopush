---
title: Sandboxed stages trust fewer folders in your home
kind: fix
area: app
---
A sandboxed stage now skips these and says what to do: one folder of `~/.claude`'s state linked on its own to a plain home folder (a `dotfiles` folder works, at any depth); Claude Code's folder, its state or `$TMPDIR` in `~/.cache`, chezmoi's source, a Git folder, or a shell, editor or npm folder; a `CLAUDE_CONFIG_DIR` linked outside home; a `$TMPDIR` in `~/.claude` or directly in a cloud drive.
