---
title: Testing a ticket again starts from the fix
kind: fix
area: app
highlight: true
steps:
  - target: backlog-test-ticket
    caption: Test this ticket again after a fix. The last test keeps its branch, and the new one starts from the ticket's newest code here.
---
A second **Test this ticket** started from the first test's code. It now starts from the ticket's own branch, whichever is newer of the one on your Mac and the remote's, on a new `test/` branch. It says when an open pull request has newer commits, and picking a pull request always fetches its current head.
