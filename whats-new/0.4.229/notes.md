## Octopush 0.4.229

### Fixes

- **Sandboxed stages keep a ~/.claude linked into ~/.config** — A sandboxed stage now keeps its Claude Code state when `~/.claude` links to `~/.config/claude` or to dotfiles in iCloud Drive or Dropbox. It still refuses a link to `~/.ssh`, `~/.config` itself or `~/Library`, and now also one into another stage's cache or temp dir.
- **The secret guard checks pushes against the remote they go to** — A first push of a branch to origin now checks every commit origin doesn't have yet, even when the branch tracks another remote. A `git push origin …` typed in Talk is checked against origin too, not against the branch's upstream.
