## Octopush 0.4.195

### Features

- **Open what a workspace serves** — While a dev server, a Talk background process or a crew stage runs, the mission card's **Ports** row lists the ports the workspace serves, and a click opens one in your browser. A port outside the workspace's block gets a warning before it collides with another workspace. ⌘K and a server's pane label offer the same ports.
- **See what Octopush's servers hold for you** — With run-history or library sync on, Settings › Account › Sync now says what Octopush's servers hold for your account: runs, how many with details, your custom pipelines and roles, and the newest run's date. It reads their own count and uploads nothing. A sign-in error now reads as a sentence.

### Fixes

- **Library sync says why it refused an inconsistent item** — If the sync service refuses a pipeline or role because it had no content, or because its saved name didn't match its contents, Settings › Account › Sync now says so instead of the generic "refused by the sync service".
- **A Routine's setup script gets its workspace's ports** — A Routine's setup script now runs with its new workspace's `OCTOPUSH_PORT`, `OCTOPUSH_PORT_COUNT` and `CONDUCTOR_PORT`, as terminals and crew stages do, so a setup script that starts a server can use its own workspace's ports instead of a shared default. A value your environment already sets is kept.
