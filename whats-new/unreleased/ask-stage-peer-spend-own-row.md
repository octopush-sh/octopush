---
title: A consulted stage's spend is billed at its own model
kind: fix
area: app
---
When a Direct API stage asks an earlier stage a question, the ledger now books that answer's tokens and cost at the earlier stage's model, not the asking stage's. Usage shows each model's share.
