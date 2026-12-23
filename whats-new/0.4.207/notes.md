## Octopush 0.4.207

### Fixes

- **A terminal outside the barrier restarts once, with a note** — In a mission that ships nothing, a terminal whose shell turns out to have started outside the process barrier is restarted behind it once, and its pane says so. A setup terminal Octopush started behind the barrier is left to finish its script first, so the restart doesn't cut that setup short.
