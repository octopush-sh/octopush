## Octopush 0.4.216

### Fixes

- **The barrier counts empty arguments as arguments** — In a mission that ships nothing, a terminal's shell started with an empty argument on macOS no longer hides its environment's first entry from the barrier's check, so a PATH there that the shell searches is read too.
