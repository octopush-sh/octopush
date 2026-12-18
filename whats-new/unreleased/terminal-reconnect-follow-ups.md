---
title: Terminals recover more cleanly from a lost connection
kind: fix
area: app
---
After the connection to the terminal service comes back, a pane no longer gets stray characters at its prompt, and a pane whose shell exited meanwhile now shows that it ended. A terminal you open again no longer shows its newest output twice.
