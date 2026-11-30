---
title: A first build ends at one decision, yours
kind: feature
area: app
scenario: first-build-decision
steps:
  - open: mode/direct
    target: first-build-decision
    caption: The build waits for you once, at its end, with what it took and what it spent.
    action: none
  - target: first-build-changes
    caption: Ask for changes sends a note back to the crew, starting from what the reviewer noticed, inside the same budget.
    action: none
  - target: first-build-keep
    caption: Keep it, and the build is yours. From here, the next run stops at each gate for your call.
    action: none
---
A first build now ends at one decision. **Keep it** completes the build; **Ask for changes** sends a note back for another round inside the same budget. When the budget runs out, you can raise it and continue, or stop and look at what exists. A crew that can't reach its provider pauses and waits for you.
