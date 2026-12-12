---
title: A waiting mission can start from the other's branch
kind: feature
area: app
steps:
  - target: rail
    caption: Right-click a mission in the rail to open its menu.
  - target: rail-menu-start-after
    caption: Start after… makes this mission wait for another one.
    action: click
  - target: starts-after-branch-from
    caption: On, this mission fast-forwards to the other mission's branch when its run passes the last gate.
---
In **Start after…**, turn on **Start from its branch** and the waiting mission begins where the other
one ended. It only fast-forwards: a mission with uncommitted changes or commits of its own stays as it
is, and the toast says why. Its **Base** then names the branch and commit it started from.
