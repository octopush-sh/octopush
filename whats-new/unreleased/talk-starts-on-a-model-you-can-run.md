---
title: Talk starts on a model you can run
kind: fix
area: app
steps:
  - open: mode/talk
    target: talk-model
    caption: Talk starts on a model of a provider you've connected, and shows it here before you send.
  - target: talk-connect
    caption: With nothing Talk can run on, this line says what to connect instead of trying.
---
With only an OpenAI, DeepSeek or Ollama connection, Talk and **Think it through** no longer start on a Claude model you have no key for: they start on your last pick, or a sensible default of a provider you've connected. A conversation keeps the model it ran on while that model can still run. With nothing connected, Talk says what to connect.
