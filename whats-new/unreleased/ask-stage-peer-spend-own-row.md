---
title: A consulted stage's spend is billed at its own model
kind: fix
area: app
---
When a Direct API stage asks an earlier stage a question, the ledger now books the answer on the earlier stage's model, not the asking stage's, so Usage shows each model's share. An answer with no price yet is marked unpriced there and is re-priced at that model's rate once it has one; an answer from an inference geography Octopush can't price stays unpriced.
