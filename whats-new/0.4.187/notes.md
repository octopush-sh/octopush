## Octopush 0.4.187

### Features

- **Review shows which crew stage changed each file** — In Review, each file card now names the crew stage that last changed it, with its model and loop, or says it was changed outside the crew. The Companion's **Changed by** chips show one stage's files at a time.

### Improvements

- **With four panes full, ⌘D asks which pane to use** — With four panes full, a pick in ⌘D's switcher (or ⌥⏎ in ⌘⌥K) now asks which pane it takes, with the focused pane preselected. The session it replaces keeps running. ⌘⌥← and ⌘⌥→ on an empty seat show each session on its own and leave the seat empty.

### Fixes

- **A stage with an unsaved transcript restarts on loop-back** — When Claude Code warns that it couldn't save a stage's transcript, the stage stays done and the journal says why. A review loop-back then starts it fresh with a hand-off instead of a resume that would fail. Readiness also recommends Claude Code 2.1.340 for crew stages that are stopped and resumed.
- **The find bar follows Reduce transparency too** — With Reduce transparency on in System Settings › Accessibility › Display, the editor's find bar is now opaque and no longer blurs the text behind it, like the backdrop behind sheets.
- **See which repo skills Claude Code stages won't load** — Claude Code 2.1.340 and newer skip a project's skill, command or agent whose frontmatter is over 64 KB. The Direct launcher now lists those files by path, and the `/` skill menu notes it under such a skill, which Talk still loads.
- **Claude Code stages run at your organization's effort** — When your organization locks or caps Claude Code's effort in its managed settings, a Claude Code stage now runs at, shows and records that level, so cost estimates read from the right runs. The Stage inspector says "Effort set by your organization" and disables the control while it's locked.
- **Export provenance after a stash or new branch** — **Export provenance** is offered again when a stage commits and then stashes, resets or starts a branch on that same commit. A rebase by an older git that only moved to an existing commit no longer counts as one the run made.
