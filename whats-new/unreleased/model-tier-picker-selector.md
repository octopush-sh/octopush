---
title: Model tier pickers read like every other selector
kind: fix
area: app
highlight: false
steps:
  - open: settings/models
    target: settings-models-tier
    caption: An unmapped tier now says "Choose a model". Click it to pick one.
---
In Settings › Models › Model tiers, each tier's picker shows the model's name in plain text with a
chevron, and an unmapped tier reads "Choose a model" instead of a code-styled "Select model". The
Readiness card's "Checked just now" is plain text too.
