---
title: Run's result card waits for the agent to leave
kind: fix
area: app
highlight: false
steps:
  - open: mode/run
    target: companion-run-changes
    caption: The result card shows here once the agent has left its session.
    action: none
---
In Run, the result card no longer appears each time an agent stops at its own prompt between turns. It shows once the agent has actually left the terminal, or its session exited.
