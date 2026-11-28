---
title: Chat lists keep the thread's 24-hour clock
kind: fix
area: app
steps:
  - open: talk/switcher
    target: talk-switcher-row
    caption: Each conversation shows its last activity as 15:00 today, then a short date, like the thread.
---
The ⌘⌥K conversation switcher and the Companion's chat list now write times in English on a 24-hour
clock (`15:00`), the same as the thread, instead of the system's format (`03:00 PM`). Older chats
show a short date such as `NOV 26`.
