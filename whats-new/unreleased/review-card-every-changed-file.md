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
Review's diff now has one card per changed file. A changed file the diff has no lines for (past the 1 MB limit, or a whitespace-only change while whitespace is ignored) used to have no card at all; now it gets a quiet card that says why, with **Open the file**. A new folder the diff doesn't list file by file gets one too, with no button. The Companion's section title now follows its verdict.
