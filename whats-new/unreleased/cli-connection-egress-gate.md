---
title: A CLI connection says why it goes step by step
kind: improvement
area: app
highlight: false
---
Claude Code signed in with a token from `claude setup-token` (in `CLAUDE_CODE_OAUTH_TOKEN`) no longer shows **step by step**: Octopush can hold it to Anthropic's API through a gate of its own. Codex, and Claude Code signed in through the Keychain, keep the marker, and its tooltip now says why.
