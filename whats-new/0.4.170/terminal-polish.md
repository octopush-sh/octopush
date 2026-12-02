---
title: A calmer terminal, and its look is yours to set
kind: improvement
area: app
scenario: default
steps:
  - open: settings/appearance
    target: settings-terminal-font
    caption: Pick the terminal's font from the monospace faces this Mac has, then its size and line height.
    action: none
  - target: settings-terminal-density
    caption: Density sets the room around the text in every pane.
    action: none
  - target: settings-terminal-preview
    caption: The preview follows each choice, and open terminals take it at once.
    action: none
---
Terminals open with more room around the text, a calmer line height and a soft bar cursor that stays still under Reduce motion. When a pane has room, an agent session gets a slim line naming the agent and the worktree, with its version and model where Octopush knows them. Set the font, size, line height, cursor and density in Settings › Appearance.
