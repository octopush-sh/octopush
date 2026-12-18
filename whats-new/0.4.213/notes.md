## Octopush 0.4.213

### Fixes

- **Every PATH a terminal holds must start with the shims** — In a mission that ships nothing, a terminal's shell now counts as behind the barrier only when every PATH in the environment it started with puts the barrier's shims first. A shell given a second PATH, which the shell itself searches, is treated as started outside, like one whose only PATH puts another folder first.
