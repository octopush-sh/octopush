## Octopush 0.4.242

### Improvements

- **See when a stage leaves its effort to Claude Code** — Claude Code 2.1.354 starts Opus and Sonnet 5.6 at medium unless you chose a level. A Claude Code stage with none of its own now says so, and **Pin medium** saves medium on that stage only (in a built-in crew, on your own copy of it). On a new install, the built-in crews run their Claude Code stages at high to build and review, at medium otherwise; high can cost more than Claude Code's own default.
- **Each idea you think through gets its own folder** — **Think it through** now makes a git project in `~/Octopush` for each idea, so the next one never starts on top of the last one's files, and what Talk runs there can write only inside that folder. **Make it a project** then keeps it right there under the name you give it, files, history and conversation included. Your old Sketchbook can become one too, whole, where it is.

### Fixes

- **Claude stages wait for their background subagents** — A Claude Code stage that leaves a subagent or workflow running in the background now waits for its results, up to 10.5 minutes after each answer, instead of stopping after 30 seconds. The hand-off keeps every answer in order, and a review's PASS from before those results doesn't count alone. **Stop** during the wait keeps the answer and its cost.
- **Launcher changes to a crew keep its MCP servers** — Taking a crew suggestion or a model switch on the Direct launcher no longer drops the MCP servers chosen on the crew's API stages. A copy of a built-in crew also keeps its **Resume after a plan limit** choice.
