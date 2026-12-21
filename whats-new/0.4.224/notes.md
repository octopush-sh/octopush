## Octopush 0.4.224

### Fixes

- **Private keys withheld when folded or cut by another key** — A findings report now withholds a private key cut on its line before another key, one whose value is folded early in its first line of key material, and one whose line below the header starts with an escape such as `\n` or `\"`.
- **A restarted terminal's cost is no longer counted twice** — When a terminal's shell starts again, output the old shell printed just before it is now ignored by the cost scanner, so its spend is never booked twice, and the new shell's costs are recorded even when its pane reopens while the shell is starting.
