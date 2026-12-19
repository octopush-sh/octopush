## Octopush 0.4.217

### Features

- **Octopush tells Epiku when it picks a hand-off up** — When a hand-off from Epiku arrives in Mission Control, Octopush tells your Epiku it was picked up, sending only your token, the project id, its id and the name Octopush. It then leaves Epiku's queue and no longer counts toward your limit there. With a token that can only read, hand-offs still arrive, and **Issue tracking** says Epiku isn't told.
