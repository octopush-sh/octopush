---
title: A restored terminal keeps its process barrier proof
kind: fix
area: app
---
After you reopened Octopush on a busy Mac, a terminal of a mission that ships nothing could say its process barrier wasn't proven although its shell had already reported. Octopush now keeps that report until it can check it.
