---
title: A Routine's setup script gets its workspace's ports
kind: fix
area: app
---
A Routine's setup script now runs with its new workspace's `OCTOPUSH_PORT`, `OCTOPUSH_PORT_COUNT` and `CONDUCTOR_PORT`, as terminals and crew stages do, so two Routines that start servers no longer collide on the same ports. A value your environment already sets is kept.
