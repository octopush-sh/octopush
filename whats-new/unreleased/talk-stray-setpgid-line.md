---
title: No stray bash line at the top of a command's output
kind: fix
area: app
---
On macOS, a Talk command's output could now and then begin with "bash: child setpgid … Operation not permitted", a harmless line from bash itself that the agent read as the command's. It is left out now; a command that prints the same words keeps them.
