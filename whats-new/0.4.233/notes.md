## Octopush 0.4.233

### Improvements

- **Opus 5.6 and Sonnet 5.6 are priced and ready to pick** — Opus 5.6 ($4/$20 per million tokens) and Sonnet 5.6 ($2/$10) are in the Anthropic model list, and Claude Code runs on them now count toward cost and savings. If your own gateway lists `claude-opus-5-6` or `claude-sonnet-5-6`, Octopush's Anthropic connection now takes its calls while it's on; the gateway's row in Settings › Models sends them back. Your crews, helpers and defaults stay as they are.

### Fixes

- **Fewer needless push questions, and more pushes checked** — Pushing your current branch through a variable set in the same command no longer asks about other missions' branches. The secret guard also reads the commands inside a substitution, so a push whose output an agent keeps is checked like any other.
- **Long runs on recent Claude models keep going** — When Talk, an API stage or a sub-agent shortens older tool output to fit a model's context window, Claude 5.5 and later, and Fable and Mythos 5.1 and later, could answer with an error. Octopush now also leaves out the reasoning written after that output. API stages and sub-agents shorten back to half the window at once, so it happens less often.
- **A stage names the skill whose prompt couldn't build** — Since Claude Code 2.1.346, a stage whose brief names a skill or command that can't build its prompt (its shell command failed) stops before any turn. The halt now names the skill and says to fix it in `.claude/skills`, and the crew no longer retries it or moves it to a stronger model.
