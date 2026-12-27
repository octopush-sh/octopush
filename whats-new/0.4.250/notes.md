## Octopush 0.4.250

### Improvements

- **Readiness says when your Claude Code settings won't load** — Crew stages skip a `~/.claude/settings.json` that isn't valid JSON, and its permission rules, hooks and sandbox settings with it. The Readiness card and the Direct launcher now say so, by line number, before the run.

### Fixes

- **An old workspace's disk no longer holds up the others** — When a network drive or disk that has one of your workspaces stops answering, pushes, Review's git actions and the test drawer in your other workspaces go on after a few seconds at most. In a folder whose only workspace is archived, a refused push now says so, and to restore it or open a new one.
- **Crews start with a linked Claude folder full of files** — A sandboxed mission in a dotfiles repo that holds your `~/.claude` could fail to start when that folder had hundreds of files of your own. It now takes many more, and when there are still too many it says so and what to do.
