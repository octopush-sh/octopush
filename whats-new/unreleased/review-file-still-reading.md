---
title: Review says when a file's changes are still being read
kind: fix
area: app
highlight: false
steps:
  - open: mode/review
    target: review-file-no-lines
    caption: A file whose lines haven't arrived yet reads as on its way, not as a failed load.
  - target: review-companion-verdict
    caption: The count of files to review leaves it out until it has lines.
---
In Review, a changed file whose lines haven't reached the diff yet now shows a reading state instead
of a bare sentence, and says plainly if it still has no lines a few seconds later. The Companion's
"files to review" leaves such a file out and names it apart.
