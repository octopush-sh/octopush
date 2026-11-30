---
title: A First build never opens a keychain or password dialog
kind: fix
area: app
highlight: false
---
A First build's sandbox now names and closes every system service that can put a dialog in front of you, such as the "Keychain Not Found" panel a browser can raise, and proves it before each run: the boundary check lists **show a password or keychain dialog** with the other seven.
