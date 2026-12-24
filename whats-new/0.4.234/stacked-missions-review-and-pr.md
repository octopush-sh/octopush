---
title: Stacked missions review and ship only their own layer
kind: feature
area: app
steps:
  - open: mode/review
    target: review-diff-readonly
    caption: A mission that started from another's branch counts its commits since that branch, not main.
  - target: pr-composer-stacked
    caption: Its pull request stacks on the unmerged branch below it. You can open it against main instead.
  - target: pr-chip-retarget
    caption: Once the layer below merges, retarget the PR to main here. Nothing is rebased.
---
A mission that started from another mission's branch now reviews, sizes and opens its pull request against that branch until its PR merges, so you never re-read work you already approved. Once it merges, **Retarget to main** on the PR chip moves the PR's base.
