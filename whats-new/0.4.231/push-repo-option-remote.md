---
title: Secret guard checks the remote a push really goes to
kind: fix
area: app
---
A `git push` typed in Talk that names a remote and also passes `--repo` is now checked against the remote it names, as git sends it there, so `git push --repo=fork origin feat` is scanned for what origin lacks.
