## Octopush 0.4.228

### Fixes

- **Talk follows a cd however a command writes it** — Talk's command check now follows a `cd` written as `command cd`, `builtin cd`, `{ cd; }`, `if cd; then …` or `! cd`, so a relative read of `.ssh` or `.aws` after it asks first, with Deny leading. After `eval`, `source` or a function call, relative paths are still checked from the last folder Talk knows, and for the rest of the command any that names credentials asks too.
- **Talk reads $PWD and pwd before judging a command's paths** — Talk's command check now reads `$PWD`, `$(pwd)`, `` `pwd` `` and `~+` as the folder the command runs in, so a path built from them that reaches your credentials asks first. It also checks `..` paths in `python3 -c`, `node -e`, `ruby -e` or `perl -e` code and in input an interpreter reads.
