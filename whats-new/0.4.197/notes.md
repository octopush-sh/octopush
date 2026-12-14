## Octopush 0.4.197

### Improvements

- **Routines skip repo hooks you haven't approved** — A Routine on Claude Code no longer starts while its repo's Claude Code config runs something you haven't approved, or can't be read in full. Once, right before its crew starts, it checks the hooks, MCP servers, skill shell commands and command settings in the checkout the crew runs in. Its row says why it skipped, with **Run with these** when there's a version to approve.

### Fixes

- **Paths an agent prints in the terminal open as printed** — ⌘- or Ctrl-clicking an absolute path in the terminal, such as one under `~/.octopush/projects/`, now opens that file instead of failing with a doubled path. `~/` paths, paths that wrap across rows and a `:line:col` suffix work too. A plain click no longer opens a path, so selecting text never jumps to Review.
