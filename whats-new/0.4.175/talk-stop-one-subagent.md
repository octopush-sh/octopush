---
title: Stop one sub-agent while the rest of the crew goes on
kind: feature
area: app
steps:
  - open: mode/talk
    target: talk-crew-stop
    caption: Stop just this sub-agent here, or press ⌘. on its row. The rest of the crew keeps going.
  - target: talk-crew-ending
    caption: A run you stopped keeps what it found and what it spent, and can finish later from its journal.
---
Each running sub-agent in a Talk crew now has its own Stop (⌘. on its row). The others keep
going, the stopped one keeps its partial findings and its spend on the ledger, and the director
is told you stopped it so it doesn't start the same task again without asking.
