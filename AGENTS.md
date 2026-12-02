# Octopush · AI assistant guidelines

This file is a mirror of [`CLAUDE.md`](CLAUDE.md) for AI tools that read `AGENTS.md` (Copilot CLI, Codex, Gemini CLI, etc.). The two files have identical content; if you edit one, edit the other.

**Octopush** is a Tauri 2 desktop app (React 19 + TypeScript frontend, Rust backend) — "The IDE for Agentic Developers". Workspaces are git worktrees. The backend lives in `src-tauri/src/`, the frontend in `src/`.

---

## Direction — read before proposing or planning anything

[`VISION.md`](VISION.md) holds who Octopush is for, its principles and non-goals, the current priorities, and the **rules for autonomous agents** (what you may open a PR for, what must stay a proposal issue, the `ready` / `proposal` / `agent-ok` labels). If a task conflicts with it, say so in the issue or PR and stop — don't resolve the conflict yourself.

---

## Innovation and clean room — binding for every agent (owner's rule, 2026-11-26)

Octopush exists to be the best tool for agentic developers, today and over the next decade. These rules bind every agent, whatever its role: builder, reviewer, auditor, ideas, social or PM.

1. **Competitors show us our gaps. They are never the spec.** Study other tools only to find where we are weaker; the goal is to do it better, not the same. Where there really is one sensible way (a platform shortcut, a protocol, a file format), follow the convention and say so. Everywhere else, look for the version nobody has built yet.
2. **Every proposal names its edge.** An issue for a capability other tools have ends with a **"Where we go further"** line: what Octopush will do that they don't. The edge usually comes from what only we have — crews, worktree workspaces, Review, checkpoints, the cost ledger, Mission Control, mixed-vendor stages. No edge → write **"Parity"** and say why parity is still worth building. Bug fixes need no edge line.
3. **Complement the platforms. Don't race them.** The model labs build the models and their agents; Octopush makes those agents work together, under the developer's direction. Prefer open standards and official, documented surfaces (MCP, `AGENTS.md`, skills, the CLIs' documented flags), adopt new platform capabilities early, and build what a single vendor won't: crews that mix vendors, review discipline, honest cost.
4. **Look ahead.** Ideas and designs consider where agentic development is going and leave room for it: longer autonomous runs, more agents per developer, cheaper and local models, stricter needs for review, provenance and compliance. Never present a roadmap as shipped (the truth rule still applies).
5. **Clean room — we own everything we ship.**
   - **Nothing copied.** Never copy another product's source code, prompts, UI copy, documentation, icons, illustrations, screenshots or distinctive visual design, even when it is public or open source. Describe observed behaviour in your own words, then design our own. Fine: recorded output of tools we integrate with, kept as test fixtures (such as `src-tauri/tests/fixtures/claude-code/**`); the names of documented flags, schemas, formats and APIs; short quotes with a link and attribution.
   - **Dependencies, not pasted code.** Third-party code enters only as a declared dependency whose license is compatible with this repo (Elastic License 2.0), and the PR names it. Judge each direct dependency a PR adds or changes; the transitive dependencies of an already-accepted package are not re-judged. Fine, for example: MIT, BSD, 0BSD, ISC, Apache-2.0, BlueOak-1.0.0, Unlicense or CC0-1.0, Unicode-3.0 (Unicode data and tables; owner, 2026-11-30), MPL-2.0 unmodified, OFL-1.1 for fonts (with the license file vendored beside them), and CC-BY-4.0 for data, with attribution. LGPL only as an optional or dynamically linked library that an accepted dependency pulls in (such as sharp's libvips), never as a new direct dependency without asking. Not fine: GPL, AGPL, SSPL, and code with no license. Anything else: stop and ask.
   - **Trademarks.** Names we coin for our own features, commands or products never contain another company's mark. Naming the product we integrate with, run or import from is fine, in plain words and without its logo: "Jira", "Claude Code", `Import from <tracker>`. Name a competitor only in a factual, sourced comparison; never use its logo or screenshots of its product, and never disparage it.
   - **Public information only.** Never use or describe non-public information about another company's product (leaked prompts, decompiled code, private APIs).
   - **When in doubt, stop** and ask in the issue or PR.

**Reviewers request changes** when a diff copies third-party code, text or assets (the carve-outs above aside); adds or changes a direct dependency whose license is not fine or unknown; uses another company's trademark in a name we coin; or makes an unsourced claim about a competitor.

**Model use (PM and team).** Default: **Opus 5.5** for daily work — building, filing, docs and routine reviews. **Fable 5.2** only where it adds value: the design of a P1/P2 epic before it is built; the independent review of a high-risk PR (security, credentials, billing, stored-data migrations, the release and update channels, a breaking Epiku change); a hard problem after two failed attempts. The PM caps Fable use each week so the budget lasts, and reports it to the owner weekly in the PM conversation, as counts only; nothing about it goes into the public report issue.

---

## Feature map — the source of truth for what Octopush does

[`docs/FEATURES.md`](docs/FEATURES.md) is the canonical, exhaustive catalogue of **every** Octopush feature and **how** it is implemented (Tauri commands, Zustand stores, components, mechanisms, data model). Read it to learn what already exists before you add or change behaviour — it is the fastest way to understand the product surface end-to-end.

**Binding rule — keep it up to date.** Any change that adds, removes, or meaningfully alters a user-facing feature **must** update `docs/FEATURES.md` in the same change. A PR that ships or changes a feature without updating the map is **incomplete**. This applies to backend and frontend alike, down to the smallest toggle, context-menu item, keyboard shortcut, empty state, or command. When you add a new surface, add its entries; when you delete one, delete its entries. Treat the map as part of the change, not an afterthought.

---

## Design system — read this before touching any UI

Octopush has a deliberate visual identity called **Atelier in Onyx & Brass**. The source of truth is:

- **Canonical spec:** [`docs/superpowers/specs/2026-05-16-octopus-ux-redesign-design.md`](docs/superpowers/specs/2026-05-16-octopus-ux-redesign-design.md) — full design, motion, rollout phases.
- **Quick reference:** [`docs/design-system.md`](docs/design-system.md) — tokens, type roles, signature patterns, copy-paste snippets.
- **Revision — Atelier, refined (2026-11-30, epic #1352):** [`docs/superpowers/specs/2026-11-30-atelier-refined.md`](docs/superpowers/specs/2026-11-30-atelier-refined.md), with its prototype. Its §2.3 changed the rules below; where the 2026-05-16 spec disagrees, the revision wins.

If you're adding or modifying a frontend surface, **read at least the cheatsheet** before writing code. Pattern‑drift is the #1 way a redesign rots.

### Non‑negotiable design rules

1. **Use design tokens. Never hardcode colors, fonts, or spacing literals.** Tokens live as CSS variables (`var(--brass)`) and TypeScript constants (`tokens.brass` from `src/lib/tokens.ts` once it exists). If a token is missing, add it to both places — don't invent inline.
2. **Brass is quirurgical.** One accent, meaning "this is live or this begins": the chosen thing's icon, the focused session, the attention beacon, a meter's fill, the ceremonial CTA. Everyday primary actions are **ink** buttons, never brass; labels are mute (`.octo-label`), never brass eyebrows. Most of any screen is Onyx/Panel/Sage/Mute. If everything is brass, nothing is.
3. **Three type families, three voices, strictly cast:** Spectral upright serif for **headlines** (one per surface) and **ceremonial CTAs** only (a brief's text stays serif: a brief is the headline of a run); system sans for **every label, control and sentence**; JetBrains Mono for **data only** (paths, branches, ids, amounts, counts, keys, code). A label is not data, so mono no longer carries labels: the label voice is `.octo-label` (sans 10.5/600, uppercase, 0.07em, mute), used sparingly. The serif key-phrase lead sentence is retired. No fourth font.
4. **Serif is for headlines and ceremonial CTAs; everyday actions are sans.** A **ceremonial** CTA starts something and is the only serif action (upright serif 15.5px on a brass-dim edge over brass-ghost, one per surface): *Begin the run*, *Begin this run*, *Begin the mission*, *Set a crew on it*, *Begin it step by step*, *Think it through first*, *Begin a new study*. **Everything else** is a sans `Button` casting (`src/components/controls/Button.tsx`): **ink** for the one everyday primary of a surface (Send, Continue, Commit), **ghost** for the secondary beside it, **quiet** for the rest, **raised** for an action that floats on chrome. Copy still has voice ("Open the folder", not "+ Open"); only the type and the casting changed.
5. **Atelier layout is the law.** Rail (left) · the **window bar** (one 44px bar: the ContextHeader's identity at the left, the ModeSwitcher — Run · Talk · Review · Direct, a segmented control — at the centre, the mode's one action, Scratchpad, History and the Companion toggle at the right) · Canvas · Companion (right) · status bar. The Atelier surfaces all remain; three of them share the bar's line. Don't introduce new top-level chrome. Don't bring back tabs.
6. **No bouncing, no spring, no glitter.** Motion is calm. 220–320ms, `cubic‑bezier(0.2, 0.8, 0.3, 1)`. Brass rules *grow*; they don't *appear*. **Nothing appears or disappears abruptly:** overlay/dialog backdrops use `.octo-overlay-enter` and their dialogs use `.octo-modal-enter`; context menus use `.octo-menu-enter`; collapsible regions use the grid-rows `0fr↔1fr` idiom; tab/mode content crossfades with `.octo-fade-in`; status indicators reveal with `.octo-pop-in`; list rows with `.octo-rise-in`. Don't hand-roll one-off animations — reuse the primitives in `src/styles.css` (documented in `docs/design-system.md` §6). All motion respects `prefers-reduced-motion`. **For centered/top dialogs, use `<ModalShell>` (`src/components/ModalShell.tsx`)** — it bundles the canonical scrim, entrance motion, Escape, and optional click-outside; never hand-roll a dialog backdrop.
7. **No new colors without spec update.** If a feature needs a hue not in the palette, propose updating the spec first — don't slip new accents in via a PR.
8. **UI copy is English. Always. No exceptions.** Every visible string (labels, buttons, placeholders, helper text, empty states, error messages, aria-labels, tooltips, eyebrow text, modal titles) is English regardless of the developer's chat language. Mixing languages is a bug. The one exception is **user data** displayed verbatim from third-party APIs (e.g. Jira's `statusName` is whatever Jira returns in the user's account locale — we never translate it; if the user wants English statuses, they change their Jira profile language).

### Signature details and decorative retirement (2026-06-16; extended app-wide by the Direct beauty redesign, 2026-07-11)

> **Retired app-wide — not just for new surfaces:** the brass *rule* divider (28px gradient, `.animate-brass-grow`), `§` as a typographic mark, Roman numerals, the `✦` flourish (and the lucide `Sparkles` icon with it: `PenLine`, `ScanSearch` and `CircleHelp` replace it), and `⟶` used as ornament or as the Direct run-track/Mission-Control connector glyph are **gone from the codebase**. There is no legacy allowance left for these — `grep -rn "§ \|Roman numeral\|brass rule\|⟶" docs CLAUDE.md | grep -v "docs/superpowers/"` (the dated plans and specs there are history, not rules) should only surface retirement statements or the sanctioned-site list below, and `grep -rn "⟶" src | grep -v "\.test\."` only the two sanctioned sites and comments saying it is retired. Any gradient used as a rule/divider/connector is banned outright; radial/mask washes (backgrounds, edge-fades) are unaffected. No pills either: a control is 6px (`rounded-control`), never `rounded-full`. The two exceptions are a status dot and the `Switch` (`src/components/controls/Switch.tsx`), the one control drawn as a pill: its track is rounded to its height and its knob is a dot, because its shape says it slides. The `TogglePill` is retired for the `Switch`.

**Structural glyphs — keep these (the only survivors):**
- **`⟜` in brass** — Direct/builder checkpoint gate. Renders on the gate card's own header, never on a connector line.
- **`⟲` in brass** — loop badge (`⟲ {iter}/{max}`) on a looping run-track card; the builder's review-loop edge pill (`⟲ ×N`).
- **`⟶`** — retired everywhere except two sanctioned structural sites: `InlineTicketPicker`'s input prompt and `HunkRail`'s focus marker. (The Composer's send glyph was the third; it retired when Send became the ink button, #1352.) Arrows elsewhere are icons. Do not add a third.

**Active branding details:**
- **The Octo mark** — the octopus creature (`OctoMark`, `src/components/icons/OctoMark.tsx`) is the product logo and mascot: app icon, welcome hero, top-bar live status, thinking indicator, empty states, about. Body language mirrors app state (idle / working / pushed / blocked); the wordmark is Fraunces via `.brand-wordmark` (brand surfaces only — never a UI font). See `docs/design-system.md` "The Octo — mark & mascot".
- **`&` in brass** — the ampersand is the one brass typographic accent (e.g. *"Onyx & Brass"*), used sparingly — typographic only; The Octo replaced its brief stint as the Welcome logomark. The *"Octopus & you"* tagline is **retired** (too consumer-y for a developer tool).
- **`StageDots` + the single beacon** — the new signature mechanics for anything that used to be a roman-numeral micro-track or a bespoke pulse: `StageDots` (`src/components/direct/StageDots.tsx`) is the universal 5px-dot micro-track (launcher tickets, Companion, Mission Control); `src/lib/beacon.ts`'s `beaconAnchor()` guarantees exactly one brass-pulsing element per attention scope (fleet scope = the longest-waiting needs-you card, FIFO). See `docs/design-system.md` §6/§8 for the full mechanics and the PRM (static-halo) fallback.
- **Arabic numerals** — every wizard and stage-position label now uses plain arabic (`STEP 1 OF 2`, `1 · 2`, `3 · sonnet · api`). No surface numbers steps in Roman.
- **Upright serif, sparingly** — headlines and ceremonial CTAs are upright serif; placeholders, labels, menu options, rail lines and everyday actions are sans (no italics anywhere; `em, i { font-style: normal }` enforced globally). The serif placeholders are a brief's and an editable headline's (the crew's name, a role's name): their text is serif (rule 3), and the placeholder reads in its field's voice. Every other placeholder is sans, a mono field's included: the shared field constants (`FIELD`, `ROW_INPUT`, `DIRECT_FIELD`) carry `placeholder:font-sans`, a field with its own classes adds it, and nothing uses `placeholder:font-serif` (`src/lib/placeholderVoice.lint.test.ts` reads every input and textarea whole, its shared constants resolved).

### Minimalism principles (binding)

These complement the design rules above and govern all new surfaces:

- **Theme-agnostic via tokens. Never hardcode.** Colors, fonts, and spacing go through `--color-octo-*` CSS variables and Tailwind token classes. No hex literals, no raw font strings outside `styles.css`.
- **No decorative flourishes, anywhere.** The brass rule divider, `⟶` as ornament (or as a connector glyph), `§`, Roman numerals, and `✦` are retired app-wide, not just for new surfaces — see above.
- **Icons over text where possible, with `title` tooltips.** Use a `lucide-react` icon + `title` attribute instead of a text label wherever the icon is unambiguous. Never ship an icon without a tooltip.
- **Smooth, token-driven transitions.** Every element that mounts/unmounts uses the motion primitives in `src/styles.css` (§6 of the cheatsheet). Do not hand-roll or mount abruptly.
- **Intuitive and professional.** Controls behave exactly as a developer expects. No surprising gestures, no undiscoverable interactions, no status requiring decoding.
- **Minimal visual noise.** Every element earns its place. No redundant labels, no nested borders, no decorative chrome that isn't functional.

---

## Code conventions

### Frontend (`src/`)

- Tailwind v4 with the `@theme` block in `src/styles.css`. Use Tailwind classes that reference theme tokens (`bg-octo-bg`, `text-octo-brass`, etc.) — these resolve to the CSS variables.
- State lives in Zustand stores under `src/stores/`. Don't introduce React Context or Redux for new features.
- IPC to Rust goes through `src/lib/ipc.ts`. Don't call `@tauri-apps/api` directly from components.
- Components are functional + hooks. No class components.

### Backend (`src-tauri/src/`)

- Commands exposed to the frontend live in `commands.rs` and are listed in `lib.rs`'s invoke handler.
- State is held in `state.rs` (Tauri-managed). Database access through `db.rs`.
- Errors propagate via `error.rs`'s `Result<T, AppError>` pattern.

### Tests

- Frontend: Vitest, files alongside source as `*.test.ts`. Run with `npm test`.
- Backend: built-in `#[test]` in `src-tauri/src/tests.rs`. Run with `cargo test` from `src-tauri/`.
- Always run `npm run typecheck` before claiming a frontend change is complete.

---

## Before you submit a frontend change — checklist

- [ ] Tokens, not literals. Grep your diff for hex colors (`#[0-9a-fA-F]{3,8}`) — should be empty.
- [ ] Fonts via tokens. No `font-family: ...` strings except in `styles.css` itself.
- [ ] Serif only for the surface's one headline and a ceremonial CTA; everyday actions are sans `Button` castings (ink / ghost / quiet / raised), labels use `.octo-label`, data is mono. No `italic` classes — italics are retired app-wide.
- [ ] No new layout chrome that breaks the Atelier surface contract.
- [ ] No abrupt mount/unmount of overlays, menus, or panels — used the motion primitives (`.octo-modal-enter` / `.octo-menu-enter` / `.octo-fade-in` / grid-rows). Motion respects `prefers-reduced-motion`.
- [ ] If you added a visual pattern not in the spec/cheatsheet, either reuse an existing one or propose extending the design system first.
- [ ] **Updated [`docs/FEATURES.md`](docs/FEATURES.md)** if this change adds, removes, or alters any user-facing feature (backend or frontend).
- [ ] **Added a changeset** (`whats-new/unreleased/<slug>.md`, see [`docs/WHATS-NEW.md`](docs/WHATS-NEW.md)) for any user-visible change, with `data-tour` ids on the elements its demo steps point at.
- [ ] `npm run typecheck` passes.

---

## Useful commands

| Command                       | What it does |
|-------------------------------|--------------|
| `npm run dev`                 | Vite dev server (frontend only) |
| `npm run tauri:dev`           | Full Tauri app in dev mode |
| `npm run build`               | Typecheck + vite build |
| `npm run typecheck`           | TypeScript check only |
| `npm test`                    | Vitest |
| `cd src-tauri && cargo test`  | Rust tests |
| `node scripts/check-agents-md.mjs` | Checks `AGENTS.md` still mirrors this file |
| `node scripts/whats-new.mjs check` | Validates `whats-new/` changesets ([`docs/WHATS-NEW.md`](docs/WHATS-NEW.md)) |

CI (`.github/workflows/ci.yml`) runs typecheck + Vitest (Linux) and the `AGENTS.md` mirror check on every pull request and merge group, and `cargo test` + `cargo clippy` (macOS) on every push to `main`, every manual run (Run workflow, which is how the nightly builder starts its CI), every pull request into another branch, and a pull request into `main` or a merge group that changes something the Rust build reads (`scripts/ci-changes.mjs`, `docs/ROUTINES.md` "CI"). **When you edit this file, copy it over `AGENTS.md`** (keep that file's line 3).

---

## Memory & ongoing initiatives

- The full UX redesign (Atelier in Onyx & Brass) is being rolled out in 7 incremental phases. Phase 1 is "Foundations" (tokens + fonts + theme). See the spec for the rollout plan.
- The user prefers bold, distinctive choices over generic AI-tool aesthetics. Treat similarity to Cursor, Linear, Superset, etc. as a negative signal — Octopush should feel like itself.
