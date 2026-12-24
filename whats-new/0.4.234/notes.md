## Octopush 0.4.234

### Features

- **Stacked missions review and ship only their own layer** — A mission that started from another mission's branch now reviews, sizes and opens its pull request against that branch until its PR merges, so you never re-read work you already approved. Once it merges, **Retarget to main** on the PR chip moves the PR's base.
- **Let sibling stages of a crew write at the same time** — Turn on **Side by side** on a stage in the crew builder and it can run while another one writes, unless either commits or ships or both run on Codex. By turning it on you promise that their files don't clash: Octopush doesn't check it yet. They share one worktree, so Discard isn't offered on a stage while another's work would go with it.

### Improvements

- **Opus 4.1 retiring on Bedrock and Vertex, flagged per stage** — Crews, Routines and Readiness now read Bedrock and Vertex model ids. Opus 4.1 retires on Bedrock on Jan 8, 2027 and was retired on Vertex on Sep 14, 2026: a stage on it says so, Begin waits once the date has passed, and a stage that failed on it says why. Octopush never moves a stage to another provider.
- **Readiness recommends Codex 0.179.0 for read-only stages** — Readiness now recommends Codex 0.179.0. Before it, a read-only Codex stage, such as a review, could write through a symlinked folder in its worktree, like a linked dependency folder. The row shows only when a crew or Routine has a Codex stage.
- **Give a Routine's condition up to 10 minutes** — A Routine's **Fire only if…** command can now run for up to 10 minutes: set its time limit in the Routine's form (30 seconds if you leave it empty). A Routine also fires one at a time: while a fire is still going, the next one is skipped and says why.
- **Sandboxed stages can reach their workspace's ports** — With Claude Code's own Bash sandbox turned on, a crew stage can now connect to its workspace's ports, so its tests reach the dev server that workspace serves. It can't reach any other workspace's. This needs Claude Code 2.1.352 or newer; on an older one, the stage's journal says so.

### Fixes

- **Know when crews skip your ~/.claude instructions** — Claude Code 2.1.347 stopped loading `~/.claude/CLAUDE.md` and `~/.claude/rules/` when `CLAUDE_CONFIG_DIR` is set. Readiness, the Direct launcher and each Claude Code stage's journal now say when your crews skip them, and how to bring them back.
- **Codex stages keep up with Codex 0.180** — On Codex 0.180.0 or newer, a Codex stage now passes its reasoning effort with `--effort`, the way Codex asks, instead of a setting Codex warns is deprecated. When Codex isn't signed in, the stage says so and names `codex login`, instead of a bare "codex exited with an error", and it no longer retries on a stronger model that would hit the same sign-in wall.
- **A restored terminal keeps its process barrier proof** — After you reopened Octopush on a busy Mac, a terminal of a mission that ships nothing could say its process barrier wasn't proven although its shell had already reported. Octopush now keeps that report until it can check it.
- **The Sketchbook no longer asks for every command** — **Think it through** opens the Sketchbook, which Talk took for a credentials folder: nearly every command stopped on a card. It is ordinary work now, its missions too, while Octopush's settings, keys and logs beside it still ask. A command's row in Talk also leaves out the `cd` to its own workspace, so you see what ran.
- **Stop ends a stage for good, in detached runs too** — Stopping a stage that escalates on failure used to start it again on the stronger model. Now Stop ends it, and nothing starts until you decide: no retry, no loop-back, no next stage, no resume after a Claude plan limit. Stop and Pause also work in a detached run, where they used to hang it.
- **The command check follows more of what a shell runs** — In Talk, the check that asks before a command leaves the workspace now reads a long commit message as one text and everything after it. When a `cd` may have failed or not run, it judges a path from where the shell stood before it too. It also reads what a shell gets on its input when another program starts that shell, and asks about a command that leaves a quote open.
- **Files the agent writes in Talk arrive intact** — On macOS, a long file the agent wrote from Talk's shell could come out with its text shuffled. Commands now reach the shell byte for byte, or don't run and say why. A command of several lines gives one result, for all of it, and Stop ends all of it.
