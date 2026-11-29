---
title: A first build that runs on its own, on a promise
kind: feature
area: app
scenario: first-build
steps:
  - target: first-build-promise
    caption: Connected on an API key or a local model, the promise says how the build ends, the most it may cost and where it runs.
    action: none
  - target: genesis-begin
    caption: Set a crew on it and the crew builds the first slice on its own, inside a sandbox Octopush tests first. You decide at the end.
    action: none
---
On a new project from a prompt or a template, **Set a crew on it** now starts a first build that runs with no stop until its last stage, under the budget you set beside it, inside a sandbox Octopush proves before the crew starts. With a CLI sign-in the crew builds step by step, and the block offers to add an API key instead.
