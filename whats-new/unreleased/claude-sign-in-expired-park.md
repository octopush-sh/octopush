---
title: A crew stopped by an expired Claude sign-in waits for you
kind: improvement
area: app
steps:
  - open: mission-control
    target: mission-control-sign-in
    caption: Run claude /login in a terminal, then resume. The crew continues the same session.
---
When a Team or Enterprise sign-in expires mid-run, Claude Code 2.1.340 stops the stage. Octopush
now parks the crew at that stage with its spend and session kept, and Resume checks the sign-in
first. Routines on Claude Code skip their fires until it passes.
