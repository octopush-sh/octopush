## Octopush 0.4.174

### Fixes

- **An agent's terminal no longer jumps every few seconds** — The line naming an agent such as Claude Code above its Run terminal folded and reopened every few seconds while the agent waited, and the terminal jumped each time. It now stays until the agent exits. If you update while terminals are open, the line stays hidden in every terminal until the Mac restarts, or until no terminal has been open for an hour.
