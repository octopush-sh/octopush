---
title: Run's context meter knows where Claude Code compacts
kind: improvement
area: app
---
On a current 1M model, the Run Companion's Context meter now warns as a Claude Code session nears where it may compact
(near 400K on Claude Code 2.1.334 or newer), marks that point on the bar and says how sure it is. Once a session runs
clearly past it, the meter goes back to the whole window.
