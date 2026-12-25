---
title: Setup and tests refuse when the barrier can't hold
kind: fix
area: app
highlight: false
---
In a mission that ships nothing, a setup script or a test drawer command under bash, sh or dash no longer runs when its shell can't put the process barrier in place: a profile that marks PATH or a token readonly now stops it with exit 126 and one line saying why. A function or alias named `.` can't skip the barrier any more.
