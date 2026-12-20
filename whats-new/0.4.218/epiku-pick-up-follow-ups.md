---
title: Epiku hand-off pick-ups read the token's answer exactly
kind: fix
area: app
---
Only Epiku's own refusal now marks a token as read-only, so a proxy's 403 no longer shows "this token can only read", and saving a new token clears that line. A rejected token stops after one request, and **Issue tracking** says which hand-offs still count toward your limit in Epiku.
