## Octopush 0.4.204

### Improvements

- **Room to read a draft before you send it** — Talk's draft now grows with what you write, and its top edge sets the height you want. **Expand the draft** (⌘⌥E) opens it in a larger editor. A brief from **Test this ticket** or a hand-off opens from its first line, so you read it before sending.

### Fixes

- **Ship-nothing terminals no longer restart in a loop** — A terminal in a workspace whose mission ships nothing, such as one opened with **Test this ticket**, no longer restarts behind the process barrier over and over. Octopush trusts the shell it put behind the barrier, and restarts a terminal at most once each time the mission comes to ship nothing.
