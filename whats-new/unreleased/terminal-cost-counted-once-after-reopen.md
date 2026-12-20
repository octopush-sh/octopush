---
title: Terminal costs count once after Octopush reopens
kind: fix
area: app
---
Reopening Octopush no longer counts a terminal's earlier cost summaries a second time in Usage, or stops reading that terminal's costs. A cost a terminal printed while Octopush was closed is counted once, except one printed before its first reopen after this update or after its shell restarted. A terminal this already affected resumes with its next output.
