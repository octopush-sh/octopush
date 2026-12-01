---
title: Run is one terminal card
kind: improvement
area: app
scenario: default
steps:
  - open: mode/run
    target: run-card
    caption: Run is one card now. Your sessions sit in its head, with their names while four or fewer fit.
    action: none
  - target: run-layout
    caption: Lay sessions side by side from here, at the head's right end.
    action: none
---
Run's canvas is now a single card: the session line moved into its head, each pane keeps its caption under it, and the corners stay clean around the terminals. Sessions show their names while four or fewer fit. The empty and error states read more plainly.
