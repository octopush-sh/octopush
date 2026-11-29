---
title: Commits can name the models that wrote them
kind: feature
area: app
steps:
  - open: mode/review
    target: review-provenance
    caption: Turn on provenance trailers for this project. They're off until you do.
  - target: review-provenance-format
    caption: Match your project's policy. The default is Assisted-by, then the model and the tool.
  - target: review-provenance-trailers
    caption: One trailer per model that changed these files since the last commit. Leave out any you don't want.
---
Turn on **Add provenance trailers** in Review's commit box, and each commit made there names every
model that changed its files since the last commit, such as `Assisted-by: gpt-5.5-codex (Codex)`.
Octopush never adds a Signed-off-by for an agent.
