---
title: Approving repo hooks at a halt lets the stage go on
kind: fix
area: app
---
When a stage stops on repo hooks its run began with off, **Run with these** now approves exactly what that stage needs, so the re-run starts. When the repo's config can't be read, the halt no longer offers the button: its reason says what to fix.
