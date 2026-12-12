## Octopush 0.4.192

### Fixes

- **Run history sync counts only the runs it stored** — A large run history now uploads in several smaller requests instead of failing as a whole. Settings › Sync and the first-sync message count only the runs your account stored, and Settings › Sync says when runs weren't synced and why, including when your account is at its run limit.
