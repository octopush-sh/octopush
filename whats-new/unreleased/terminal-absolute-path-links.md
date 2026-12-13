---
title: Paths an agent prints in the terminal open as printed
kind: fix
area: app
---
Clicking an absolute path in the terminal, such as one under `~/.octopush/projects/`, now opens that file instead of failing with a doubled path. `~/` paths, paths that wrap across rows and a `:line:col` suffix work too.
