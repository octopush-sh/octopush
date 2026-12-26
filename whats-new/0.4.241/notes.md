## Octopush 0.4.241

### Improvements

- **Claude Code in a ship-nothing terminal gets the guard** — In a mission that ships nothing, `claude` typed in a terminal starts behind the guard crew stages get, and says so, or doesn't start and says why. The guard is a hook, so there, and only there, it runs even if your settings turn hooks off (`disableAllHooks`). A full path, an alias or wrapper to one, `npx`, or a fish that puts the real folder first isn't covered.
- **Ship nothing hides cargo, glab and podman sign-ins** — In a mission that ships nothing, cargo, glab and podman find no saved sign-in when they run outside Octopush's check, such as by full path: it stops a publish by accident. Run them by name, and a call the check allows uses your own. A terminal says so as it starts. For cargo, a provider your config sets for one registry still sends that registry's token.

### Fixes

- **Gateway crews on Claude Code 2.1.353 name a missing key** — Claude Code 2.1.353 no longer sends `ANTHROPIC_AUTH_TOKEN` as `x-api-key`, so some gateways answer 401. Readiness warns when nothing else sets that header, and a crew stage refused that way now halts on the cause instead of escalating.
- **Ship-nothing setup scripts refuse more unusual profiles** — In a mission that ships nothing, a setup script or test command no longer runs outside the barrier when your profile redefines `command`, aliases a publishing tool, or marks a git or askpass variable readonly. A `bash -l -c` it starts now finishes behind the barrier too.

### Maintenance

Load Settings once per test file so its first test can't time out on CI (#2052)
