---
title: You're told when the sandbox couldn't start
kind: fix
area: app
---
When macOS refuses to start a mission's sandbox, Octopush now says so, with the reason and that nothing ran, instead of showing it as a failed command. A test it kept from starting no longer counts as a failed one. A crew's stage is checked before it begins, and it no longer moves to a stronger model for this.
