## Octopush 0.4.201

### Fixes

- **A handed-over brief never runs as a shell command** — If you typed a `$` command and then opened an agent's brief, Send now runs nothing and says why, so the brief can't become part of a shell script. Take the brief out and your command runs, then the brief comes back to the draft. Hand-off notifications are capped at three a minute, and a `/run` brief reaches the agent without a stray backslash.
- **Talk shows a tool call while the model writes it** — In Talk, a long `write_file` or command no longer sits on "Thinking…". The Player names the file or the start of the command as the model writes it, with the size so far, and shows elapsed time once a wait passes 10 seconds.
