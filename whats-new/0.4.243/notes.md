## Octopush 0.4.243

### Improvements

- **A sketch tells you when it is becoming a project** — When a Talk turn leaves a project file in a sketch, such as a `package.json` or an `index.html`, **Make it a project** moves to the top of the Companion. It comes up once per sketch, and **Not now** sends it back to the foot for good.
- **Synced runs leave this Mac without their secrets** — With run-history sync on, Octopush now replaces the keys, tokens and passwords its Secret guard recognises in a run before it uploads it: in the brief you typed, and in its journals, artifacts and diffs. Your copy on this Mac stays as it was, and Settings › Account › Sync says how many were withheld.

### Fixes

- **A warning before Opus 4.5 retires on Jan 22** — Opus 4.5 retires on the Claude API on Jan 22, 2027. The Direct launcher, Readiness and Settings › Routines now warn about a crew or Routine on it from 30 days before, and **Switch to Opus 5.6** moves the crew after you confirm. Opus 4.5 on Bedrock or Vertex keeps that platform's own schedule.
- **Repo hooks your own settings turn off need no approval** — With `disableAllHooks` or `disableSkillShellExecution` on in your Claude Code settings (2.1.353 or later), crews and Routines no longer ask you to approve the repo hooks or skill shell commands they turn off, and a run that starts that way keeps them off to its end. If they would run again, in a mission that ships nothing for example, Octopush asks first.
- **No stray bash line at the top of a command's output** — On macOS, a Talk command's output could now and then begin with "bash: child setpgid … Operation not permitted", a harmless line from bash itself that the agent read as the command's. It is left out now; a command that prints the same words keeps them.
