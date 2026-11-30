## Octopush 0.4.159

### Fixes

- **Sandboxed commands never open a keychain or password dialog** — A sandboxed command can no longer ask macOS for a password, keychain, Touch ID or alert dialog, such as the "Keychain Not Found" panel a browser can raise. A First build proves it before each run: its boundary check lists **show a password or keychain dialog** with the other seven.
