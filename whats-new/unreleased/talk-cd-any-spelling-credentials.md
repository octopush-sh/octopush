---
title: Talk follows a cd however a command writes it
kind: fix
area: app
---
Talk's command check now follows a `cd` written as `command cd`, `builtin cd`, `{ cd; }`, `if cd; then …` or `! cd`, so a relative read of `.ssh` or `.aws` after it asks first, with Deny leading. After `eval`, `source` or a function call, relative paths are still checked from the last folder Talk knows, and for the rest of the command any that names credentials asks too.
