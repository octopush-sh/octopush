---
title: Connect a model in one click, no account
kind: feature
area: app
scenario: empty
steps:
  - target: connect-panel
    caption: Octopush first looks at what is on this Mac. No account, and nothing it finds leaves the Mac.
    action: none
  - target: connect-claude-code
    caption: Claude Code is installed. One click checks its sign-in and connects it.
    action: none
  - target: connect-other
    caption: Ollama, DeepSeek and your own OpenAI-compatible server are folded here.
    action: none
  - target: connect-provenance
    caption: This line says exactly how each one was found.
    action: none
---
The welcome screen now finds what this Mac already has. With Claude Code or Codex signed in, **Use Claude Code** or **Use Codex** connects it in one click; a key set in your shell connects with **Use that key**, or you can paste one. A pasted key is checked with the provider before it is saved, and Settings › Models offers the same rows.
