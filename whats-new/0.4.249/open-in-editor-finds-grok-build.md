---
title: Open in editor still finds Cursor after it became Grok Build
kind: fix
area: app
highlight: false
steps:
  - open: settings/editor
    target: settings-editor-command
    caption: Grok Build shows here once found, even when the cursor command links to nothing.
    action: none
---
When the `cursor` command is missing or links to an app that was renamed, Open in editor finds it
inside Grok Build.app or Cursor.app and shows it by the app's name. A link to nothing no longer
counts as an editor, and when an editor can't open, the error names the command and why.
