---
title: A large run history syncs faster after the first pull
kind: improvement
area: app
highlight: false
---
After its first full pull, run-history sync asks Octopush's servers only for the runs pushed since the last pull and adds them to your history, so a large history no longer downloads in full at every launch. A long pull that outlives its sign-in reads it again and carries on instead of failing.
