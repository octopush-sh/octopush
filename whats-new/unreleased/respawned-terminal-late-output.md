---
title: A restarted terminal's cost is no longer counted twice
kind: fix
area: app
---
When a terminal's shell starts again, output the old shell printed just before it is now
ignored by the cost scanner, so its spend is never booked twice, and the new shell's costs
are recorded even when its pane reopens while the shell is starting.
