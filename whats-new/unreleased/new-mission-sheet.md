---
title: New mission is a sheet, with its isolation in plain sight
kind: improvement
area: app
scenario: default
steps:
  - open: mode/talk
    target: rail-project-new-mission
    caption: New mission opens as a sheet over the window, three short steps.
    action: click
  - target: mission-intent-test
    caption: Pick what the mission is about. The intent decides how its worktree is isolated.
    action: none
---
New mission opens as a sheet: pick the intent, name the task and its branch, then set it up. Where its worktree comes from, how Git isolates it and where it runs are facts you read at rest and change in a click; the share list is a row of switches. ⌘↵ begins the mission from the last step.
