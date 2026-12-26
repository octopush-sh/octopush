---
title: Ship-nothing setup scripts refuse more unusual profiles
kind: fix
area: app
---
In a mission that ships nothing, a setup script or test command no longer runs outside the barrier when your profile redefines `command`, aliases a publishing tool, or marks a git or askpass variable readonly. A `bash -l -c` it starts now finishes behind the barrier too.
