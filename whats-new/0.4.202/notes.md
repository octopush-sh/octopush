## Octopush 0.4.202

### Fixes

- **Stop winds down a crew sooner and keeps its reports** — A sub-agent's approval raised just as you pressed **Stop** in Talk no longer holds the crew for 20 seconds and loses its finished reports. A tool that runs after the crew no longer reads as "waiting for the sub-agents to stop", and a retry notice after Stop no longer changes when the composer unlocks.
- **Stopping one conversation spares another's MCP call** — Stopping a Talk turn whose MCP call was still waiting behind another conversation's call on the same server no longer stops that server, so the other call goes on. A turn Stop had to end from outside writes nothing more when it comes back, and files can't be rewound until it has finished.
