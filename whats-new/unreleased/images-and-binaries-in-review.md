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
  - target: review-image-enlarge
    caption: Open both versions at the window's size, to read what changed.
    action: click
---
Review used to show an image or any other binary as "0 hunks". Its card now shows the old and the new image side by side or as a swipe, and opens them at the window's size, and one line for every other kind of file. The editor opens images too.
