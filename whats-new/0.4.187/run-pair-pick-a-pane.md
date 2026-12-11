---
title: With four panes full, ⌘D asks which pane to use
kind: improvement
area: app
scenario: run-grid-solo
steps:
  - open: run/open-beside
    target: run-pair-input
    caption: Four panes are full, so Open beside asks for a session first.
    action: none
  - target: run-pair-pick
    caption: Pick the session to bring in.
    action: click
  - target: run-pair-pane
    caption: Then pick its pane. The focused one is preselected, so ⏎⏎ stays quick.
    action: none
---
With four panes full, a pick in ⌘D's switcher (or ⌥⏎ in ⌘⌥K) now asks which pane it takes,
with the focused pane preselected. The session it replaces keeps running. ⌘⌥← and ⌘⌥→ on an
empty seat show each session on its own and leave the seat empty.
