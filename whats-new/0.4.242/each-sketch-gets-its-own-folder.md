---
title: Each idea you think through gets its own folder
kind: improvement
area: app
highlight: true
scenario: first-build
steps:
  - target: genesis-sketch
    caption: Think it through talks an idea over with one model before anything is built.
    action: click
  - target: genesis-prompt
    caption: Say what you have in mind. Nothing is made while you type.
    action: type
    text: A habit tracker that shows my week at a glance
  - target: genesis-project-name
    caption: The idea's own folder in ~/Octopush. Change the name if you like.
    action: none
---
**Think it through** now makes a git project in `~/Octopush` for each idea, so the next one never starts on top of the last one's files, and what Talk runs there can write only inside that folder. **Make it a project** then keeps it right there under the name you give it, files, history and conversation included. Your old Sketchbook can become one too, whole, where it is.
