---
title: Start a mission in two steps, or one from a ticket
kind: improvement
area: app
highlight: true
scenario: default
steps:
  - open: mode/talk
    target: rail-project-new-mission
    caption: A new mission starts here, or with ⌘N.
    action: click
  - target: mission-intent-test
    caption: Pick what it is about. A click goes on.
    action: click
  - target: mission-setup-script
    caption: Name the task. The branch, its base and the setup your project last used are filled in. Each opens where it stands.
    action: none
---
New mission asks what it's about and what the task is; the rest is filled in, each row opens where it stands, and Return begins it. **Test this ticket** opens on the task, one click from starting. The Git choice is gone: every mission gets a branch and a folder of its own, and nothing ever archived an Ephemeral one.
