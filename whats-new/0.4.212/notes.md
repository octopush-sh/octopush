## Octopush 0.4.212

### Fixes

- **A terminal's PATH must start with the barrier's shims** — In a mission that ships nothing, a terminal whose shell was replaced with a PATH that puts another folder ahead of the barrier's shims is now restarted behind the barrier once. A setup terminal is restarted at most once as well, only if its shell reads as outside, and then its setup script stops and isn't run again.
- **Terminals recover more cleanly from a lost connection** — After the connection to the terminal service comes back, a pane no longer gets stray characters at its prompt, and a pane whose shell exited meanwhile now shows that it ended. A terminal you open again no longer shows its newest output twice.
