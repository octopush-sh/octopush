---
title: A stage names the skill whose prompt couldn't build
kind: fix
area: app
---
Since Claude Code 2.1.346, a stage whose brief names a skill or command that can't build its prompt (its shell command failed) stops before any turn. The halt now names the skill and says to fix it in `.claude/skills`, and the crew no longer retries it or moves it to a stronger model.
