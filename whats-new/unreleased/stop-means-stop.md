---
title: Stop no longer restarts a stage on a stronger model
kind: fix
area: app
---
Stopping a stage that escalates on failure used to start it again on the stronger model. Now Stop ends it, and the run starts nothing more until you decide: no retry, no loop-back, no next stage, and no automatic resume after a Claude plan limit.
