---
title: The command check follows more of what a shell runs
kind: fix
area: app
---
In Talk, the check that asks before a command leaves the workspace now reads a long commit
message as one text and everything after it. When a `cd` may have failed or not run, it judges a
path from where the shell stood before it too. It also reads what a shell gets on its input when
another program starts that shell, and asks about a command that leaves a quote open.
