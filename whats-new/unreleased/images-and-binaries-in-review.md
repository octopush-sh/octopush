---
title: See images and other binaries in Review
kind: feature
area: app
scenario: review-images
steps:
  - open: mode/review
    target: review-binary-summary
    caption: A changed binary says what it is, and its dimensions and size before and after.
  - target: review-image-view
    caption: Compare an image side by side, or swipe the new version over the old one.
---
Review used to show an image or any other binary as "0 hunks". Its card now shows the old and the new image side by side or as a swipe, with their dimensions and size, and one line for every other kind of file. The editor opens images too.
