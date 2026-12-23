---
title: See which checks a stage ran, and which it only claims
kind: feature
area: app
scenario: direct-gate
steps:
  - open: mode/direct
    target: direct-focus-evidence
    caption: What this stage ran, from its own journal. A claim it never backed reads in red.
  - target: direct-gate-evidence
    caption: The gate shows the same line. Reject or Send back then asks for the run.
---
Each stage's hand-off now shows the tests, build and lint it actually ran, with their result and time. When a hand-off of code or tests says "tests pass" with no passing run after the last edit, or after a failed one, that claim is marked in red at the gate, in Mission Control and in Review.
