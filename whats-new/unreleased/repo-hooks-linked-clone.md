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
    caption: A very long command shows its start and how much more there is.
    action: none
---
A Routine no longer refuses a repo whose `.claude/skills` or `.claude/commands` links to a folder
that is a git clone; a link into a `.git` folder is still refused. Very long repo commands are cut
in their rows, while approval still covers the full text.
