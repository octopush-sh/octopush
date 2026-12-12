## Octopush 0.4.189

### Features

- **Keep several grids in one workspace** — Run now keeps several grids per workspace. **Start a new grid** from a session's menu or the Show in pane picker, then fill it with ⌘D as usual. Clicking a tab shows its grid exactly as you left it, and both grids come back after a relaunch.

### Fixes

- **AI review works on Claude 5.5 models through a gateway** — Reaching Opus 5.5, Sonnet 5.5, Fable 5.1/5.2 or Mythos 5.1/5.2 through an OpenAI-compatible gateway no longer fails AI review with a 400. Those models get the result shape as a JSON schema instead of a forced tool call.
- **Every ⌘K row does what it says** — In ⌘K, picking a model now sets Talk's model, **Switch to** rows open your Run sessions, and **Set a budget…** opens Settings › Usage at Budgets. The Kill and Templates rows are gone, because nothing could act on them.
- **⌘D's pane picker hands the keyboard back to the tab** — When ⌘D opened Show in pane while another session's picker or menu had the keyboard, closing it left the keyboard nowhere. It now goes to the session's tab.
