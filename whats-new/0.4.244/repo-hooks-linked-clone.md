---
title: Routines read skills linked from a git clone
kind: fix
area: app
steps:
  - open: settings/routines
    target: routines-repo-hooks
    caption: A Routine whose skills link to a clone now lists what they run.
    action: none
  - open: mode/direct
    target: direct-launcher-repo-hooks
    caption: A long command opens here to all of its text, before you approve it.
    action: none
---
A Routine no longer refuses a repo whose `.claude/skills` or `.claude/commands` links to a folder that is a git clone; a link into a `.git` folder is still refused. In the launcher, a long repo command opens to its whole text, and one too big to show names the file to read before you approve it.
