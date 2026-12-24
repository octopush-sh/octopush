---
title: The command check asks less and reads further
kind: fix
area: app
---
In Talk, ordinary tests such as `if [ -r a.txt ]; then …` no longer raise an approval card, nor does
a `cd` after a finished `if` or loop. The check also reads what a command runs inside it (`$(…)`,
`eval`, an alias, a script it writes) from the folders the command may stand in, and its card leads
with Deny when it stops short near credentials.
