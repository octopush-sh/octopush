---
title: Stopping one conversation spares another's MCP call
kind: fix
area: app
---
Stopping a Talk turn whose MCP call was still waiting behind another conversation's call on the
same server no longer stops that server, so the other call goes on. A turn Stop had to end from
outside writes nothing more when it comes back, and files can't be rewound until it has finished.
