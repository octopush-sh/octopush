---
title: ⌘D's pane picker always hands the keyboard back
kind: fix
area: app
---
When ⌘D opened Show in pane while nothing had focus, or while another session's picker or menu was open, closing it left the keyboard nowhere. It now goes to the session's tab.
