---
title: Terminals keep updating after a terminal service reconnect
kind: fix
area: app
---
If the app's connection to its terminal service dropped and came back, open terminals stopped showing new output. They now pick up where they left off. Opening a terminal while it prints also shows its history before the new output, never after.
