---
title: A restarted terminal's first costs are counted
kind: fix
area: app
---
When a terminal starts a new shell under the same tab, for example after the ship-nothing barrier restarts it, the Claude Code cost it prints early on now reaches the Usage ledger. Before, the ledger skipped that output until the new shell had printed as much as the old one.
