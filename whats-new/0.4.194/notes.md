## Octopush 0.4.194

### Fixes

- **Sync trims runs with many stages in one pass** — A run with hundreds of stages is now trimmed to the sync size limit in one pass, instead of being measured again after every stage, so it no longer holds up other work after launch. In Settings › Account, a failed sync attempt and a failed sync change read as sentences, with times and HTTP statuses set as data.
