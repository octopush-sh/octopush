## Octopush 0.4.238

### Features

- **See images and other binaries in Review** — Review used to show an image or any other binary as "0 hunks". Its card now shows the old and the new image side by side or as a swipe, and opens them at the window's size, and one line for every other kind of file. The editor opens images too.
- **Side by side stages that changed the same file say so** — When two stages of a crew that ran side by side changed the same file, the run now names the file and both stages, and nothing ships until you look. The crew builder says which branches will wait for each other and why, and one click runs them side by side when their files don't clash. What a command changed can't be told, and the run says that too.

### Fixes

- **A message in a variable no longer asks** — In Talk, a commit message or a pull request's text kept in a variable, or given on the command's input (`git commit -F -`), no longer raises an approval card for a protected folder it only names. What git runs itself, such as an editor or an alias, is now checked like any other command.
