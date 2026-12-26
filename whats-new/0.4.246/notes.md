## Octopush 0.4.246

### Improvements

- **See every field of a repo's MCP servers** — Before you approve what a repo runs, the row of each MCP server shows every field of its entry in `.mcp.json`, not just its command or URL. A value that may be a secret says so, and where to read it. An entry with neither a command nor a URL is listed too.
- **The Secret guard recognises more shapes** — It finds keys and passwords written in more ways, in what you commit and in what run-history sync uploads. An upload now leaves paths, ids and cache keys alone. If a credential you saved can't be read, runs wait for the next launch to upload, and Settings › Account › Sync says so.

### Fixes

- **A repo config Octopush can't read is no longer missed** — The launcher and Readiness now list a `.mcp.json` or `.claude/settings.json` that Octopush can't read, with the reason a Routine would stop on it. Before, they showed what the other files run and said nothing about it.
- **Sandboxed stages leave your linked Claude config alone** — When a sandboxed mission's folder holds Claude Code config that `~/.claude` links to, such as a dotfiles repo, a stage can no longer edit that config or move its folders. The launch line says so, and a mission that is all config doesn't start: use one without the sandbox. A state folder or `$TMPDIR` that leads where `~/.config` or another closed folder is linked is left out too.
