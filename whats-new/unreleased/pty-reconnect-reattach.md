---
title: Terminals keep updating after a terminal service reconnect
kind: fix
area: app
---
If the app's connection to its terminal service dropped, open terminals stopped showing new output. Now they pick up again as soon as you use a terminal, with the newest output they missed, and without showing their history twice. Opening a terminal while it prints also shows its history before the new output, never after.
