---
title: Run cost prices gateway aliases as Claude Code names them
kind: improvement
area: app
steps:
  - open: settings/usage
    target: settings-usage-telemetry
    caption: With this on, a request on an alias Octopush doesn't know is priced at the rates of the model Claude Code names for it.
    action: none
---
With **Read Run cost from Claude Code's telemetry** on, a request on a gateway alias Octopush doesn't know is priced at the rates of the model Claude Code 2.1.345+ names for it. An alias you list without a price stays unpriced, and a price you set for it yourself replaces the other at the next launch or pricing refresh. When neither name has a price, the request stays unpriced.
