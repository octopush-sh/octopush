## Octopush 0.4.232

### Features

- **See which checks a stage ran, and which it only claims** — Each stage's hand-off now shows the tests, build, lint and type checks it ran, with their result and time. When a hand-off of code or tests says "tests pass" and they never ran, failed, or ran before the last edit, that claim is marked in red at the gate, in Mission Control and in Review. When the journal can't prove a result, the line says it is unknown instead of guessing.
