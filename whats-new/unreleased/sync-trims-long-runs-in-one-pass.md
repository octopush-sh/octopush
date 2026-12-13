---
title: Sync trims runs with many stages in one pass
kind: fix
area: app
highlight: false
---
A run with hundreds of stages is now trimmed to the sync size limit in one pass, instead of being measured again after every stage, so it no longer holds up other work after launch. In Settings › Account, a failed sync attempt, a failed sync change and a sign-in error read as sentences, with times and HTTP statuses set as data.
