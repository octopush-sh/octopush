---
title: Epiku hand-offs keep the right project and order
kind: fix
area: app
steps:
  - open: mission-control
    target: mission-control-epiku-card
    caption: A hand-off's project choice follows the projects that receive it now, and hand-offs from one read wait in the order Epiku made them.
    action: none
---
A hand-off's **Open in** choice now follows the projects that receive it, and Dismiss overwrites its text in Octopush's database. Changing the host's casing in the Epiku URL no longer brings hand-offs back, and the project's Issue tracking explains why a hand-off stays queued in Epiku.
