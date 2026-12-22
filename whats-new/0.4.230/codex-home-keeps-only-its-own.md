---
title: A sandboxed Codex stage's home keeps only Codex's own files
kind: fix
area: app
highlight: false
---
Before each launch, a sandboxed Codex stage's own home is cleared down to what Codex writes there itself, so nothing an earlier stage left at its top level is read; a read-only or locked leftover is unlocked first. When a review stage would escalate onto Codex in a sandboxed mission, the launcher now shows an amber line asking for a Claude escalation model.
