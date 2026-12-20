## Octopush 0.4.219

### Fixes

- **A restarted terminal's first costs are counted** — When a terminal starts a new shell under the same tab, for example after the ship-nothing barrier restarts it, the Claude Code cost it prints early on now reaches the Usage ledger. Before, the ledger skipped that output until the new shell had printed as much as the old one.
- **Terminal costs count once after Octopush reopens** — Reopening Octopush no longer counts a terminal's earlier cost summaries a second time in Usage, or stops reading that terminal's costs. A cost a terminal printed while Octopush was closed is counted once, except one printed before its first reopen after this update or after its shell restarted. A terminal this already affected resumes with its next output.
