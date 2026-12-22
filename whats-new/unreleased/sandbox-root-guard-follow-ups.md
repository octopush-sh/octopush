---
title: Sandboxed stages keep a ~/.claude linked into ~/.config
kind: fix
area: app
---
A sandboxed stage now keeps its Claude Code state when `~/.claude` links to `~/.config/claude` or to dotfiles in iCloud Drive or Dropbox. It still refuses a link to `~/.ssh`, `~/.config` itself or `~/Library`, and now also one into another stage's cache or temp dir.
