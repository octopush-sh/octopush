## Octopush 0.4.157

### Features

- **Connect a model in one click, no account** — The welcome screen now finds what this Mac already has. With Claude Code or Codex signed in, **Use Claude Code** or **Use Codex** connects it in one click; a key set in your shell connects with **Use that key**, or you can paste one. A pasted key is checked with the provider before it is saved, and Settings › Models offers the same rows.
- **Connect Ollama or your own server on the welcome screen** — Under **Other providers**, Ollama offers only the models that take tools, and says plainly when it can't tell. An OpenAI-compatible server connects from its base URL, key and model; its cost reads unpriced, never free, until you set its prices. With Codex or an OpenAI key, each stage takes the model Settings › Models sets for its tier, else the tier's default; on Codex, one the Codex CLI lists.
- **A first build that runs on its own, on a promise** — On a new project from a prompt or a template, **Set a crew on it** now starts a first build that runs with no stop until its last stage, under the budget you set beside it, inside a sandbox Octopush proves before the crew starts. With a CLI sign-in the crew builds step by step, and the block offers to add an API key instead.
- **Open what a workspace builds** — **Open it**, in Run's Companion or ⌘K, finds how to see what a workspace builds: a static page, a dev server on the workspace's port, a CLI with `--help`, or the tests. It shows the exact command and why, runs it only on your yes, and can keep the choice in `.octopush/run.json`. A command it can't follow end to end asks every time, and it asks again if the project changed since you looked.
- **Start from a template that says how it ends** — Under the prompt, four templates (a landing page, a CLI tool, a REST API and a data script) start a project from a brief that says how the result will run. When the build ends, Octopush checks the project against that promise before it offers to open it, and says so plainly when the crew built something else.
- **A build ends with something you can open** — When a Direct run, a Talk turn that changed files or a Run session ends, a result card offers the one way to look at what was built. A static page shows in a small window with scripts off, a recipe you kept runs on one click, and anything else opens **Open it** first. In Direct it also shows what the run cost, where it ran and the crew's own notes.

### Improvements

- **The result window never shows a page that moves on its own** — A page that asks to open another page by itself (a meta refresh) or to connect somewhere ahead of time (a preconnect or prefetch link) is no longer shown in the result card's window. The window says why and offers **Open it in your browser**. The app also refuses to frame anything but a page served from this Mac's loopback.

### Fixes

- **A built-in model's calls stay with its provider** — A model you added under the id of one Octopush ships, such as `gpt-4o` on a gateway, no longer takes that provider's calls or price by accident. Settings › Models marks such an entry, lets you send its calls to your gateway on purpose, and won't add a new one.
