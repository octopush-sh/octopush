## Octopush 0.4.209

### Fixes

- **A stuck terminal no longer freezes the others** — When a program in one terminal stopped reading its input (suspended with Ctrl+Z, busy, or given a large paste), typing, resizing and opening every other terminal could hang. Each terminal now queues its own input, so only the stuck one waits.
- **A Run terminal no longer freezes after a burst of output** — A terminal that printed a lot at once (a `git pull`'s progress, say) while you were in another tab could stop showing anything, with no prompt, while its shell ran on. Its output now always reaches the pane. After Octopush reopens a terminal, its old output no longer types stray characters at the prompt.
