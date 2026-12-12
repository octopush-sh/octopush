## Octopush 0.4.191

### Features

- **Approve a repo's hooks once, and hear when they change** — The note on a repo's committed hooks and MCP servers now has **Run with these**. Once approved, it shrinks to one quiet line. If the files change, it warns you and asks again. Routines and Readiness show the projects you haven't approved. Nothing waits on it: **Begin the run** always works.
- **A waiting mission can start from the other's branch** — In **Start after…**, turn on **Start from its branch** and the waiting mission begins where the other one ended. It only fast-forwards: a mission with uncommitted changes or commits of its own stays as it is, and the toast says why. Its **Base** then names the branch and commit it started from.
- **Teach Talk a lasting rule from a conversation** — **Remember this** on a message you sent drafts a one-line rule from that exchange. Edit it, then add it to this workspace's `CLAUDE.local.md`, which git is set to ignore, or the project's `CLAUDE.md`, to commit when you want to share it. Talk follows it from the next turn, and Undo is offered for 12 seconds.

### Improvements

- **A ship-nothing mission can't push or open a PR from Review** — In a mission that ships nothing, Review's **Push** and the pull request composer are off, and Octopush refuses to push or open a pull request from it. The test drawer now runs like a terminal of the workspace: on its own ports, and behind the mission's process barrier.

### Fixes

- **History no longer shows an unknown stage cost as $0.00** — In a synced run's story, a stage whose cost never reached your account now reads "unpriced", and its tooltip says why, instead of showing a real-looking $0.00.
