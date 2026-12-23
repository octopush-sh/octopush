---
title: Commands with a here-document no longer end the turn
kind: fix
area: app
---
In Talk, a command that writes a here-document with parentheses in it, followed by another line,
no longer stops the conversation while its paths are checked. If the check ever can't finish, the
command now asks you first and offers no lasting permission.
