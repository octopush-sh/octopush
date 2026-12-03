---
title: Review shows a card for every changed file
kind: fix
area: app
highlight: true
steps:
  - open: mode/review
    target: review-companion-verdict
    caption: The Companion counts the files still to review, under a title that says so.
  - target: review-file-no-lines
    caption: A changed file with no lines in the diff still gets its card, saying why.
---
Review's diff now has one card per changed file. A file whose lines it can't show (past the 1 MB limit, whitespace only while whitespace is ignored, binary) gets a quiet card that says why, with **Open the file**. The Companion's section title now follows its verdict.
