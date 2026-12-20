---
title: Terminal costs count once after Octopush reopens
kind: fix
area: app
---
Reopening Octopush no longer counts a terminal's earlier cost summaries a second time in Usage, or stops reading that terminal's costs from then on. A cost printed while Octopush was closed is counted once, and a terminal this already affected resumes with its next output.
