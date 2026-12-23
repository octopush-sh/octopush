## Octopush 0.4.227

### Fixes

- **bash, sh and dash terminals survive more profiles** — In a mission that ships nothing, an sh or dash terminal whose profile marks `ENV` read-only no longer crashes or, on macOS, leaves the terminal outside the barrier, and a profile or `ENV` file under `set -e` that ends on a non-zero status no longer closes a bash, sh or dash terminal. A profile that defaults `ENV` keeps the barrier's file, so the file it names isn't read.
- **Review's git holds the barrier in ship-nothing missions** — In a mission that ships nothing, Review's Commit, Amend, Continue, Abort, Fetch, Pull, branch switch and cherry-pick now run behind the process barrier, so no git hook runs and nothing is pushed. Agents there can't set `core.hooksPath` or `core.fsmonitor` either.
- **The test drawer holds the barrier under bash and sh** — In a mission that ships nothing, Review's test drawer now finds the barrier's `git` and the other checked programs under bash, sh and dash too, even after a profile (or macOS's `path_helper`) puts the system's folders first.

### Maintenance

Wait for the shell's own environment in the barrier nonce test (#1861)
