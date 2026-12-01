---
title: A calmer Review, one card per file, Accept all by the diff
kind: improvement
area: app
scenario: default
steps:
  - open: mode/review
    target: review-diff-hunk
    caption: Each file is a card. A hunk's header names its lines and keeps Why?, Reject and Accept in plain words.
    action: none
  - target: review-accept-all
    caption: Accept all sits at the end of the toolbar, next to the diff, after the view's icons.
    action: none
  - target: review-sidebar
    caption: The navigator ends with the commit card. Commit's chevron commits and pushes in one go.
    action: none
---
Review is calmer: each file is a card, a hunk's header reads its lines and its actions in plain words, and the toolbar is a row of named icons with Accept all at its end. The commit card holds the message, Draft and Amend, and Commit's chevron commits and pushes. When git can't read the diff, Review says so and offers to read it again.
