---
title: Run history that waits keeps its details
kind: fix
area: app
---
When a credential you saved can't be read at launch, your newest runs' journals, artifacts and
diffs are now kept in line for a later launch, however many runs end in between. Run-history sync
also withholds keys and passwords set inside another variable's quotes.
