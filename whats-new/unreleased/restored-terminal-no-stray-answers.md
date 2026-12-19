---
title: Restored terminals no longer type stray characters
kind: fix
area: app
---
After Octopush reopens, a terminal whose earlier output came from tmux or ssh no longer fills its prompt with characters such as `11;rgb:…` or `276;0c`. They were the terminal's answers to questions those programs asked long ago, and pressing Enter ran them as a command.
