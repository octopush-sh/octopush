## Octopush 0.4.247

### Features

- **See which of your Macs send runs** — With a sync on, Settings › Account › Sync lists the Macs your synced runs came from: how many runs Octopush's servers hold from each and when its newest one ran. If an old Mac still sends them, turn history sync off on that Mac to stop it.

### Improvements

- **An unknown check result now says why** — Crew stages are now told to run their tests, build, lint and type checks unpiped, or with `set -o pipefail`, so the evidence line can read the result. When a result is still unknown, its tooltip says why: the check was piped, ran in the background, or its result couldn't be read.

### Fixes

- **Run history that waits keeps its details** — When a credential you saved can't be read at launch, your newest runs' journals, artifacts and diffs are now kept in line for a later launch, however many runs end in between. Run-history sync also withholds keys and passwords set inside another variable's quotes.
- **A repo's MCP servers hide fewer commands** — In the list of what a repo's MCP servers run, fewer commands written between quotes are taken for a password and hidden. A key the Secret guard recognises inside one still is.
- **A command says when your linked Claude config stayed put** — When a sandboxed command goes on without changing Claude Code config that `~/.claude` links to, its output now says so. It also says when Git shows that config as changed, as after moving to another branch of a dotfiles repo, so you can check it before you commit.
