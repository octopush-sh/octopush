## Octopush 0.4.186

### Improvements

- **A crew stopped by an expired Claude sign-in waits for you** — When a Team or Enterprise sign-in expires mid-run, Claude Code 2.1.340 stops the stage. Octopush now parks the crew at that stage with its spend and session kept, and Resume checks the sign-in first. Routines on Claude Code skip their fires until it passes.
- **Readiness recommends Codex 0.174.0 for review loops** — Readiness now recommends Codex 0.174.0, which keeps a read-only review stage read-only each time a review loop resumes it. Octopush already asks for a read-only sandbox on every resume; the update adds Codex's own guard behind it.

### Fixes

- **Crews wait out an API outage when you set the watchdog** — With `CLAUDE_CODE_RETRY_WATCHDOG` on, in your environment or a Claude Code settings file, a Claude Code stage now waits out the retry delay Claude Code reports, up to the stage's 60-minute cap, instead of timing out after about 10 minutes. The journal notes each long wait as it starts.
- **Usage reads your organization's newer Claude Code rates** — When your organization's managed Claude Code settings price cache writes with the newer 5-minute and 1-hour keys, Settings › Usage no longer drops that model's rates. Its tooltip shows both, and long-prompt rates for Haiku 5.5 are noted.
