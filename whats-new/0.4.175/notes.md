## Octopush 0.4.175

### Features

- **Reviews follow REVIEW.md from your default branch** — Review's AI pass and crews' code and security review stages now follow the **REVIEW.md** at the root of your default branch, never a workspace's edited copy. Each review names the commit it followed. Turn it off per project in Settings › Projects.
- **Stop one sub-agent while the rest of the crew goes on** — Each running sub-agent in a Talk crew now has its own Stop (⌘. on its row). The others keep going, the stopped one keeps its partial findings and its spend on the ledger, and the director is told you stopped it so it doesn't start the same task again without asking.

### Improvements

- **Uncompressed replies for proxies that cut them** — An Anthropic gateway in Settings › Models, or Anthropic with its own base URL, can now ask Claude Code for uncompressed replies, so crew stages and Run sessions behind such a proxy stop failing mid-reply. It needs Claude Code 2.1.331 or newer, and the run journal says when a stage asked.

### Fixes

- **A finished stage whose output was lost says so** — Before Claude Code 2.1.333, a stage could finish and lose its last output, and the run read it as a crash. It now halts with "Claude Code finished, but its last output was lost": the changes are in the workspace, so accept them or re-run. Readiness recommends the update.
- **Settings › Models no longer asks for a key it has** — Once a provider has a saved key, Settings › Models stops offering an empty key field for it at the top of the pane. While nothing is set up, the connect rows sit in a card under **Connect a model**, like the pane's other sections.
- **Review shows a card for every changed file** — Review's diff now has one card per changed file. A changed file the diff has no lines for (past the 1 MB limit, or a whitespace-only change while whitespace is ignored) used to have no card at all; now it gets a quiet card that says why, with **Open the file**. A new folder the diff doesn't list file by file gets one too, with no button. The Companion's section title now follows its verdict.
- **Settings shows which pane you are on, on every tab** — The current row in the Settings nav now stands out as clearly on General and Editor as it does further down. The nav column no longer sits under the room's warm wash.
