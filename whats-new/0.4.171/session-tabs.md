---
title: Run's sessions are tabs; the rail's selection is cleaner
kind: improvement
area: app
highlight: true
scenario: run-four-sessions
steps:
  - open: mode/run
    target: run-session-line
    caption: Each session is one tab now, its icon, its name and a dot for its state. The name no longer repeats under it.
    action: none
  - target: run-open-beside
    caption: The chevron opens the session's menu, with Rename, Open beside and Close. A right-click or ⇧F10 opens it too.
    action: click
  - target: run-new-session
    caption: One + opens a new session. Double-click a tab to rename it; a middle-click closes it.
    action: none
---
Each Run session is one tab: its icon, its name and a dot for its state, with a chevron for **Rename**, **Open beside** and **Close**. The line under the tabs and the window bar's **New session** are gone. In the rail, a group's missions are shown by their indent alone, and the selected mission is a raised card with its brass mark inside it.
