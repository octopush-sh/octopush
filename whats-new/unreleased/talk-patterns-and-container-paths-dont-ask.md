---
title: Fewer cards for patterns, scripts and containers
kind: fix
area: app
---
In Talk, a pattern or a script that starts with a `/` (`grep "/api" src`, `sed '/x/d' a.txt`) no longer
raises an approval card, nor does a path inside a container (`docker run -w /app …`). The files beside
them still count, and so do those a `sed` or `awk` script opens itself.
