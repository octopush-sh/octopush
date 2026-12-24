---
title: Let sibling stages of a crew write at the same time
kind: feature
area: app
---
Turn on **Side by side** on a stage in the crew builder and it can run while another one writes, unless either commits or ships or both run on Codex. By turning it on you promise that their files don't clash: Octopush doesn't check it yet. They share one worktree, so Discard isn't offered on a stage while another's work would go with it.
