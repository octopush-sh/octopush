## Octopush 0.4.190

### Features

- **Review, Spike and Perf missions can run the code** — Review, Spike and Perf missions can now run the code. Set **Git** to **Runs locally, ships nothing** in the new-mission wizard and you get a throwaway checkout with the same refusals Test a ticket has. Started from a pull request, the review runs the PR's head. Probe is now called **Spike**.

### Improvements

- **Choose whether a crew resumes after a plan limit** — A crew stopped by your Claude plan's limit still resumes on its own when the window resets, and now you can turn that off. Use **Resume after a plan limit** in the Direct launcher for one crew, or in Settings › General for every crew that hasn't chosen.

### Fixes

- **Run history shows every run from your other Macs** — A very large run history now pulls in full, where it used to fail and leave an older copy in place. A run whose cost was saved with no figure now shows as unpriced instead of going missing, and library sync follows every page of a large library.
