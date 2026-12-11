---
title: See which repo skills Claude Code stages won't load
kind: fix
area: app
highlight: false
steps:
  - open: mode/direct
    target: direct-launcher-wont-load
    caption: Skills, commands and agents whose frontmatter is over 64 KB are listed here by path.
    action: none
---
Claude Code 2.1.340 and newer skip a project's skill, command or agent whose frontmatter is over 64 KB. The Direct launcher now lists those files by path, and the `/` skill menu notes it under such a skill, which Talk still loads.
