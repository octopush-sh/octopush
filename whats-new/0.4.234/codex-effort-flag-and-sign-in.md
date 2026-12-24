---
title: Codex stages keep up with Codex 0.180
kind: fix
area: app
steps:
  - open: mode/direct
    target: direct-halt-cause
    caption: A Codex stage that stops because Codex isn't signed in says so, with the command to run.
---
On Codex 0.180.0 or newer, a Codex stage now passes its reasoning effort with `--effort`,
the way Codex asks, instead of a setting Codex warns is deprecated. When Codex isn't signed in,
the stage says so and names `codex login`, instead of a bare "codex exited with an error",
and it no longer retries on a stronger model that would hit the same sign-in wall.
