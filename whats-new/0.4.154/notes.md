## Octopush 0.4.154

### Features

- **Ask first: each change in Talk waits for your OK** — Talk has a new permission mode. In **Ask first**, each change waits for your OK: a file change on an approval card that shows its diff, a command that may write, an MCP call that may change something. No earlier "don't ask again" skips a card there. The control sits in the composer bar, with **⌘⌥P** to switch modes while the composer has the focus.
- **The agent's processes, in view and in your hands** — Talk's live process panel now lists every process the agent keeps running in the workspace, marked as the agent's, with its conversation, uptime, port and status. Open its output, open its port in your browser, or stop it; when a mode switch stops some, the panel says so in one line.
- **Talk's agent can keep a dev server running** — In Talk, the agent can now start a dev server, a watcher or a long build in the background, read what it prints and stop it when done. Each one shows in the live process panel with its own Stop, gets the workspace's port, keeps running after a restart, and meets the same approvals as any command. Plan only starts none, and switching to Ask first or Plan only stops them.

### Improvements

- **Crews run in a workspace that ships nothing** — A Test a ticket workspace can now run a crew. Its API stages and Claude Code stages meet the same ship-nothing check as Talk's commands. Codex stages and the pull request, merge and release roles don't run there. Terminals that were already open restart behind the check, in the folder they were in, and package scripts under npm, pnpm and Yarn 1 are checked too.
- **A workspace that ships nothing guards its processes too** — In a Test a ticket workspace, a script that pushes or publishes through git, gh or a deploy tool on PATH is now refused too, and gets no publish tokens or saved git credentials. ssh, rsync, tunnels and deploy CLIs are refused as well. Git runs no hook, filter or other program its config names. A program that opens its own connection still isn't caught.

### Fixes

- **Chat lists keep the thread's 24-hour clock** — The ⌘⌥K conversation switcher and the Companion's chat list now write times in English on a 24-hour clock (`15:00`), the same as the thread, instead of the system's format (`03:00 PM`). Older chats show a short date such as `NOV 26`.
- **An Epiku project's backlog lists its stories** — Under a project that reads Epiku, the Companion's work context counted the open stories on the **Mine** pill but listed none of them. It now lists them, and an empty backlog says so.
- **Epiku stories stay in step with the project's choice** — Under a project that reads Epiku, changing its tracker, its Epiku project or the Epiku connection in Settings now reloads the backlog. The header shows the branch's story even with the Companion collapsed or the story done, **Continue** on an already-linked story opens the wizard, and the copy names stories instead of Jira tickets.
- **Review's hunk actions match Accept all** — In Review, the Why?, Reject, Accept and Revert buttons on each hunk now use the same mono caps as Accept all and mark viewed, so the same kind of action looks the same wherever it sits.
- **Talk asks before a command follows links to credentials** — An agent command that follows links while it walks a folder, such as `zip -r`, `tar -h` or `rg -L`, now asks first, with Deny leading, when a link in that folder leads to a place that holds credentials, such as your home folder. A folder too large to scan quickly asks too.
- **Talk retries too-long prompts on LM Studio and Mistral** — When LM Studio, Mistral or an older llama.cpp server refuses a Talk prompt as too long for the model, Talk now shortens earlier tool results and retries once, as it already did for other providers, instead of ending the turn.
