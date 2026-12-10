## Octopush 0.4.183

### Fixes

- **Crew stages run on their workspace's ports** — Claude Code, Codex and API stages in a crew now get their workspace's `OCTOPUSH_PORT` and `OCTOPUSH_PORT_COUNT`, and are told to start servers there, so two crews running at once no longer fight over the same dev server port. On every kind of stage, a port your shell profile already exports is kept.
- **Fast-mode Opus 5.5 turns are priced at $8/$40** — Claude Code fast-mode turns on Opus 5.5 now cost $8/$40 per million tokens in Usage, twice the standard rate, with cache reads and writes doubled too. Before, they showed as **unpriced**; turns already recorded get the price too.
- **Mission Control's status marks match the rest of the app** — In Mission Control, a card waiting at a gate now shows the brass gate mark at the size it has everywhere else, with a tooltip, and a finished card shows a check icon instead of a typed tick.
- **Model tier pickers read like every other selector** — In Settings › Models › Model tiers, each tier's picker shows the model's name in plain text with a chevron, and an unmapped tier reads "Choose a model" instead of a code-styled "Select model". The Readiness card's "Checked just now" is plain text too.
- **Provider dots show whether a key is saved** — In Settings › Models, a provider's dot is green once its key is saved, grey without one and red only when its last key check failed; saving a new key clears the red. Hover a dot to read its state. Vendor colours are gone.
- **Run sessions say when a turn stopped or failed** — A Claude Code session in Run no longer reads as working after its turn ends on an API error or you stop it with Esc. It reads **stopped: rate limit** (or billing error, sign-in failed, server error) and counts as needing you, or **stopped by you**, which doesn't.
- **The Welcome tagline speaks in the label voice** — On the Welcome screen, "an atelier for agentic developers" under the wordmark is now set in sans, like the other labels there, instead of widely spaced mono caps.
