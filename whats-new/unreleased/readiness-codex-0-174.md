---
title: Readiness recommends Codex 0.174.0 for review loops
kind: improvement
area: app
highlight: false
steps:
  - open: settings/general
    target: settings-readiness-codex
    caption: Below 0.174.0, the Codex row turns amber and names the read-only resume fix.
    action: none
---
Readiness now recommends Codex 0.174.0, which keeps a read-only review stage read-only each
time a review loop resumes it. Octopush already asks for a read-only sandbox on every resume;
the update adds Codex's own guard behind it.
