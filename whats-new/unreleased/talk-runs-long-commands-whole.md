---
title: Files the agent writes in Talk arrive intact
kind: fix
area: app
---
On macOS, a long file the agent wrote from Talk's shell could come out with its text shuffled. Commands now reach the shell byte for byte, or don't run and say why. A command of several lines gives one result, for all of it, and `set -e` no longer ends the shell.
