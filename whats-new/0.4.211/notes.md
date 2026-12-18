## Octopush 0.4.211

### Fixes

- **Terminals keep updating after a terminal service reconnect** — If the app's connection to its terminal service dropped, open terminals stopped showing new output. Now they pick up again as soon as you use a terminal, with the newest output they missed, and without showing their history twice.
