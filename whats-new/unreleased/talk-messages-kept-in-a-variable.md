---
title: A message in a variable no longer asks
kind: fix
area: app
---
In Talk, a commit message or a pull request's text kept in a variable, or given on the command's
input (`git commit -F -`), no longer raises an approval card for a protected folder it only names.
What git runs itself, such as an editor or an alias, is now checked like any other command.
