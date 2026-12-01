---
title: A calmer run view, and a cleaner crew builder
kind: improvement
area: app
scenario: direct-running
steps:
  - open: mode/direct
    target: direct-run-track
    caption: Each stage is a small card now. The one at work stands forward; the rest wait at lower ink.
    action: none
  - target: direct-focus-pane
    caption: The stage's work lives in one card, its tool calls as ledger rows.
    action: none
  - target: direct-ledger-strip
    caption: What the run cost and saved is one quiet line. Click it for each stage.
    action: none
---
The Direct run view sits on the canvas's ground: stages are small cards, the focused stage's work is one card, and when the run waits on you a card names who holds it with one clear primary. The crew builder's stages, palette and inspector follow the same design.
