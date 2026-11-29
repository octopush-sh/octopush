---
title: A built-in model's calls stay with its provider
kind: fix
area: app
steps:
  - open: settings/models
    target: settings-models-shadowed
    caption: An entry you added under a built-in model's id is kept, but that provider takes its calls and price.
---
A model you added under the id of one Octopush ships, such as `gpt-4o` on a gateway, no longer takes that
provider's calls or keeps its own price. Settings › Models marks such an entry and won't add a new one.
