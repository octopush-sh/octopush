---
title: An agent's terminal no longer jumps every few seconds
kind: fix
area: app
---
In a Run session running an agent such as Claude Code, the line naming the agent above the terminal folded and reopened every few seconds while the agent waited at its prompt, and the terminal jumped each time. It now stays until the agent exits, and showing or folding it moves the terminal once.
