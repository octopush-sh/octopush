---
title: A built-in model's calls stay with its provider
kind: fix
area: app
steps:
  - open: settings/models
    target: settings-models-shadowed
    caption: An entry you added under a built-in model's id is kept, but that provider takes its calls and price.
  - target: settings-models-route-here
    caption: To keep routing it through your gateway, send its calls there, then save.
---
A model you added under the id of one Octopush ships, such as `gpt-4o` on a gateway, no longer takes that
provider's calls or price by accident. Settings › Models marks such an entry, lets you send its calls to your
gateway on purpose, and won't add a new one.
