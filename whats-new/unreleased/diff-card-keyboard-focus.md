---
title: The keyboard reaches a binary file's card in Review
kind: fix
area: app
scenario: review-images
steps:
  - open: mode/review
    target: review-file-card-focus
    caption: A file with no lines to show takes the focus itself. Press v to mark it viewed, Space to fold it, o to open it.
---
In Review, a file with no lines to show, such as an image, now takes the keyboard focus itself, so **v**, **Space** and **o** work in a diff of only binaries. The line counts, the model review's file list and a run's file count also read names with accents or a screenshot's narrow space correctly.
