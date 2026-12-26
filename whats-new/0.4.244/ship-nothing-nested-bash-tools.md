---
title: A nested bash meets the barrier's gh and npm
kind: fix
area: app
---
In a mission that ships nothing, a `bash -c` that a setup script, a test command or a terminal starts now drops every alias of your `BASH_ENV` file, and its functions named for tools the barrier checks, such as `gh` and `npm`, also under `bash -u`. A `bash -l -c` drops your profile's too, unless the profile exports its own `BASH_ENV`.
