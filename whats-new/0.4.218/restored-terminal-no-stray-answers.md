---
title: Restored terminals no longer type stray characters
kind: fix
area: app
---
After Octopush reopens, a terminal whose earlier output came from tmux or ssh no longer fills its prompt with characters such as `11;rgb:…` or `276;0c`: the terminal's answers to questions those programs asked long ago, which Enter ran as a command. Only a terminal service left running from before v0.4.88 can still show them, for a terminal with little output; restarting your Mac replaces it.
