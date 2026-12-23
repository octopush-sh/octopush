## Octopush 0.4.230

This release also ships the changes of 0.4.229, whose build failed, so it was never published.

### Fixes

- **A sandboxed Codex stage's home keeps only Codex's own files** — Before each launch, a sandboxed Codex stage's own home is cleared down to what Codex writes there itself, so nothing an earlier stage left at its top level is read; a read-only or locked leftover is unlocked first. When a review stage would escalate onto Codex in a sandboxed mission, the launcher now shows an amber line asking for a Claude escalation model.
- **Mission Control's header reads in one voice** — Mission Control's counts and spend now set their words in sans and only the figures in mono, like the line under them. The connect panel's "Claude Code is installed" line does the same, with only its version in mono.
- **Sandboxed stages refuse write roots in credential folders** — A sandboxed stage no longer writes through a Claude Code folder that leads into `~/.ssh`, `~/.aws`, `~/.config/gh`, another app's cache, a toolchain folder, `~/Documents`, `/Applications` or `/opt/homebrew`. Each such folder must also sit in your home folder, your temp folder or on another disk, and the launch line names any it leaves out.
- **Sandboxed stages keep a ~/.claude linked into ~/.config** — A sandboxed stage now keeps its Claude Code state when `~/.claude` links to `~/.config/claude` or to dotfiles in iCloud Drive or Dropbox. It still refuses a link to `~/.ssh`, `~/.config` itself or `~/Library`, and now also one into another stage's cache or temp dir.
- **The secret guard checks pushes against the remote they go to** — A first push of a branch to origin now checks every commit origin doesn't have yet, even when the branch tracks another remote. A `git push origin …` typed in Talk is checked against origin too, not against the branch's upstream.
