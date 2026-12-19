## Octopush 0.4.215

### Fixes

- **The barrier reads past an empty environment entry** — In a mission that ships nothing, a terminal's shell started with more than one PATH counts as outside the barrier unless every one starts with the shims. On macOS, a PATH after an empty entry in that environment is now read too, as it already was on Linux.
