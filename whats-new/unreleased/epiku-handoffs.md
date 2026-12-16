---
title: Pick up missions handed off through Epiku
kind: feature
area: app
steps:
  - open: mission-control
    target: mission-control-epiku-card
    caption: A hand-off through Epiku waits here, with nothing made in git, until you open it, set it aside or dismiss it.
    action: none
  - target: mission-control-epiku-open
    caption: Open makes the workspace and puts the brief in Talk, unsent. Nothing starts until you send it.
    action: none
  - open: settings/integrations
    target: settings-integrations-epiku
    caption: Hand-offs come only to a project that turns on Receive hand-offs from Epiku in its Issue tracking. Octopush still writes nothing to Epiku.
    action: none
---
An assistant that isn't on this Mac can hand you a mission through Epiku. Turn on **Receive hand-offs from Epiku** in a project's Issue tracking: it waits in Mission Control, and opening it puts the brief in Talk, unsent. Octopush still writes nothing to Epiku.
