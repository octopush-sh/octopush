## Octopush 0.4.210

### Fixes

- **Talk says when a command's output was cut short** — A command with a very large output (a `cat` of a big file) could lose the middle of it in Talk without a word, so the agent read a partial log as the whole. Talk now keeps up with such output, and if some is still lost, a line such as "… 8.0 KB of output skipped …" marks where.

### Maintenance

Barrier: read the runner once at spawn, check its executable, read env and argv at once (#1745)
