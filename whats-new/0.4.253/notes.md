## Octopush 0.4.253

### Improvements

- **Know when a repo's Claude Code memory is too long to load** — The Direct launcher and Readiness now say when a repo's Claude Code memory (`MEMORY.md`) is past the 200 lines or 25 KB Claude Code loads, so an unattended crew isn't quietly working from part of it. **Open MEMORY.md** opens it in Review to trim; Octopush never edits it.

### Fixes

- **A budget park after a Stop asks for you again** — When a budget or the secret guard holds a crew's next stage just as you Stop or Pause it, you now get the "needs you" notice whether the crew runs inside the app or on its own after you quit. A crew that waited for your Claude plan no longer stops when the database is briefly busy as it starts again.
- **The keyboard reaches a binary file's card in Review** — In Review, a file with no lines to show, such as an image, now takes the keyboard focus itself, so **v**, **Space** and **o** work in a diff of only binaries. The line counts, the model review's file list and a run's file count also read names with accents or a screenshot's narrow space correctly.
- **Long errors scroll, and a card's words can be selected** — A Routine's outcome keeps `code=403` and a script's own message readable, and keeps a single very long line. An opened toast or result card scrolls its message, by keyboard too. In Mission Control, a double-click on a card's message selects a word instead of opening the card.
- **A stage that answered no longer halts on a late limit** — When Claude Code before 2.1.354 reported a usage limit after a stage had answered, it exited 1 and the stage halted, claiming its session couldn't be saved (disk full or quota?). The stage now finishes with its work, and its journal says Claude Code exited after its answer. In rarer cases such a late limit could also park the run until the plan window reset; it no longer does.
- **Crew stages read Claude Code's version more reliably** — A Claude Code CLI stage now reads the version its stream reports the way Octopush reads `claude --version`, so `v2.1.352` or `2.1.352 (Claude Code)` count. When the stream names no version it can read, the version Octopush checked before the stage started is used instead.
