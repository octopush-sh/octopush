---
title: MCP stages wait their turn; journal notices show once
kind: fix
area: app
highlight: false
---
An API stage with MCP servers no longer runs beside a writer unless every tool of those servers
is marked read-only, since an MCP tool may change files. A stage's escalation notice is stored
once, and a notice an older run stored twice shows once.
