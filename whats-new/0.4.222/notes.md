## Octopush 0.4.222

### Improvements

- **Ship-nothing terminals say when the barrier isn't held** — In a mission that ships nothing, a zsh terminal now reports what its startup files left, and the pane says when the barrier isn't held there, can't be proven (a bash terminal, for now), or its shell was replaced. It only says so: the terminal is never restarted for it.

### Fixes

- **Private keys withheld after an example key on a line** — A findings report now withholds a private key that follows an example key on the same line, as `docker inspect` prints variables, and one whose line breaks are written `&#0010;` or `&#x00A;`, or whose `/` PHP's JSON writes as `\/`.
