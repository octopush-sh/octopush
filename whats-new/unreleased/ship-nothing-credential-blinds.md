---
title: Ship nothing hides npm, cargo, glab and podman sign-ins
kind: improvement
area: app
---
In a mission that ships nothing, npm, pnpm, Yarn 1, cargo, glab and podman find no saved sign-in
when they're reached outside Octopush's check, such as by their full path. Your own config comes back
for every call the check allows, and your keychain and files are never touched. gh isn't covered yet.
