---
title: Fewer needless push questions, and more pushes checked
kind: fix
area: app
---
Pushing your current branch through a variable set in the same command no longer asks about other missions' branches. The secret guard also reads the commands inside a substitution, so a push whose output an agent keeps is checked like any other.
