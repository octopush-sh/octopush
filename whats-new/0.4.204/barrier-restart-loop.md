---
title: Ship-nothing terminals no longer restart in a loop
kind: fix
area: app
---
A terminal in a workspace whose mission ships nothing, such as one opened with **Test this ticket**,
no longer restarts behind the process barrier over and over. Octopush trusts the shell it put behind
the barrier, and restarts a terminal at most once each time the mission comes to ship nothing.
