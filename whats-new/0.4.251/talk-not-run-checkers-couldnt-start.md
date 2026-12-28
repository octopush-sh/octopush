---
title: Talk says when the Mac couldn't check a command
kind: fix
area: app
---
When a Mac can't start more programs, a Talk command that isn't run now says the Mac may have been unable to start the programs that check it, so the agent knows why. The stray bash line Talk leaves out of a command's output stays when a command prints it, unless the process it names started moments ago.
