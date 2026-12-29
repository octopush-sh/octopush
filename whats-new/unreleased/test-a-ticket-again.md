---
title: Testing a ticket again starts from the fix
kind: fix
area: app
highlight: true
steps:
  - target: backlog-test-ticket
    caption: Test this ticket again after a fix. The last test keeps its branch, and the new one starts from the ticket's own.
---
A second **Test this ticket** started from the first test's code. It now starts from the ticket's own branch, on a new `test/` branch, and says when the remote's or an open pull request has commits yours lacks, with a button to start from those instead. Picking a pull request always fetches its current head.
