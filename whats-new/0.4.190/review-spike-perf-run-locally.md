---
title: Review, Spike and Perf missions can run the code
kind: feature
area: app
steps:
  - target: mission-git-local
    caption: Read-only stays the default. Choose Runs locally, ships nothing to build and run in a throwaway checkout.
---
Review, Spike and Perf missions can now run the code. Set **Git** to **Runs locally, ships nothing** in the new-mission wizard and you get a throwaway checkout with the same refusals Test a ticket has. Started from a pull request, the review runs the PR's head. Probe is now called **Spike**.
