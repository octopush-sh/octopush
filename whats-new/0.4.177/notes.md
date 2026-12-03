## Octopush 0.4.177

### Fixes

- **Readiness recommends Claude Code 2.1.333 for big repos** — On older Claude Code, a crew stage in a large repo can wait up to 10 minutes on a slow git status before its first request. The Readiness card now recommends 2.1.333, which stops waiting after 30 seconds, and a stage halted this way names that update.
