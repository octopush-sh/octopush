---
title: Connect Ollama or your own server on the welcome screen
kind: feature
area: app
scenario: empty
steps:
  - target: connect-other
    caption: Other providers holds Ollama, DeepSeek and your own OpenAI-compatible server.
    action: click
  - target: connect-ollama
    caption: Only Ollama models that take tools are offered, and the row says when Ollama didn't say.
    action: none
  - target: connect-compatible
    caption: Add your own server by its base URL, key and model. A key goes only over https, or to this Mac.
    action: click
---
Under **Other providers**, Ollama offers only the models that take tools, and says plainly when it can't tell. An OpenAI-compatible server connects from its base URL, key and model; its cost reads unpriced, never free, until you set its prices. With Codex or an OpenAI key, each stage takes the model Settings › Models sets for its tier, else the tier's default; on Codex, one the Codex CLI lists.
