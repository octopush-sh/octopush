---
title: Talk shows a tool call while the model writes it
kind: fix
area: app
steps:
  - open: mode/talk
    target: talk-player
    caption: While the model writes a long file or command, this line names it and its size so far.
---
In Talk, a long `write_file` or command no longer sits on "Thinking…". The Player names the file or
the start of the command as the model writes it, with the size so far, and shows elapsed time
once a wait passes 10 seconds.
