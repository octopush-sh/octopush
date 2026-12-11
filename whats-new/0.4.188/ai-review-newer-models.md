---
title: AI review works on Opus 5.5 and Sonnet 5.5
kind: fix
area: app
---
The review pass in Review failed on Claude Opus 5.5, Sonnet 5.5 and the newer Fable and Mythos models with "tool_choice … not supported for this model". It now asks those models for their findings in the shape they support.
