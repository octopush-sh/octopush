---
title: Stop ends a promoted shell loop
kind: fix
area: app
---
When a command moved to Talk's live process panel has no job of its own, such as a shell loop, the agent's stop and a switch to a stricter mode now end it with Ctrl-C, and say so honestly if it keeps running. After a restart, such a command reads as unknown rather than ended.
