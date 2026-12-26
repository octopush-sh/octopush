## Octopush 0.4.244

### Fixes

- **Routines read skills linked from a git clone** — A Routine no longer refuses a repo whose `.claude/skills` or `.claude/commands` links to a folder that is a git clone; a link into a `.git` folder is still refused. In the launcher, a long repo command opens to its whole text, and one too big to show names the file to read before you approve it.
- **Crew stages keep their notes through escalations and re-runs** — A stage that escalates after a Resume now gives the stronger model the review's findings, and a Re-run of a halted stage keeps the notes it was given, including a review's findings after a Resume, ready to edit. A Resume after an attempt that never started keeps the last real budget baseline, context reading and answers.
- **Sandboxed stages trust fewer folders in your home** — A sandboxed stage now skips these and says what to do: one folder of `~/.claude`'s state linked on its own to a plain home folder (a `dotfiles` folder works, at any depth); Claude Code's folder, its state or `$TMPDIR` in `~/.cache`, chezmoi's source, a Git folder, or a shell, editor or npm folder; a `CLAUDE_CONFIG_DIR` linked outside home; a `$TMPDIR` in `~/.claude` or directly in a cloud drive.
- **A nested bash meets the barrier's gh and npm** — In a mission that ships nothing, a `bash -c` that a setup script, a test command or a terminal starts now drops every alias of your `BASH_ENV` file, and its functions named for tools the barrier checks, such as `gh` and `npm`, also under `bash -u`. A `bash -l -c` drops your profile's too, unless the profile exports its own `BASH_ENV`.

### Maintenance

Epiku lane: protect the sign-in and credential files added since #2073 (#2090)
