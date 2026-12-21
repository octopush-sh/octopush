---
title: Talk reads $PWD and pwd before judging a command's paths
kind: fix
area: app
---
Talk's command check now reads `$PWD`, `$(pwd)`, `` `pwd` `` and `~+` as the folder the command runs in, so a path built from them that reaches your credentials asks first. It also checks `..` paths in a here-string and in `python3 -c`, `node -e`, `ruby -e` or `perl -e` code.
