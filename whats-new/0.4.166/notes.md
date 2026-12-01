## Octopush 0.4.166

### Improvements

- **A calmer run view, and a cleaner crew builder** — The Direct run view sits on the canvas's ground: stages are small cards, the focused stage's work is one card, and when the run waits on you a card names who holds it with one clear primary. The crew builder's stages, palette and inspector follow the same design.
- **A calmer New project** — New project is a quiet room: four large cards (Empty, Clone, Open, From a prompt), then one page of details for the one you chose. Dropping a folder on it goes straight to Open with that folder, and dropping one on the Welcome screen now opens it. Every option, check and sign-in panel is still there.
- **A calmer Review, one card per file, Accept all by the diff** — Review is calmer: each file is a card, a hunk's header reads its lines and its actions in plain words, and the toolbar is a row of named icons with Accept all at its end. The commit card holds the message, Draft and Amend, and Commit's chevron commits and pushes. When git can't read the diff, Review says so and offers to read it again.
