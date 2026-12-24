## Octopush 0.4.237

### Fixes

- **Read, select and copy any error, whole** — An error in Routines, Mission Control, Direct, Readiness or a toast is no longer cut off for good: open it in place, select its text, or press **Copy** to take the whole message with what it is about, such as the routine, its repo and the time. A toast stays while you read it.
- **A commit message no longer asks** — In Talk, a commit message or a pull request's text that only names a protected folder, such as `~/.ssh`, no longer raises an approval card. The files those commands read, and what runs to write the message, still count.
- **Fewer cards for patterns, scripts and containers** — In Talk, a pattern or a script that starts with a `/` (`grep "/api" src`, `sed '/x/d' a.txt`) no longer raises an approval card, nor does a path inside a container (`docker run -w /app …`). The files beside them still count, and so do those a `sed` or `awk` script opens itself.
