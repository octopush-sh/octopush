---
title: A Run terminal no longer freezes after a burst of output
kind: fix
area: app
---
A terminal that printed a lot at once (a `git pull`'s progress, say) while you were in another tab could stop showing anything, with no prompt, while its shell ran on. Its output now always reaches the pane. After Octopush reopens a terminal, its old output no longer types stray characters at the prompt.
