---
title: A terminal outside the barrier restarts once, with a note
kind: fix
area: app
---
In a mission that ships nothing, a terminal whose shell turns out to have started outside the
process barrier is restarted behind it once, and its pane says so. A setup terminal is left to
finish its script first, so a restart never cuts the setup short.
