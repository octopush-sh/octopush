---
title: Commands with here-documents are checked to the end
kind: fix
area: app
---
In Talk, a command that writes a here-document with parentheses in it, followed by another line,
no longer stops the conversation while its paths are checked. Commands with several
here-documents, and code that reads files from one, are read more closely. If the check ever
can't finish, the command asks you first, with Deny leading, and offers no lasting permission.
