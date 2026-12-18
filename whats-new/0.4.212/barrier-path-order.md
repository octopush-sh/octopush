---
title: A terminal's PATH must start with the barrier's shims
kind: fix
area: app
---
In a mission that ships nothing, a terminal whose shell was replaced with a PATH that puts another
folder ahead of the barrier's shims is now restarted behind the barrier once. A setup terminal is
restarted at most once as well, only if its shell reads as outside, and then its setup script
stops and isn't run again.
