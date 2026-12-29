---
title: Crews start with a linked Claude folder full of files
kind: fix
area: app
---
A sandboxed mission in a dotfiles repo that holds your `~/.claude` could fail to start when that folder had hundreds of files of your own. It now takes many more, and when there are still too many it says so and what to do.
