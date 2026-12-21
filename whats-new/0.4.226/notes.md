## Octopush 0.4.226

### Fixes

- **Projects in ~/.octopush/projects aren't credentials** — Talk no longer treats a workspace in `~/.octopush/projects` as a credentials location, so its commands run without a "Possible credentials" card, in **Edit freely** too. Octopush's settings, keys and logs in `~/.octopush` still ask, even through a link in the project.
