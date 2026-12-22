---
title: The secret guard checks pushes against the remote they go to
kind: fix
area: app
---
A first push of a branch to origin now checks every commit origin doesn't have yet, even when the branch tracks another remote. A `git push origin …` typed in Talk is checked against origin too, not against the branch's upstream.
