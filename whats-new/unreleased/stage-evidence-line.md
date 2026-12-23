---
title: See which checks a stage ran, and which it only claims
kind: feature
area: app
scenario: direct-gate
steps:
  - open: mode/direct
    target: direct-focus-evidence
    caption: What this stage ran, from its own journal. A claim the journal contradicts reads in red.
  - target: direct-gate-evidence
    caption: The gate shows the same line. Reject or Send back then asks for the run.
---
Each stage's hand-off now shows the tests, build, lint and type checks it ran, with their result and time. When a hand-off of code or tests says "tests pass" and they never ran, failed, or ran before the last edit, that claim is marked in red at the gate, in Mission Control and in Review. When the journal can't prove a result, the line says it is unknown instead of guessing.
