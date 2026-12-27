---
title: Codex stages on a fast tier read unpriced
kind: fix
area: app
highlight: true
scenario: default
steps:
  - open: mode/direct
    target: direct-launcher-codex-tier
    caption: Your Codex config sets a service tier Octopush can't price yet. Its Codex stages will read unpriced.
  - target: direct-stage-service-tier
    caption: A Codex stage that ran on that tier says so, and its cost reads unpriced, never the standard rate.
---
When your Codex config sets a `service_tier` such as `fast` (in `~/.codex/config.toml`, a managed
or system config, or a trusted repo's `.codex/config.toml`), Codex stages run on it. Octopush can't
price that tier yet, so those stages now read **unpriced** and stay out of savings, instead of being
billed at standard rates. The Direct launcher names the tier and the file it comes from.
