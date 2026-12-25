---
title: See when a stage leaves its effort to Claude Code
kind: improvement
area: app
highlight: true
steps:
  - open: mode/direct
    target: direct-launcher-stage-line
    caption: A Claude Code stage with no effort of its own on Opus or Sonnet 5.6 reads "auto".
    action: none
  - target: direct-launcher-default-effort
    caption: Pin medium saves medium on the stage, so a new Claude Code default can't move it.
  - target: builder-stage-default-effort
    caption: The builder says the same under Reasoning, with the same one-click pin.
---
Claude Code 2.1.354 starts Opus and Sonnet 5.6 at medium unless you chose a level. A Claude Code
stage with none of its own now says so, and **Pin medium** saves medium on that stage only (in a
built-in crew, on your own copy of it). On a new install, the built-in crews run their Claude Code
stages at high to build and review, at medium otherwise; high can cost more than Claude Code's own
default.
