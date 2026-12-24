---
title: Run cost prices gateway aliases by the model behind them
kind: improvement
area: app
steps:
  - open: settings/usage
    target: settings-usage-telemetry
    caption: With this on, a request on an alias is priced at the rates of the model Claude Code names behind it.
    action: none
---
With **Read Run cost from Claude Code's telemetry** on, a request on a gateway alias or cloud model id that Octopush has no price for is priced at the rates of the provider-neutral model Claude Code 2.1.345+ names for it. The reported id is kept as it was. When neither name has a price, the request stays unpriced.
