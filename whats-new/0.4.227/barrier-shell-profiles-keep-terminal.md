---
title: bash, sh and dash terminals survive more profiles
kind: fix
area: app
---
In a mission that ships nothing, an sh or dash terminal whose profile marks `ENV` read-only no longer crashes or, on macOS, leaves the terminal outside the barrier, and a profile or `ENV` file under `set -e` that ends on a non-zero status no longer closes a bash, sh or dash terminal. A profile that defaults `ENV` keeps the barrier's file, so the file it names isn't read.
