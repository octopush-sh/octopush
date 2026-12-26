---
title: A command says when your linked Claude config stayed put
kind: fix
area: app
---
When a sandboxed command goes on without changing Claude Code config that `~/.claude` links to, its output now says so. It also says when Git shows that config as changed, as after moving to another branch of a dotfiles repo, since a commit of everything would include it as it is.
