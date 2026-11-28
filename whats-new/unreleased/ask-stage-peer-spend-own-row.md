---
title: A consulted stage's spend is billed at its own model
kind: fix
area: app
---
When a Direct API stage asks an earlier stage a question, the ledger now books that answer's tokens at the earlier stage's model. Usage shows each model's share, and a model with no price yet is re-priced at its own rate once it has one.
