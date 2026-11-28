---
title: The agent's processes, in view and in your hands
kind: feature
area: app
scenario: talk-background
steps:
  - open: mode/talk
    target: talk-process-row
    caption: Each process the agent keeps running has a row, with its conversation, uptime and status.
  - target: talk-process-port
    caption: A dev server's port opens in your browser.
  - target: talk-process-output
    caption: What it printed opens in the same terminal view as your own commands.
    action: click
  - target: talk-process-stop
    caption: Stop ends it, with everything it started.
---
Talk's live process panel now lists every process the agent keeps running in the workspace, marked as the agent's, with its conversation, uptime, port and status. Open its output, open its port in your browser, or stop it; when a mode switch stops some, the panel says so in one line.
