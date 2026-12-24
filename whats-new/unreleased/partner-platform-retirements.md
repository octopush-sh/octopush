---
title: Opus 4.1 retiring on Bedrock and Vertex, flagged per stage
kind: improvement
area: app
steps:
  - open: mode/direct
    target: direct-launcher-model-retirement
    caption: A stage on Opus 4.1 through Bedrock or Vertex says when that platform retires it, and asks for another model there.
    action: none
  - open: mode/direct
    target: direct-launcher-begin
    caption: Once the platform has retired it, Begin waits until no stage uses it.
    action: none
  - open: settings/routines
    target: routines-model-retirement
    caption: A Routine on it shows the same line before its next fire.
    action: none
---
Crews, Routines and Readiness now read Bedrock and Vertex model ids. Opus 4.1 retires on Bedrock on
Jan 8, 2027 and was retired on Vertex on Sep 14, 2026: a stage on it says so, Begin waits once the
date has passed, and a stage that failed on it says why. Octopush never moves a stage to another provider.
