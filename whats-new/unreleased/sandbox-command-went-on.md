---
title: A command says when your linked Claude config stayed put
kind: fix
area: app
---
When a sandboxed command ends well but couldn't change Claude Code config that `~/.claude` links to, its output now says so. After changing branch in a dotfiles repo, it also says when Git shows that config as changed, so a commit of everything doesn't put the old version on the new branch.
