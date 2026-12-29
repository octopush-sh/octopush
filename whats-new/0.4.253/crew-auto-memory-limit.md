---
title: Know when a repo's Claude Code memory is too long to load
kind: improvement
area: app
steps:
  - open: mode/direct
    target: direct-launcher-auto-memory
    caption: Past 200 lines or 25 KB, Claude Code loads only part of this repo's memory. Every workspace and crew adds to it.
  - target: direct-launcher-auto-memory-open
    caption: Open MEMORY.md in Review's editor to trim it. Octopush only measures it.
  - open: settings/general
    target: settings-readiness-auto-memory
    caption: Readiness lists each project whose memory is over the limit.
---
The Direct launcher and Readiness now say when a repo's Claude Code memory (`MEMORY.md`) is past the 200 lines or 25 KB Claude Code loads, so an unattended crew isn't quietly working from part of it. **Open MEMORY.md** opens it in Review to trim; Octopush never edits it.
