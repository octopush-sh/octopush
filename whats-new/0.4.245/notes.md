## Octopush 0.4.245

### Improvements

- **Accept all stands out in Review** — In Review, **Accept all** is now drawn as the one ink button in the toolbar. It ends the review, so it no longer looks the same as the Accept on a single hunk.

### Fixes

- **Stages refused by Opus 5.6 or Sonnet 5.6 name the fix** — A crew stage the API refuses because Opus 5.6 requires 30-day data retention, or because Sonnet 5.6 refuses the thinking override in `CLAUDE_CODE_EXTRA_BODY`, now halts on that rule with its two fixes instead of escalating. Readiness warns while such an override is set.
