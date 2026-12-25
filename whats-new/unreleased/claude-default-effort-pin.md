---
title: See when a stage runs at Claude Code's default effort
kind: improvement
area: app
highlight: true
steps:
  - open: mode/direct
    target: direct-launcher-stage-line
    caption: A Claude Code stage with no effort of its own on Opus or Sonnet 5.6 reads "default".
    action: none
  - target: direct-launcher-default-effort
    caption: Pin medium saves the level on the stage, so a new Claude Code default can't move it.
  - target: builder-stage-default-effort
    caption: The builder says the same under Reasoning, with the same one-click pin.
---
Claude Code 2.1.354 starts Opus 5.6 and Sonnet 5.6 at medium effort. A crew stage that sets no
effort now says it runs at **Claude Code's default (medium)**, on the launcher and in the builder,
and **Pin medium** saves that level on the stage. Built-in crews on a new install state every
Claude Code stage's effort.
