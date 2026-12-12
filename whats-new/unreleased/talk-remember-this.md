---
title: Teach Talk a lasting rule from a conversation
kind: feature
area: app
highlight: true
scenario: default
steps:
  - open: mode/talk
    target: talk-turn-actions
    caption: Hover a message you sent to see its actions.
  - target: talk-turn-remember
    caption: Remember this drafts one rule from that exchange. Edit it, then keep it for this workspace or add it to the project's CLAUDE.md.
---
**Remember this** on a message you sent drafts a one-line rule from that exchange. Edit it, then
add it to this workspace's `CLAUDE.local.md`, which git is set to ignore, or the project's `CLAUDE.md`,
to commit when you want to share it. Talk follows it from the next turn, and Undo is offered for 12 seconds.
