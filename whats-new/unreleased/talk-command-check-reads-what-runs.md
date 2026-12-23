---
title: The command check follows more of what a shell runs
kind: fix
area: app
---
In Talk, the check that asks before a command leaves the workspace now reads a long commit
message as one text and everything after it. It judges a path from every folder a `cd` may have
left the shell in, and reads what a shell gets on its input whatever starts it. Where it can't
tell what a command runs, it asks.
