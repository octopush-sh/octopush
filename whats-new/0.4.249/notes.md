## Octopush 0.4.249

### Improvements

- **Number steppers look like the controls they are** — Number steppers, such as **Font size** in Settings › Editor, now sit on the same strong edge and 28px height as the choices beside them, and their minus and plus are icons with tooltips.

### Fixes

- **MCP stages wait their turn; journal notices show once** — An API stage with MCP servers no longer runs beside a writer unless every tool of those servers is marked read-only, since an MCP tool may change files. A stage's escalation notice is stored once, and a notice an older run stored twice shows once.
- **The evidence line sees edits made while a stage waits** — If you edit files while a stage waits at its gate or a question, the checks it ran before now read as run before the last edit, not as passing. Downloads and in-place edits count as edits too, and "`npm test` passes" and "41 passed" as claims. A pytest run that collects no test no longer reads as failed, and a run whose output can't show that a test ran reads as unknown.
- **A folder answers for the workspace that has it now** — When a workspace has the same folder as one you archived, its Run sessions, ports, test drawer and Review's git actions follow the live workspace and its mission.
- **A variable set after a key keeps its name** — In the list of what a repo's MCP servers run, a variable that a command sets right after a private key shows with its name.
- **Open in editor still finds Cursor after it became Grok Build** — When the `cursor` command is missing or links to an app that was renamed, Open in editor finds it inside Grok Build.app or Cursor.app and shows it by the app's name. A link to nothing no longer counts as an editor, and when an editor can't open, the error names the command and why.
