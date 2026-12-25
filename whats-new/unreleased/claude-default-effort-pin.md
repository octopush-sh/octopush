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
Claude Code 2.1.354 starts Opus and Sonnet 5.6 at medium effort. A Claude Code stage that sets no
effort now says so, and **Pin medium** saves that level on the stage and nothing else. On a new
install, the built-in crews set every Claude Code stage's effort: high to build and review, medium to
test and open the pull request, and high can cost more than Claude Code's own default.
