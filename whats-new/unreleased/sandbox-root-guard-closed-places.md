---
title: Sandboxed stages refuse write roots in credential folders
kind: fix
area: app
---
A sandboxed stage no longer writes through a Claude Code folder that leads into `~/.ssh`, `~/.aws`, `~/.config/gh`, another app's cache, a toolchain folder, `~/Documents`, `/Applications` or `/opt/homebrew`. Each such folder must also sit in your home folder, your temp folder or on another disk, and the launch line names any it leaves out.
