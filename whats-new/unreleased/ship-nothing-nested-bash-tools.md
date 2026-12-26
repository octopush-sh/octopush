---
title: A nested bash meets the barrier's gh and npm
kind: fix
area: app
---
In a mission that ships nothing, a `bash -c` or `bash -l -c` started by a setup script, a test command or a terminal no longer lets a `gh` function or an `npm` alias from your profile or `BASH_ENV` file reach the real tool. A profile written to defeat the barrier can still get out; the docs list how.
