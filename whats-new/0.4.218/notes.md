## Octopush 0.4.218

### Improvements

- **Ship nothing says what holds in each terminal** — A mission that ships nothing now says exactly what its barrier holds. A Run terminal whose shell isn't zsh gets one line naming its shell and what its startup files can undo, and the mission's help and the header's tooltip say the same.

### Fixes

- **Epiku hand-off pick-ups read the token's answer exactly** — Only Epiku's own refusal now marks a token as read-only, so a proxy's 403 no longer shows "this token can only read", and saving a new token clears that line. A rejected token stops after one request, and **Issue tracking** says which hand-offs still count toward your limit in Epiku.
- **Restored terminals no longer type stray characters** — After Octopush reopens, a terminal whose earlier output came from tmux or ssh no longer fills its prompt with characters such as `11;rgb:…` or `276;0c`: the terminal's answers to questions those programs asked long ago, which Enter ran as a command. Only a terminal service left running from before v0.4.88 can still show them, for a terminal with little output; restarting your Mac replaces it.
