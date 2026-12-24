---
title: Stop ends a stage for good, in detached runs too
kind: fix
area: app
---
Stopping a stage that escalates on failure used to start it again on the stronger model. Now Stop ends it, and nothing starts until you decide: no retry, no loop-back, no next stage, no resume after a Claude plan limit. Stop and Pause also work in a detached run, where they used to hang it.
