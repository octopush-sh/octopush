---
title: Codex reviews can run tests again on Codex 0.174.0
kind: fix
area: app
---
On Codex 0.174.0 or newer, read-only Codex stages (reviews and verify) followed the approval
policy in your `~/.codex/config.toml`, so commands such as tests could be declined. They now always
run without approval prompts, still inside Codex's read-only sandbox.
