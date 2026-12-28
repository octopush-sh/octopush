---
title: The same-file check catches a few rare clashes
kind: fix
area: app
steps:
  - target: direct-same-files
    caption: Two stages that changed one file are named here, each once, whatever case or accents they wrote its name in.
---
When stages run side by side, a file named in another case or Unicode form, or edited after the clock was set back, is still caught as the same file, and each stage is named once. The waiting bar no longer ends with a raw `(plan_limit)` marker.
