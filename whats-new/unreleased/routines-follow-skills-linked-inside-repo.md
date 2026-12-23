---
title: Routines read skills linked inside the repo
kind: fix
area: app
---
A Routine no longer stops on a repo whose `.claude/skills` are relative links to `.agents/skills`, as skill installers lay them out: it reads them, and lists their commands with where they came from. A link that leaves the repo still stops it, and says why. The launcher lists the links and files Claude Code may load that it didn't read, and says when a repo holds more than it reads.
