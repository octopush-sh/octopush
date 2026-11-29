---
title: Start from a template that says how it ends
kind: feature
area: app
scenario: empty
steps:
  - target: genesis-templates
    caption: Four starting points. Each says how it will end, and one this Mac can't build says what it needs.
    action: none
  - target: genesis-begin
    caption: Choose one and set a crew on it. With nothing typed, the template's sample subject is used.
    action: none
---
Under the prompt, four templates (a landing page, a CLI tool, a REST API and a data script) start a project from a brief that says how the result will run. When the build ends, Octopush checks the project against that promise before it offers to open it, and says so plainly when the crew built something else.
