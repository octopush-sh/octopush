---
title: Long runs on recent Claude models keep going
kind: fix
area: app
---
When Talk, an API stage or a sub-agent shortens older tool output to fit a model's context window, Claude 5.5 and later, and Fable and Mythos 5.1 and later, could answer with an error. Octopush now also leaves out the reasoning written after that output. API stages and sub-agents shorten back to half the window at once, so it happens less often.
