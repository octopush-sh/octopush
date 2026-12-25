---
title: Ship nothing hides cargo, glab and podman sign-ins
kind: improvement
area: app
---
In a mission that ships nothing, cargo, glab and podman find no saved sign-in when they run outside Octopush's check, such as by full path: it stops a publish by accident. Run them by name, and a call the check allows uses your own. A terminal says so as it starts. For cargo, a provider your config sets for one registry still sends that registry's token.
