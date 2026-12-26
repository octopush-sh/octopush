---
title: An unknown check result now says why
kind: improvement
area: app
scenario: direct-gate
steps:
  - open: mode/direct
    target: direct-focus-evidence
    caption: When a result here reads unknown, its tooltip says why. It was piped, ran in the background, or couldn't be read.
---
Every crew stage is now asked to run its tests, build, lint and type checks unpiped, or with `set -o pipefail`, so the evidence line can read their result. When a result is still unknown, its tooltip says why: the check was piped, ran in the background, or its result couldn't be read.
