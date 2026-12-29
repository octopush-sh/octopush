# Octopush Design System — Cheatsheet

One‑page reference for **Atelier in Onyx & Brass**. For the full design, motion, and rollout, see [`superpowers/specs/2026-05-16-octopus-ux-redesign-design.md`](superpowers/specs/2026-05-16-octopus-ux-redesign-design.md). Its revision, **Atelier, refined** (2026-11-30, epic #1352), is in [`superpowers/specs/2026-11-30-atelier-refined.md`](superpowers/specs/2026-11-30-atelier-refined.md), with a clickable [prototype](superpowers/specs/2026-11-30-atelier-refined-prototype.html).

---

## 0. Atelier, refined (2026-11-30, #1352) — the rules that changed

The owner approved a revision of the whole app: cleaner, more native to macOS, more current, and no feature lost. Every theme stays, adapted; atelier stays the default. It rolled out in thirteen PRs (spec §6), the last of them the sweep. **The rules below bind all code.** `CLAUDE.md` and `AGENTS.md` carry them since the sweep (PR 13b): brass for what is live or begins, ink for everyday primaries, serif for headlines and ceremonial CTAs only, the label voice, one window bar, two sanctioned `⟶` sites.

| Before | Now |
|---|---|
| Eyebrow: mono 10px, tracking 0.25em | **Label** (`.octo-label`): sans 10.5px, 600, uppercase, tracking 0.07em, mute. Used far less: rail groups, the Companion header, popover headings, fact keys. Mono no longer carries labels: a label is not data. The Welcome desk's eyebrows and fact keys have it (PR 1). |
| Serif for display, key phrases, CTAs, placeholders, the rail's project lines, the header name, menu options | Serif for **headlines** (one per surface) and **ceremonial CTAs** only. A brief's text (Welcome, Direct, New project from a prompt) stays serif 17px: a brief is the headline of a run. Everything else is sans. The key-phrase lead sentence retires with the Talk PR. |
| Every CTA is a serif phrase | **Ceremonial** CTAs start something and stay serif (Begin the run, Begin this run, Begin the mission, Set a crew on it, Begin it step by step, Think it through first, Begin a new study). **Everyday** actions are sans. See "Buttons" (§4). |
| Brass on a surface's primary action (Send, Accept all) | Everyday primaries are **ink buttons**. Brass is left for the ceremonial CTA. |
| `AppTopBar` + floating `ContextHeader` card + `ModeBand` | One **window bar** (44px, `--bar-h`) holding all three (the window bar PR). |
| ModeSwitcher: mono caps, brass-ghost fill, gliding brass indicator | A **segmented control**: sans title case; the chosen segment takes `panel` + `--lift-soft` and its icon turns brass (the window bar PR; the look is `SEGMENT_TRAY` / `segmentClass`, §4). |
| Companion: sections split by hairlines; folds to a 56px strip | Sections split by 22px of space; folds to nothing (the Companion PR). |
| `Sparkles` on "From a prompt" and the AI review | Retired with `✦`: `PenLine` (From a prompt), `ScanSearch` (the review pass), `CircleHelp` (Why?). Each surface's PR swaps it. |
| `TogglePill` (Link / Copy in the mission wizard) | `Switch` (the New mission PR; the PR composer's Draft in the sweep, which deleted `TogglePill`). |

**Unchanged:** tokens only; three families plus Fraunces for the wordmark; no italics; `⟜`, `⟲` and the sanctioned `⟶` sites (two since the Talk PR: `InlineTicketPicker`'s prompt and `HunkRail`'s focus marker; `CLAUDE.md` names the same two since the sweep); StageDots and the single beacon; English copy; `ModalShell` and `OverlayRoom`; all 15 `ThemeConfig` fields of all eight themes.

**Shipped:** in full. Epic #1352 landed in v0.4.169; the owner's follow-ups (R1 surface ladder, R2 session tabs and rail selection, R3 terminal polish) landed right after it. The rules for each surface are in §1–§8 below. The PR-by-PR record lives in the git history and the What's New changesets, not here, so parallel PRs no longer collide on a shared list.

---

## 1. Color tokens

```css
/* in src/styles.css → @theme block */
--color-octo-onyx:      #0c0a08;  /* app bg, warm black */
--color-octo-panel:     #14110d;  /* cards, the active rail row, companion */
--color-octo-panel-2:   #1a160f;  /* active input, hover */
--color-octo-hairline:  #2a2419;  /* 1px borders — decorative panel dividers */
--color-octo-border-strong: #786747; /* interactive boundaries: inputs, control edges, focus ring */
--color-octo-brass:     #d4a574;  /* THE accent */
--color-octo-brass-hi:  #e8c39a;  /* hover/pressed brass */
--color-octo-ivory:     #f4ecdb;  /* high-emphasis text */
--color-octo-sage:      #95897a;  /* body text */
--color-octo-mute:      #8c7f6c;  /* labels, meta — AA on all three surfaces */
--color-octo-verdigris: #8fc9a8;  /* success / diff adds */
--color-octo-rouge:     #d18b8b;  /* error / diff dels */
--color-octo-warning:   #dfae4a;  /* amber — warning/caution, never the accent */

/* Atelier, refined (#1352) — derived per theme by themeStore.deriveRefinedTokens */
--color-octo-hairline-soft:   #2a2419; /* a card's own edge, dividers inside a card, lines between chrome regions */
--color-octo-ink-fill:        #f4ecdb; /* the ink button's ground = the theme's text */
--color-octo-ink-on:          #0c0a08; /* the ink button's label = the theme's bg */
--color-octo-terminal-alt-bg: #f4ecdb; /* the terminal's other ground: the theme's text */
--color-octo-terminal-alt-fg: #0c0a08; /* its ink: the theme's bg */

/* The surface ladder (owner, 2026-12-01) — derived per theme by themeStore.deriveSurfaceLadder (§1.3) */
--color-octo-chrome:    #0c0a08;  /* window bar, rail, status bar = bg */
--color-octo-companion: #080706;  /* the Companion: halfway from the chrome to the well */
--color-octo-well:      #040303;  /* every mode's canvas, behind the cards */
--color-octo-card-head: #0a0907;  /* the strip at the top of a card */
--color-octo-card:      #14110d;  /* a card's body, the terminal = panel */
--color-octo-card-edge: rgba(244, 236, 219, 0.065); /* a card's quiet edge: a 1.14 step on the card */
--lift-card: 0 4px 20px rgba(0, 0, 0, 0.24), 0 1px 3px rgba(0, 0, 0, 0.18); /* a card's lift on the well */
```

**Derived, never stored (Atelier, refined, #1352).** Every new value comes from the 15 `ThemeConfig` fields (`deriveRefinedTokens` in `stores/themeStore.ts`), so a hand-written `theme.json` keeps working; `styles.css` holds atelier's answers for first paint, held to the derivation by `styles_css_first_paint_matches_atelier` (theme.rs) and `themeStore.test.ts`, which also checks every built-in theme against the spec's table.
- `--color-octo-hairline-soft`: the theme's `border` where `contrast(border, panel) ≤ 1.4` (`HAIRLINE_SOFT_MAX_STEP`), else the half-way mix of `border` and `panel`. So it equals the hairline in atelier, mossbank, porcelain-indigo, ember, dark and midnight, and softens Vellum's (`#e2d8c1`) and Solarized's (`#30525c`). **Decorative only:** never a control's resting edge (inputs, trays and switches keep `border-strong`); the drift gate holds that. `border` itself stays for popovers, sheets and the terminal card.
- `--color-octo-ink-fill` / `--color-octo-ink-on`: `text` / `bg`. 12.3–16.8:1, and 4.75:1 on Solarized (`contrast.test.ts`). Nothing but `text-octo-ink-on` ever sits on `bg-octo-ink-fill` (drift gate).
- `--color-octo-terminal-alt-bg` / `-alt-fg`: `text` / `bg`, the terminal's other ground (PR 6b, the terminal ground toggle). A theme's own accent and muted inks fail on that ground, so xterm takes the **other-ground ink set** there (`lib/xtermTheme.ts` · `otherGroundPalette`). Each ANSI colour starts from the opposite ground's solved set (`tokens.terminalGroundInks`: Vellum's on a light ground, the Onyx set on a dark one) and is moved toward the ink only as far as it takes to clear 4.5:1 on that theme's ground. The cursor is held to 3:1, and the selection and scrollbar are washes of the ink over the ground. What `contrast.test.ts` asserts, in all eight themes read from theme.rs: **on the other ground**, every ANSI ink and the text on a selection clear 4.5:1, and the cursor 3:1; Solarized Dark, the one theme theme.rs exempts from AA (`NOT_AA_CAPABLE`), whose own text pair is under 7:1, has its inks solved to 3:1 instead, so its hues survive. The selection is not solved in any theme: it is a fixed wash (18% of the ink over the ground), and the test checks that the text on it reaches the same target, 4.5:1, or 3:1 in Solarized Dark. **On the theme's own ground** nothing is solved: xterm paints the theme's own inks. In the seven AA-capable themes every ANSI ink and the text on a selection clear 4.5:1 there, and the cursor 3:1. Solarized Dark keeps its exemption there: its text pair is 4.75:1, its cursor and the text on a selection clear 3:1, and its ANSI inks sit under AA, the lowest its `text_muted` at 2.79:1.
- `--lift-float`: `0 18px 48px -18px`, black at 60% on a dark ground, the theme's text at 35% on a light one. What floats: popovers, menus, sheets (`LIFTED_GROUND`).
- `--scrim`: the theme's `bg` at 55% on a dark ground, its text at 28% on a light one. A sheet's backdrop (`.octo-scrim`), under a 6px blur that is drawn only with `prefers-reduced-motion: no-preference`, so it drops under reduced motion. The blur is unmeasured in a real WebKit build.
- `--scrim-dense`: the same hue, denser: `bg` at 80% on a dark ground, text at 45% on a light one. The scrim under macOS "Reduce transparency" (#1355), never blurred, so what lies behind a sheet recedes instead of showing through (§6).
- `--bar-h: 44px` · `--status-h: 24px`: the window bar and the status bar. `--bar-left-floor`: the narrowest the bar's left track goes, measured by the bar (`lib/barFloor.ts`; the 420px in `:root` is only the fallback before that). `--bar-fact-min: 32px`: the branch fact's icon box. `--bar-project-max: 168px`: the most the project takes in the bar (static; `bars` in `tokens.ts`). `--window-controls-w: 84px`: the window controls' room (#1402), where content at the top of the window starts, clear of the macOS traffic lights (`trafficLightPosition` 16 × 22: they end at 70px). Taken only through `WINDOW_CONTROLS_ROOM` (`lib/windowControls.ts`), as left padding: the window bar's left track, `RoomHeader`, Quick View's header. Never write the value, or a spacer, anywhere else.

**Alpha utilities:**
- `--brass-dim:   rgba(212, 165, 116, 0.4)` — borders on active fills
- `--brass-ghost: rgba(212, 165, 116, 0.08)` — subtle active backgrounds
- `--brass-line:  rgba(212, 165, 116, 0.55)` — solid traversed/active connector ink (Direct run-track, builder review-loop edges). Lines are drawn solid or hairline — never a gradient.
- `--brass-quiet: rgba(212, 165, 116, 0.22)` — reserved for a quieter "done, long settled" dot shade (`StageDots`); not yet wired into a consumer as of the fleet redesign.

**Surgical brass norm:** in any screen, brass should occupy ≤ 5% of pixels. If you're using brass on more than 2–3 elements at once, you're using it too much. (Not to be confused with the "brass rule" divider component, which is fully retired — see §3.)

**Two border tiers, and they are not interchangeable.** `--color-octo-hairline` divides panels; it is decorative and deliberately quiet. `--color-octo-border-strong` bounds anything a user operates — input outlines, control edges, the focus ring — and clears **3:1 on every surface** because WCAG 1.4.11 applies to controls. Reaching for the hairline on a control is an accessibility bug; reaching for the strong border on a panel divider draws a hard box around every surface in the app. **Enforced, with a stated boundary.** `themePalette.drift.test.ts` fails the build if a control rests on the hairline, covering: native `<input>`/`<textarea>`/`<select>`; elements that *declare* a control role (`role="switch"`, `"combobox"`, `"radiogroup"`, `"tablist"`); and surfaces handed down through a `triggerClassName` prop — resolving shared class constants **and default parameter bindings** in each case, plus inline `style`. Three things sit deliberately outside it: variant-prefixed classes (`hover:`, `focus:`), since a field that is borderless at rest has no resting boundary to govern; *single-side* borders like `border-b`, which are dividers rather than control outlines; and bare text-labelled `<button>`s, where 1.4.11's application is genuinely arguable and guessing would make the gate noisy.

### 1.1 Light mode is its own set of decisions (2026-08-08)

The `vellum` theme is not atelier inverted. Seven rules govern it, and they generalise to any light palette added later:

1. **Solve against the worst surface, not the canvas.** Every theme paints on three grounds — `bg`, `panel`, `panel_2`. `panel_2` is the hover/popover ground and is the strictest of the three in a light theme. The palette this replaced passed on `bg` and failed on hover.
2. **Darken *and* saturate.** On onyx an ink earns contrast by lightening, which desaturates it. On cream the move reverses. Darkening alone leaves the palette muddy, so accents gain saturation as they lose lightness.
3. **`accent_dim` inverts.** On onyx it is the *brighter* sibling used for emphasis; on cream emphasis runs the other way and it becomes the *deeper* chestnut.
4. **Structure comes from tone and shadow, not from line (owner, 2026-12-01).** This rule used to read "the hairline gets stronger, not fainter": Vellum's hairline sat at 1.63:1 on its canvas so its borders could carry the structure dark mode gets from brightness. The surface ladder (§1.3) carries it instead: chrome, well and card are separate tones, a card takes `--lift-card`, and Vellum's hairline is quiet (`#e4e1db`, the ink at about 7% over the chrome). A card's own edge is the quieter still `--color-octo-card-edge`.
5. **Elevation inverts too.** Dark mode raises a surface by lightening it; a light theme has no headroom above `panel` before it hits paper-white. So `panel_2` **recesses**, and lift comes from border + shadow. Borders carry structure that brightness used to. **The soft lift is a token (2026-11-30, #1341):** `--lift-soft` is the one soft shadow a raised card may take. It is `0 0 0 0 transparent` on a dark ground and `0 6px 22px -12px` in the theme's own ink at 28% on a light one; `themeStore` sets it from the theme, `styles.css` holds the dark first-paint value. Use it as `shadow-[var(--lift-soft)]`. It is allowed on the Welcome desk (the prompt card) and on the chosen segment of a mode choice, nowhere else without a spec update. **Atelier, refined (#1352) extends it** to what the spec lifts at rest: a `panel` card, the chosen segment of any segmented control, the `raised` button, the rail's active row and a chosen choice card. It is never a glow, never coloured, and never the way to show emphasis. What floats (menus, popovers, sheets) takes `--lift-float` through `LIFTED_GROUND` (`lib/menuStyles.ts`) instead.
6. **Never `#000` on `#fff`.** 21:1 halates for astigmatic readers and fatigues everyone across a full-screen IDE. The ink stays off-black: Vellum's text is 13.9:1 on its chrome and 15.9:1 on its card, which is paper-white since the surface ladder (owner, 2026-12-01; the old "no pure white" input of #1352 is retired for the card). The guard is on the ink, at most 16:1 on the lightest surface (`vellum_avoids_the_halation_extremes`).
7. **Amber is the token that fails.** A warning yellow essentially never clears AA on a light ground. Darken it to bronze, or put it in a chip with its own fill — and pair it with a glyph regardless, since WCAG 1.4.1 forbids carrying state in hue alone.

**Every alpha is solved, never fixed.** A ratio is a function of two luminances, so the same alpha reads differently per palette. `themeStore` solves the search-match wash (`solveMatchWashAlpha`) and the diff-row tints (`solveTintAlpha` + `DIFF_TINT_TARGET`) against each theme's own background. Adding a new tint means adding a target, not a magic number.

**`text_muted` now clears AA in every theme but one (2026-08-09).** It carries labels, meta and code comments, and used to fail everywhere — atelier 3.06:1, midnight 1.96:1, porcelain-indigo 2.64:1. Each was lifted along its own hue to just over 4.5:1 on the worst surface, which is why the tone barely shifts while the legibility does. The gate also asserts the ramp stays *ordered* (`text_muted ≤ text_dim ≤ text`): clearing a threshold is not enough if a token ends up louder than the tier above it.

**The one exclusion: `solarized-dark`.** Solarized is a published, named palette whose dark variant does not carry an AA-capable text ramp. On *upstream's own* surfaces, body text (base0) is 4.75:1 on base03 but 4.11:1 on base02, and the comment tone (base01) is 2.79:1 / 2.42:1 — below AA wherever it sits. Lifting `text_muted` alone would invert the hierarchy; lifting the whole ramp would mean it is no longer Solarized. It stays verbatim and `NOT_AA_CAPABLE` names it rather than leaving a silent hole. The exclusion covers the text ramp only — `border_strong` is an Octopush token with no upstream counterpart, so every theme without exception must clear 3:1 on it.

### 1.2 Syntax palette (2026-11-04, issue #436)

Code highlighting uses palette inks only, no syntax-only hues. One table, `src/lib/syntaxPalette.ts`, maps every highlighting tag to a kind; the editor (`atelierTheme.ts`) and the Review diff (`.tok-*` in `styles.css`) both read it.

| Kind | Ink | Diff class |
|---|---|---|
| Keywords, modifiers, `this` | brass (the one accent, kept surgical) | `tok-kw` |
| Types, classes, tags | `--color-octo-state-blue` | `tok-type` |
| Function and method names, call and definition | `--color-octo-state-purple` | `tok-fn` |
| Strings | `--color-octo-verdigris` | `tok-str` |
| Numbers and constants | sage | `tok-num` |
| Annotations, decorators, macros | `--color-octo-warning` (amber; rare, so it still reads as an exception) | `tok-meta` |
| Properties, plain text | ivory | `tok-prop` · `tok-var` |
| Comments, punctuation | mute, upright, never italic | `tok-cmt` · `tok-punct` |

State-blue and state-purple have no `ThemeConfig` field, so `themeStore` switches them with the ground: the Onyx values on a dark theme, `vellumInks` from `tokens.ts` on a light one (`#2f5a7e` / `#6a4682`, AA on every Vellum surface). Verdigris and amber are ThemeConfig inks already. `contrast.test.ts` holds both themes' syntax inks to 4.5:1, and `syntaxPalette.coverage.test.ts` fails if a supported language emits a tag with no rule.

Strings are verdigris rather than sage because sage (the theme's `textDim`) and mute are near twins: on Vellum `#6d5e4b` against `#6f5f4a`. Strings and comments sit side by side constantly, so they need inks that read apart; sage goes to numbers and constants instead.

**Accepted, by design (#525): on Vellum, numbers and constants (sage) and comments (mute) are near twins.** They read almost the same, and that is not a bug to fix: it is the price of strings and comments reading apart, the pair that sits side by side far more often. Don't move numbers or comments to another ink to "fix" it without updating this section.

A changed word in the diff (`.wd-add` / `.wd-del`) is painted in the text ink, not its syntax ink: on the word fill the syntax inks fall under AA (verdigris, the string ink, falls below 4.5:1 on Vellum), the text ink doesn't. Search matches follow the same rule.

---

### 1.3 The surface ladder (owner, 2026-12-01)

The owner's feedback on v0.4.169: in Vellum everything shared one beige tone (bar, rail, status bar, Companion, the canvas and the terminal), the card's border was strong, and the terminal was the *darkest* surface when it should be the lightest. He asked for the depth of his reference prototype, in every theme. So every theme paints five grounds, from the frame inward:

| Step | Token | Paints |
|---|---|---|
| **chrome** | `--color-octo-chrome` | the window bar, the rail, the status bar |
| **companion** | `--color-octo-companion` | the Companion (and its sticky foot) |
| **well** | `--color-octo-well` | every mode's canvas: the body row behind the rail and the Companion, the empty-project layer, Talk's exit wash |
| **card-head** | `--color-octo-card-head` | the strip at the top of a card: Run's session tabs, Review's file header and hunk header, Direct's stage header |
| **card** | `--color-octo-card` | a card's body: the terminal (`terminal_bg`), Talk's composer and asks, Review's diff, Direct's focus pane, decision card, brief card and stage line, Settings' cards |

**One formula** (`themeStore.deriveSurfaceLadder`), from the theme's own fields, so a hand-written `theme.json` gets a ladder too: chrome = `bg`, card = `panel`, and the rest on the straight sRGB line between them (`mixHex`, which extrapolates):
- well = chrome + w · (card − chrome), with w = **0.6** on a light ground (toward the card) and **−1** on a dark one (as far below the chrome as the card is above it);
- companion = halfway from the chrome to the well;
- card-head = 40% of the way from the well to the card (the well washed over the card).

So on paper the card is the lightest thing on the screen (white in Vellum) and the well a lighter desk under it; in the dark the card is **raised** and the well a step deeper than the chrome. Near black a step has to be a whole one to read: at w = −0.5 (the first cut, reviewed on #1396) atelier's well sat 0.9 L* under its chrome and its Companion 0.3, one sRGB code, and the rail, the canvas and the Companion read as one black. In every theme `well < card-head < card` in lightness; the chrome sits under the well on a light ground and between the well and the card on a dark one. A card's edge is `--color-octo-card-edge`: the theme's text at the alpha that makes a **1.14** step on the card (`CARD_EDGE_STEP`, the reference's 7% ink over white), so it is equally quiet in every theme and never louder than the soft hairline. A card's lift is `--lift-card`: `0 4px 20px` + `0 1px 3px` in the theme's ink at 4% / 3% on a light ground, black at 24% / 18% on a dark one. Use the card recipe as `border border-octo-card-edge bg-octo-card shadow-[var(--lift-card)]`; dividers inside a card keep `hairline-soft`, and a control's resting edge keeps `border-strong`.

| Theme | chrome | companion | well | card-head | card | edge α | ΔL* chrome→companion, companion→well | well→head | head→card |
|---|---|---|---|---|---|---|---|---|---|
| atelier | `#0c0a08` | `#080706` | `#040303` | `#0a0907` | `#14110d` | 0.065 | −0.9, −1.1 | +1.6 | +2.7 |
| vellum | `#f2efe9` | `#f6f4f0` | `#faf9f6` | `#fcfbfa` | `#ffffff` | 0.07 | +1.7, +1.7 | +0.7 | +1.3 |
| mossbank | `#0a120c` | `#060e08` | `#020904` | `#08100a` | `#121b14` | 0.06 | −1.4, −1.4 | +2.1 | +4.7 |
| porcelain-indigo | `#0a0e1c` | `#060912` | `#020408` | `#080c18` | `#121830` | 0.06 | −1.7, −1.4 | +2.4 | +5.5 |
| ember | `#100806` | `#0b0504` | `#060202` | `#0e0705` | `#1a0e0a` | 0.065 | −1.0, −0.9 | +1.5 | +2.7 |
| dark | `#0a0a0b` | `#070707` | `#040403` | `#090909` | `#101013` | 0.065 | −0.8, −0.8 | +1.4 | +2.3 |
| midnight | `#0d1117` | `#090c12` | `#04070c` | `#0b0f15` | `#161b22` | 0.065 | −1.7, −1.4 | +2.4 | +5.3 |
| solarized-dark | `#002b36` | `#002630` | `#00202a` | `#032934` | `#073642` | 0.105 | −2.2, −2.7 | +4.1 | +5.7 |

**Quiet but perceptible.** The reference's own quietest step (its well to its card head) is 0.74 L*, its largest (chrome to well) 3.2. Every neighbouring step here, the Companion's two included, is at least 0.7 and under 6 (0.7 to 5.7; `surfaceLadder.test.ts`), which also pins the table, the ordering and AA: every text ink (text, text_dim, text_muted, accent; all eight inks in Vellum) clears 4.5:1 on every step in the seven AA-capable themes. **The terminal sits on the card:** every built-in theme sets `terminal_bg` = `panel` (`every_theme_paints_its_terminal_on_the_card`), except Solarized Dark, whose body text clears AA only on its own base03 (4.75:1 there, 4.11:1 on base02), so its terminal stays on `bg`. The other ground (PR 6b) is unchanged: `text` on `bg` reversed.

**Getting it to people who already chose a theme.** `theme.json` holds a whole copy of the palette picked, so a stored *built-in* takes this release's palette (`resolveStored`: a built-in is chosen by name, as the Appearance grid marks it); a theme under any other name is the user's own and paints as written. The pre-paint script restores the five grounds from the mirror (`octo:theme` carries `ladder`; atelier's and Vellum's own when there is no mirror), so a Vellum window never shows onyx chrome before the store runs.

## 2. Typography

```css
--font-serif: "Spectral", "Iowan Old Style", "Times New Roman", serif;
--font-sans:  -apple-system, "Helvetica Neue", sans-serif;
--font-mono:  "JetBrains Mono", "SF Mono", monospace;
```

| Role          | Family | Size | Weight | Style  | Tracking |
|---------------|--------|------|--------|--------|----------|
| Display       | Serif  | 28px | 400    | upright | −0.01em  |
| H1 Page       | Serif  | 22px | 400    | upright | −0.005em |
| H2 Section    | Sans   | 16px | 600    | normal | −0.005em |
| Body          | Sans   | 13px | 400    | normal | normal   |
| Small / Meta  | Sans   | 11px | 400    | normal | normal   |
| Label (`.octo-label`) | Sans | 10.5px | 600 | upper | 0.07em |
| Code / Mono   | Mono   | 12px | 400    | normal | normal   |

**Where each voice goes (Atelier, refined, #1352, §0):**
- **Spectral (upright)** — headlines (one per surface), ceremonial CTAs (the ones that start something), and a brief's text. Never italic (§9). The key phrase of model responses and the serif rail and header lines retire as their surfaces' PRs land. Placeholders are sans, with one exception: a field whose text is serif keeps its placeholder in that serif, which means a brief (Welcome, Direct, New project from a prompt) and the two editable headlines, the crew's name in the builder and the role's name in the role editor (`placeholderVoice.lint.test.ts` lists them).
- **Sans** — every label, control and sentence: body text, settings, messages, everyday buttons, and labels in the label voice.
- **Mono** — data only: paths, branches, ids, amounts, counts, keys, code, kbd, the terminal. Not labels. The mono eyebrow (`— Claude`, `WORKSPACE`) is being replaced by `.octo-label` surface by surface.

**Written content follows the same voices (decision, #1393).** Markdown a model or a file wrote (Talk's answers through `ChatMarkdown`, Review's preview and Quick View through `lib/markdownComponents.tsx`) is rendered in our voices, not its own: its large headings are serif, its prose sans, its code mono. Its small headings and table headers take the label voice, not the old brass mono eyebrow: Talk's h3 and table header, and the preview's h5 and table header, are `.octo-label` in sage (the author's words must read, so they sit a step above a label's mute); the preview's h6, the last step, keeps the label's mute. Brass is not spent on a heading somebody else wrote: it isn't live and it doesn't begin anything.

**Bundled faces.** The app ships its own faces as WOFF2 files in `src/assets/fonts/`, each declared with `@font-face` (`font-display: swap`) at the top of `styles.css`, with its SIL Open Font License 1.1 beside it: **Spectral** 400 and 500 (`OFL.txt`), **Fraunces** variable, for the wordmark only (`OFL-Fraunces.txt`), and **JetBrains Mono** 400, 500 and 700, v2.304 from the upstream release (`OFL-JetBrainsMono.txt`; owner, 2026-12-01). So the mono token resolves to JetBrains Mono on every Mac, installed or not, and the 0.6em advance that column math assumes (`terminalCellWidth`, the session line's named cells, the status bar) holds everywhere. Upright only; 600 (the editor's headings) resolves to 700. Every xterm surface measures its cell again once the face has loaded and refits (`lib/xtermFontLoad.ts`: Run's panes and Talk's process views), since xterm measures only once on its own; a Run pane also converts its line height again with the loaded face's height. `bundledFonts.test.ts` holds the faces, their files and their licenses. No other face is bundled, and none is added without the owner.

---

## 3. Spacing · Radii · Borders

- **Spacing scale (base 4):** `4 · 8 · 12 · 16 · 24 · 32 · 48`. Default gaps: 12 / 16 / 24. Premium breath: 24 / 32.
- **Radii (Atelier, refined, #1352):** `rounded-control` 6px (buttons, segments, chips, inputs, facts), `rounded-tray` 8px (a segmented control's tray), `rounded-pop` 10px (popovers, small cards, tickets, choice cards), `rounded-card` 12px (cards: the composer, the terminal, a file in Review), `rounded-sheet` 14px (sheets). Tokens in `@theme` (`--radius-*`), mirrored in `tokens.ts` as `radius`; new code uses them instead of `rounded-md/lg/[10px]`. **No pill-shaped controls**: a control is 6px, never `rounded-full` (a status dot is not a control).
- **Layout minimums (Talk's terminal seat):** `--talk-chat-min: 44rem` (the conversation keeps the composer at its natural width), `--talk-seat-min: 21rem` (about 40 terminal columns), `--talk-chat-floor: 18rem` (the narrowest the conversation goes, its composer bar wrapped). Mirrored in `tokens.ts` as `talkSeat`.
- **The Talk composer's room (#1714):** `--composer-min-h: 52px` (the draft's floor, one line), `--composer-auto-share: 0.45` (fitting the draft stops at this share of the canvas's height, then it scrolls), `--composer-max-share: 0.7` (the tallest a height dragged on its top edge goes), `--composer-sheet-share: 0.85` (the expanded draft's height). Shares, not lengths: the canvas is measured (`hooks/useCanvasBox.ts`). Mirrored in `tokens.ts` as `composerRoom`; read through `lib/composerRoom.ts`.
- **Shell spacing (2026-11-18):** `--shell-gutter: 8px` (`<main>`'s inset from the rail and from the Companion), `--shell-stack: 8px` (the window bar to the canvas, applied once since #1352), `--shell-foot: 8px` (the canvas column's bottom padding). Mirrored in `tokens.ts` as `shell`. The gaps between the app's standing surfaces go through these three, never through a spacing class of their own. See section 8, "Shell spacing".
- **Settings content column (2026-11-24, #1018):** `--settings-content: 720px`, the one max width every Settings pane renders in. Mirrored in `tokens.ts` as `settingsContent`. See section 8, "Full-screen rooms".
- **Hairline:** 1px in `--hairline`. Brass hairline: 1px in `--brass-dim` for active borders.
- **Brass rule: fully deleted (2026-07-11).** The 28px gradient divider (`linear-gradient(90deg, var(--brass), transparent)`), `.animate-brass-grow`, and `@keyframes brassgrow` are **removed from the codebase**, not just retired-for-new-surfaces — there is no legacy allowance left; `grep -rn "linear-gradient" src` returns only non-divider uses (a repeating-stripe running-bar texture, a scrim fade behind tool output, and `mask-image` edge-fades — none of them a rule/line). Use `--hairline` borders or spacing for visual separation; use the solid `--brass-line` token where an *active* connector is needed (see §6, §8).

---

## 4. Component recipes (copy‑paste)

### Buttons (Atelier, refined, 2026-11-30, #1352)

One component, five castings: `src/components/controls/Button.tsx`. Height 28px, 6px corner, sans 12.5/500, except the ceremonial one.

```tsx
<Button variant="ink" kbd="↵" onClick={send}>Send</Button>
<Button variant="ghost">Accept</Button>
<Button variant="quiet">Reject</Button>
<Button variant="raised" icon={MessageSquarePlus}>New chat</Button>
<Button variant="ceremonial" kbd="⌘↵" disabledReason={why}>Begin the run</Button>
<IconAction icon={PanelRight} label="Hide the Companion ⌘\" pressed={open} onClick={toggle} />
```

| Casting | Look | For |
|---|---|---|
| `ink` | `ink-fill` ground, `ink-on` label | The one everyday primary of a surface: Send, Continue, Commit, Open terminal, Resume, Clone it, Open the folder. |
| `ghost` | `border-strong` edge, ivory | The secondary beside a primary, or a lone action in a card: Accept, Stop, Push, Re-run, Check again. |
| `quiet` | no edge, sage, `panel-2` on hover | Everything else: Reject, Back, Why?, Discard, Edit. |
| `raised` | `panel`, `hairline-soft`, `--lift-soft` | An action that floats on chrome: the window bar's mode action, Talk's suggestions. |
| `ceremonial` | upright serif 15.5px, 32px, `brass-dim` edge on `brass-ghost`, ivory | Starts a run, a mission or a project. One per surface; the only casting that spends brass. |

- **The small size** (`size="sm"`): 24px, sans 12, for actions inside a 34px bar (a diff hunk's header in Review). Every casting but the ceremonial one has it.
- **Disabled says why.** Pass `disabledReason`: the button stays focusable, is `aria-disabled`, keeps the reason as its `title` (a natively disabled button fires no mouse events in WebKit, so its tooltip never shows) and ignores clicks. Say the reason in a line beside it too. An everyday casting drops to 45%; the ceremonial one keeps its frame in mute ink on a hairline with no fill (no opacity on the whole button, #585).
- **The icon button** (`IconAction`, or `ICON_BUTTON_CLASS`): 28px, mute, `panel-2` and ivory on hover, while pressed or while its menu is open. Always a `title` and an `aria-label` (the component takes one `label` for both).
- **One focus ring** (`FOCUS_RING`): 1.5px brass, 2px off the control.
- `buttonClass(variant, off)` gives the same casting to an element that can't be a `<button>`.
- Every surface of the epic is cast (the sweep, PR 13, did the rest). The genesis block keeps its own CTA and quiet framed actions (`genesisStyles.ts`), the Welcome desk's grammar.

### Label
```tsx
<span className="octo-label">Companion</span>
```
Sans 10.5px, 600, uppercase, 0.07em, mute (`src/styles.css`, in the components layer so a utility on the same element wins). Names a group or a value; used sparingly. It replaces the mono eyebrow (`font-mono text-[10px] uppercase tracking-[0.25em]`), which survives only on surfaces whose PR hasn't landed.

### Chip (Atelier, refined, #1352)
```tsx
<Chip icon={GitBranch} title="feat/checkout-webhooks">feat/checkout…</Chip>
<Chip title="Opens the pull request in the browser" onClick={openPr}>#128</Chip>
```
Data only: a branch, a ticket key, a count, a file, a key binding. Mono 11px on `panel-2`, 6px, no border, 2px 7px (`src/components/controls/Chip.tsx`). Its ink is sage; `strong` makes it ivory, for the one value that should read first among its peers (Account's Pro plan beside Free). Never recolour it with a class: its own ink class would compete. Not clickable unless it is a `<button>` with a `title` (the component requires one with `onClick`). Never a rounded pill.

### Segmented control (Atelier, refined, #1352)
```tsx
<SegmentedControl ariaLabel="Tab width" size="sm" value={w} onChange={setW}
                  options={[{ value: "2", label: "2" }, { value: "4", label: "4" }]} />
```
Tray: `panel-2`, 1px `border-strong`, 8px, 2px padding (`SEGMENT_TRAY`). Segment: 26px (`sm` 22px), 6px, sans 12.5/500, mute, ivory on hover. Chosen: `panel`, `hairline-soft`, `--lift-soft`, ivory (`segmentClass`; an option's `activeClass` can recolour its ground and ink, as the builder's API / CLI substrate does). A radiogroup with one tab stop; the arrows and Home / End move and choose, and wrap. With `moveOnly` they only move focus, and Space, Enter or a click chooses: for a choice with a side effect beyond the screen. In Settings, `Segments` (every row's segments and Usage's Period and Mode) and the Editor's tab width are move-only, like the theme grid; the controls of a form that saves nothing until its own Save choose on the arrows, since they only change the form on screen: the MCP server form's type, sign-in and transport, and the Routines editor's Schedule, Interval unit, Workspace and Time. Elsewhere the code decides per control; `moveOnly` is set only where choosing writes at once (Settings' `Segments`, the Editor's tab width). `fill` stretches 5+ options across the width (or two across a narrow column: the Review navigator's head). An option may carry its own `ariaLabel` (an icon-only segment, or a label with a count that sheds) and its own `tour` id, and its `label` may be a node (Review's `Since base` with its shedding count). Options may carry a lucide `icon`. Not navigation: the window bar's mode switcher is the one segmented tablist, and it shares the look through `SEGMENT_TRAY` and `segmentClass`. No mono caps, no brass fill.

### Switch (Atelier, refined, #1352 PR 8 and PR 12)
```tsx
<label className="flex items-center gap-1.5 text-[12.5px] text-octo-sage">
  <span aria-hidden className={gateMarkClass(gated)}>⟜</span> Gate
  <Switch checked={gated} onChange={setGated} ariaLabel="Approval gate" />
</label>
```
An on/off control with no text of its own, 30×18 (the prototype's `.switch`; one component, `Switch` in `src/components/controls/Switch.tsx`: the Settings PR made it, Direct, the mission wizard and the PR composer reuse it, and the sweep moved it to the primitives; `settings/shared.tsx` re-exports it). Off: a `border-strong` edge (the control's boundary, 3:1), a sage knob. On: a brass-dim edge on brass-ghost and a brass knob, the one brass detail, because an "on" switch is the chosen thing. The knob slides on `--ease-octo`; reduced motion makes it instant. Its label is text beside it (wrap both in a `<label>`) and `ariaLabel` names it. Beside a gate switch the `⟜` is brass only while the gate is on and mute while it is off (`gateMarkClass` in `lib/directStyles.ts`), so an ungated stage never shows a gate mark in brass. It replaces the retired `TogglePill` (a mono caps chip that filled with brass): the Direct gate toggles and the builder's approval gate since PR 8, the mission wizard's sharing list in PR 10, the PR composer's Draft in PR 13.

**Choice chips** (a stage's tools and MCP servers in the builder, `CHOICE_CHIP` in `lib/directStyles.ts`): several choices that can each be on, each a 6px chip in mono 11 with `role="switch"`. Off: a `border-strong` edge and mute ink. On: a brass-dim edge on brass-ghost with ivory ink, the chosen-thing pattern of a choice card. Never mono caps, never brass ink.

### Eyebrow label (retiring)
```tsx
<span className="font-mono text-[10px] uppercase tracking-[0.25em] text-octo-brass">
  — Claude
</span>
```
Being replaced by the **Label** above as each surface's PR of #1352 lands. Don't add new ones.

### Key phrase (retired, #1352 PR 5)
The serif lead sentence of a Talk answer is gone: an answer reads as one sans body (below). Serif is for a surface's headline and its ceremonial CTA only. Don't bring it back.

### Talk turns: the ask, the work, the answer (2026-11-24; refined 2026-11-30, #1352 PR 5)

A long Talk thread reads in three registers, so whose turn is whose shows at a glance. The column is 720px, centred, the composer card pinned under it.

| Register | Treatment | Brass |
|---|---|---|
| **The ask** (the director's turn) | a `panel-2` block, 12px corner (`rounded-card`), no border, set to the right (`ml-auto w-fit max-w-[84%]`); a slim header with the turn's actions (on hover and focus) and the time | none |
| **The work** (narration + tool calls) | one hairline on the left; narration lines and one ledger row per call hang from it; a round of more than five calls folds into one summary row | none |
| **The answer** | flush on the canvas; the model's name in a quiet mono line (10.5px, mute), then the body in sans 14/1.6 ivory; the usage footer in mono 10.5 mute | inline code only, as in any prose |

The side says whose turn it is, so the ask has no eyebrow; brass is not spent on either turn.

```tsx
{/* The ask — ChatMessage, user branch */}
<article data-role="user" aria-label="You, 14:02"
         className="ml-auto w-fit max-w-[84%] rounded-card bg-octo-panel-2 px-[13px] pb-2.5 pt-1.5">
  <div data-turn-header className="-mr-1.5 mb-0.5 flex h-6 items-center justify-end gap-2">
    <div className="flex items-center">{/* RowActions, opacity-0 until hover/focus */}</div>
    {/* turnTime / turnTimeFull: English and 24-hour, never the system locale */}
    <time dateTime={iso} title={turnTimeFull(iso)}
          className="octo-tabular mr-1.5 font-mono text-[10px] text-octo-mute">14:02</time>
  </div>
  <div className="whitespace-pre-wrap break-words text-[14px] leading-[1.55] text-octo-ivory">{text}</div>
</article>

{/* The answer — ChatMessage, assistant branch */}
<article data-role="assistant" aria-label="Opus 5.5" className="relative flex flex-col gap-1.5">
  <div data-answer-model className="flex h-6 items-center font-mono text-[10.5px] text-octo-mute">Opus 5.5</div>
  <div data-answer-body className="text-[14px] leading-[1.6] text-octo-ivory"><ChatMarkdown … /></div>
</article>

{/* The thread is <section aria-label="Conversation">; each turn is an <article>.
    An answer's actions sit last inside its own article. */}
{/* The work — chat/WorkBlock.tsx */}
<article aria-label="Work, 3 tool calls" className="flex flex-col gap-0.5 border-l border-octo-hairline pl-3">
  <div className="py-1 text-[12.5px] leading-[1.55] text-octo-sage">Let me find where …</div>
  <div role="group" aria-label="3 tool calls">
    {/* one ToolCallCard ledger row per call */}
  </div>
</article>
```

**States of the thread** (spec §4.3): *empty*, the Watcher Octo (56px), the serif headline **Begin a conversation.**, one sans line and three starters as raised buttons; *loading*, the label "Opening the conversation…" and four static skeleton bars (`panel-2`) in the column's shape, fading in after 120ms so a fast open never flashes them; *error*, a `panel` card with a 2px rouge left edge (`ErrorBlock`): an alert icon, what happened (sans 13/600 ivory), what is kept (sage), the provider's text in mono mute, one ghost action for its kind. A turn's row actions are 24px icon buttons in the icon-button look (mute, `panel-2` and ivory on hover). The "Latest" jump is a raised 28px button, never a pill.

### Tool call (a ledger row)
A resolved call is a row, never a card: no border, no fill, 24px high, on the work block's hairline. The chevron is always the last column, so a round's chevrons line up.
```tsx
<div className="octo-ledger flex h-6 items-center gap-1 rounded px-1.5 -ml-1.5">
  <div role="button" aria-expanded={open} aria-label="READ auth/middleware.ts"
       className="octo-ledger-head flex min-w-0 flex-1 items-center gap-2.5">
    <Eye size={12} strokeWidth={1.75} className="text-octo-mute" />            {/* iconForTool, with a title */}
    <span className="min-w-12 font-mono text-[9px] uppercase tracking-[0.2em] text-octo-mute">READ</span>
    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-octo-sage">auth/middleware.ts</span>
  </div>
  <span className="octo-ledger-actions">{/* 12px icons with a title, shown on row hover/focus */}</span>
  <ChevronRight size={11} aria-hidden className="text-octo-mute" />
</div>
```
`ToolCallCard` writes this with inline styles (it renders beside react-markdown, where Tailwind's cascade leaked once), and they hold tokens only: `var(--color-octo-*)` and `var(--font-mono)` / `var(--font-sans)`, never a literal. The whole-row hover wash, the actions' reveal and the inset focus rings live in `styles.css` (`.octo-ledger`, `.octo-ledger-head`, `.octo-ledger-actions`, `.octo-ledger-action`). The row's actions (Send to terminal, Open in editor, Reveal in Finder) are titled icons that keep their room while hidden, so nothing moves; they turn brass on hover. A **running** call (`LiveToolCard`) is the same row with a 6px verdigris status dot sitting on the hairline, pulsing on `.octo-stage-pulse` + `.octo-stage-pulse-running` (static halo under reduced motion; running work is never brass), placed exactly where its resolved row will land, so it settles in place. A resolved call that **failed** keeps that dot, rouge, and adds a rouge mono meta after the summary (`exit 1`, `timed out`) with a `title` in words; a **denied** one gets the same two marks in mute (`denied`); a pass gets neither, so twenty good calls carry no noise. A folded round's count says what its rows can't: `6 tool calls · 1 failed` (rouge) `· 1 denied` (mute). Status colours only: never brass for a verdict. A command's label leaves out a leading `cd` to the conversation's own workspace (`withoutWorkspaceCd`), and its opened row shows the whole command in sage mono above the output. A round of more than five calls folds into one summary row once its turn has ended, never while it streams, and always as one tree (the rows stay under the same `Reveal`). The `§` prefix is retired: the tool identity is a `lucide-react` icon from `src/lib/roleIcons.ts` (`iconForTool`), always with a `title`. Same icon recipe for Direct focus-pane journal lines and role eyebrows (`iconForRole`).

### Composer card (Atelier, refined, #1352; Talk since PR 5)

The one card where the user says what they want (spec §3.1). Talk's is `chat/Composer.tsx`; the Welcome desk, Direct and New project › From a prompt share the frame.

```tsx
<div data-tour="talk-composer"
     className="rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)]
                focus-within:border-octo-border-strong">
  <textarea className="block min-h-[52px] w-full resize-none bg-transparent px-4 pb-1.5 pt-3.5
                       font-sans text-[14px] leading-[1.5] text-octo-ivory placeholder:text-octo-mute"
            placeholder="Ask anything.  @ file · / skill · $ command" />
  <div className="octo-composerbar flex flex-wrap items-center gap-x-0.5 gap-y-1.5
                  border-t border-octo-hairline-soft px-2.5 py-2">
    <ModelPicker variant="fact" … />  <EffortSelector />  <PermissionModeControl … />
    <IconAction icon={Paperclip} label="Attach an image" />  <IconAction icon={CircleHelp} label="Shortcuts & input modes" />
    <div className="flex flex-1 basis-0 items-center justify-end gap-2">
      <ComposerEstimate … />   {/* mono 10.5 mute, a fixed slot with its own ladder */}
      <Button variant="ink" kbd="↵">Send</Button>   {/* crossfades to <Button variant="ghost" icon={Square}>Stop</Button> */}
    </div>
  </div>
</div>
```

- **Text:** sans 14/1.5 for a message; serif 17/1.5 only for a brief. The placeholder is mute and reads in the text's voice: sans for a message, serif for a brief (the only serif placeholders are a brief's and the two editable headlines', the crew's name and the role's name; §2).
- **Its room (Talk, #1714):** the draft grows with its text from one line to `--composer-auto-share` of the canvas, then scrolls inside; it goes back to one line once sent. The card's **top edge is its resize handle**: a horizontal `separator` over the hairline, clear of the corners, `row-resize`, its 2px line `brass-faint` on hover and `brass-dim` while focused (the focus ring's brass); drag or ↑ / ↓ (⇧ finer) from one line to `--composer-max-share`, double-click (or ↵) to fit the draft again; kept per window. A discrete height change glides (`.octo-glide-height`); typing and dragging never do. **Expand the draft** (`Maximize2` in the bar, `⌘⌥E`) opens the same text and caret in a sheet (`SHEET_FRAME`, the canvas's width, `--composer-sheet-share` of its height): the label "Draft", the hand-off's line when there is one, the draft, a foot with Done (ghost) and Send (ink, `⌘↵`; ↵ is a new line there). A seeded brief (Test this ticket, a hand-off) opens to the cap, scrolled to its top, the caret at its start.
- **The bar** reads left to right: facts and selectors, icon actions, a spacer, the estimate, exactly one primary. It wraps as one group; the primary keeps the right edge. A card that starts a run takes the ceremonial CTA instead of Send.
- **Lines around it, not in it:** the offline line and the budget line sit above the card in `Reveal`s; the history hint ("History · ↑↓ to navigate · Esc to exit") sits under it only while ↑ / ↓ walk the history. No standing hint line: the keys live in the help popover.
- While a turn runs the draft dims to 60% and waits; Stop stays at full ink.
- **Its popovers' active row** (`@`, `/`, `$`): an inset 2px brass edge on the panel ground and ivory text (`ACTIVE_ROW`), the other rows sage. Never a `panel-2` fill alone: on `panel` it reads at about 1.05:1.

### Selector (Atelier, refined, #1352)

A setting whose value is one of a list, read at rest and changed one click away (spec §3.2): `controls/Selector.tsx` puts an `OptionList` (`controls/OptionList.tsx`) in the keyless `Fact`'s popover.

```tsx
<Selector icon={Gauge} label="Effort" value={effort} onChoose={setEffort}
          title="Effort: how much the model reasons, and how long it may answer"
          options={[{ value: "swift", label: "Swift", help: "Short answers, least reasoning.", title: "…what it sends" }, …]} />
```

- **At rest:** the option's own icon if it has one (the mode's `Eye` / `Hand` / `PencilLine`), else the selector's; the value in sans 12.5 ivory; the chevron. The key starts the accessible name (`Effort: Standard`) and heads the popover in the label voice.
- **The options:** a radiogroup, one tab stop; a brass check on the current one (the popover's one brass, with the open icon), the label in sans 13 ivory and one line of help in sage under it; a longer tooltip on each. The arrows move and wrap (Home / End jump) and never choose; Space, Enter or a click chooses, closes and gives the focus back to the selector. ↑ / ↓ on the closed selector opens it.
- The model picker is a selector drawn by `ModelPicker variant="fact"` (`Cpu`, the model's name, the chevron), because its list is long and lives in a portal; `factTriggerClass(open)` gives it the same frame.

### Sheets, dialogs and palettes (Atelier, refined, #1352 PR 13)
```tsx
<ModalShell onClose={close} ariaLabel="Import a crew" panelClassName="w-full max-w-[720px]">
  <div className={`${SHEET_FRAME} flex max-h-[84vh] flex-col`}>
    <SheetHead onClose={close}><span className="octo-label">Import a crew</span></SheetHead>
    <div className={SHEET_BODY}><SheetTitle title="Bring in a crew" lead="Nothing runs on import." /></div>
    <SheetFoot keys="⌘↵ add · Esc close"><Button variant="quiet">Cancel</Button><Button variant="ink">Add</Button></SheetFoot>
  </div>
</ModalShell>
```
Everything in a `ModalShell` sits on **one frame** (`SHEET_FRAME`, `lib/sheetStyles.ts`): `panel`, the theme's `border`, `rounded-sheet` (14px), `--lift-float`, over `.octo-scrim`. Inside, structure is the `hairline-soft` line between head, body and foot; never a box in a box (a card inside a sheet sits on `bg` so it recedes: a crew's stage, a reset mode, a clip).
- **A sheet** (spec §3.6): `SheetHead` (52px; what it is about in the label voice, a chip or a step index; Close as an `IconAction`, *Close  Esc*), the body with one serif 24px headline (`SheetTitle`, `SHEET_HEADLINE`) and one sans line, `SheetFoot` on `bg` (mono key hints at the left in sentence case, then the actions, the primary last). For a surface with its own work: the PR composer, a crew import, the role editor, What's new, the update alert, History, commit history.
- **A dialog** (`DIALOG_SHEET` at 360–420px, 20px padding): one question. `DIALOG_TITLE` sans 15/600 (a dialog asks; it has no headline), `DIALOG_TEXT` sans 13 sage, fields on `border-strong` (`FIELD`, `FIELD_LABEL`; `FIELD` gives every placeholder sans, a mono field's included), `DIALOG_ACTIONS` right-aligned: Cancel quiet, the primary ink. **A confirm's safe answer is its primary** where there is one (keep the sandbox, keep the session, leave the secret out): ink and focused, the risky one the ghost beside it. A destructive confirm (`ConfirmDialog`) casts its confirm ink and says what it destroys in the label and the sentence, never in a colour alone; there is no rouge button.
- **A palette** (`PALETTE_FRAME`, top-anchored): the key that opened it in mono, a sans 14 query (`PALETTE_QUERY`, `PALETTE_INPUT`), rows in sans 13 (`PALETTE_ROW`: a 15px lucide icon or a mono monogram, mono 11 meta, a mono key on `panel-2`), cmdk's group headings in the label voice, a foot of mono key hints (`PALETTE_FOOT`). The keyboard's row is marked like the composer popovers' (`ACTIVE_ROW`): an inset 2px brass edge, ivory ink, no fill, the row's icon brass. A row whose own `aria-selected` says so (cmdk's, the file finder's) takes it from `aria-selected:` variants on `PALETTE_ROW`, and its icon from `group-aria-selected/palette-row:` (`PALETTE_ICON`, `PALETTE_ICON_ON_SELECTED`); a hand-rolled list uses `paletteRowClass(active)`, one ink each way. Never mark a row from a rule in `styles.css`'s components layer: the utilities come after it, so the row's own ink wins. `.octo-palette` only gives cmdk's group headings, which no class reaches, the label voice.
- **Never:** glyph boxes or text glyphs as icons (`❦`, `◇`, `▸`, `↗`, `✓`, `▾`; arrows are icons), mono caps eyebrows, serif rows, serif placeholders (except a brief's and an editable headline's, §2), `shadow-2xl`, a `brass-ghost` row wash, `rounded-xl` frames, a runtime-injected `<style>`.
- **Toasts** are the same family at the corner: a `panel` card, `rounded-card`, `--lift-float`, `.octo-rise-in`, the level's icon in its ink (info mute), title sans 12.5/500, body sans 12 sage, an action as a ghost `Button`, Dismiss as an `IconAction`.

### Solid connector line (traversed vs. pending)
```tsx
<span
  className={`h-px w-7 transition-colors duration-[280ms] ${
    traversed ? "bg-[var(--brass-line)]" : "bg-octo-hairline"
  }`}
/>
```
This replaces the retired brass-rule/gradient recipe everywhere a "flow has passed through here" signal is needed (Direct run-track, builder review-loop edges). No gradient, no grow animation — the color itself is the state; width transitions on the connector's own color property.

### Found-match wash & inverted seal (search hits in text)

For marking occurrences inside a body of text — editor find-in-file today, and the pattern to reuse for any future "N hits, you're on this one" surface.

```css
/* every hit */
background: var(--octo-match);                        /* accent, alpha solved per theme */
box-shadow: inset 0 0 0 1px var(--octo-match-ring);
border-radius: 2px;
color: var(--octo-match-ink);                         /* also on descendants */

/* the one you're on — an inverted seal, not a stronger wash */
background: var(--octo-match-current);                /* solid accent */
color: var(--octo-match-current-ink);                 /* the theme's own background */
box-shadow: none;
```

Three rules make this work, and they generalise:

1. **Separate the current item by weight, not by alpha.** A wash and a slightly-stronger wash are indistinguishable. A wash versus a solid inverted chip is unmistakable, and it survives any palette because the ink is the theme's own background.
2. **The wash alpha is solved, never picked.** Contrast is a ratio of luminances, so one alpha is not one appearance: the same 23.5% is a 1.50 contrast step on atelier's onyx and only 1.35 on vellum's cream. `solveMatchWashAlpha()` in `lib/contrast.ts` returns the smallest alpha clearing a 1.50 step against the active background — 23.5% atelier through 31% vellum. **Any future translucent overlay whose job is to be *noticed* should be solved the same way rather than hardcoded.**
3. **A wash must own its foreground.** Laying a wash over text costs whatever sits on it ~34% of its contrast. Body text absorbs that (16.82 → 11.18); deliberately dim text does not (comments: 3.35 → 2.23, i.e. *worse than not highlighting at all*). So the mark sets `color` explicitly — on itself **and its descendants**, since a syntax span can nest inside it and `color` inherits.

Tokens live in `styles.css` (atelier fallbacks) and are written per theme by `themeStore`. They are the only **opaque** colours derived there, so they are the only ones gated on the theme's hex actually parsing — a malformed value would be a solid slab over the content rather than a faint tint.

### Ambient occurrence wash (the symbol under the caret)

The quiet sibling of the found-match wash above, and the rule it teaches is when *not* to reach for the accent. A search hit was asked for; an occurrence highlight paints itself every time the caret lands on a word. A layer that appears unbidden gets a **neutral** wash derived from the theme's text colour, no ring, and no foreground repaint — the reader is still reading this code, and syntax colour is worth more than a guaranteed step against a 10% tint.

```css
/* every use of the symbol under the caret */
background: var(--octo-symbol);                       /* text colour @ 10% — neutral */
border-radius: 2px;

/* the one that is its definition — at most one per file, so brass is earned */
background: var(--octo-symbol-def);                   /* accent @ 10% */
box-shadow: inset 0 -1px 0 0 var(--octo-symbol-def-ring);

/* ⌘/Ctrl-hover target for go-to-definition */
text-decoration: underline var(--octo-symbol-link);   /* accent */
text-underline-offset: 2px;
cursor: pointer;
```

1. **Frequency decides the palette.** Brass is surgical because it is rare. An accent spent on something that fires on every cursor move stops reading as an accent everywhere else in the app. Spend it on the *one* occurrence that is the definition instead.
2. **Unbidden layers don't repaint text.** The rule above ("a wash must own its foreground") applies to a wash the user asked for. This one is pinned low enough — a fixed 10%, deliberately *not* solved — that the syntax colour underneath survives it intact.
3. **Two ambient layers never share a screen.** The occurrence highlighter stands down whenever a find query is live, because two washes over the same text read as one broken one.


### Margin marker (a rendered block pointing back at its source)

For any surface where a *derived* view needs to point at the *authored* thing behind it — today the REVIEW Markdown preview naming the source line of the block under the pointer. One marker exists per pane, not one per block: a single absolutely-positioned button, moved to the hovered element's offset inside the document wrapper.

```tsx
// top = block.getBoundingClientRect().top - body.getBoundingClientRect().top
<div ref={body} className="relative …">   {/* content, not the scroller */}
  {rendered}
  <button
    className={`absolute -left-8 z-10 rounded-[4px] border px-1.5 py-0.5 font-mono
                text-[9px] leading-none tabular-nums text-octo-brass
                ${shown ? "opacity-100" : "pointer-events-none opacity-0"}`}
    style={{
      top,
      background: "var(--brass-ghost)",
      borderColor: "var(--brass-quiet)",
      transition: "opacity 220ms cubic-bezier(0.2,0.8,0.3,1)",
    }}
  >{line}</button>
</div>
```

Four rules:

1. **Reserve the gutter on the scroller, not the block.** The pane pads `pl-11`; the marker sits at `-left-8`. A negative offset inside an `overflow-x` box (a `<pre>`, a table wrapper) gets clipped — so the jump attribute goes on a plain wrapper, never on the scrolling element itself. Measure with `getBoundingClientRect()` against the wrapper, **not `offsetTop`**: a `<tr>`/`<td>`'s `offsetParent` is its `<table>`, so `offsetTop` would be the row's position inside the table.
2. **One marker, kept mounted — and reachable.** It fades rather than unmounting, so it never appears or disappears abruptly (§6), and hovering across blocks moves one element instead of mounting dozens. **The gutter it sits in belongs to the pane, not to any block**, so the pointer must cross non-block space to reach it: dismiss only on the pane's `mouseleave`, never on "the pointer isn't over a block". A hidden marker is inert, so dismissing early makes it impossible to click. Hide it whenever the document reflows — on a content change *and* via a `ResizeObserver`, since a pane animating between layouts, a window resize or a late-loading image all move the blocks while the pointer sits still and no `mouseover` comes to re-measure.
3. **The quiet path is a modifier, the discoverable path is the marker.** The marker teaches the gesture on hover; `⌘`/`Ctrl`-click is the same action for someone who already knows. Never spend an unmodified click or a double-click on navigation inside selectable prose — those belong to selection and links.
4. **Numerals, not glyphs.** The marker is the line number in brass mono. No arrow, no connector — both are retired (§5).

### Selectable content islands

`<body>` is `user-select: none` (a native desktop feel). Any surface whose text a user legitimately wants to copy — chat, editor, run journals, the Markdown preview — opts back in with **`.octo-selectable`**. Do not re-derive this per component, and do not ship a read-only text surface without it: prose a user cannot copy reads as a bug, not as chrome.

### Status and error lines (`StatusLine`, #1898)

A status or error line is never cut off for good. Draw it with **`<StatusLine text=… className=… />`** (`src/components/StatusLine.tsx`), never with a bare `truncate`: folded it shows the first `lines` lines of the text (1 by default), and a screen reader hears those; when there is more, a 24px chevron opens the whole message in place (grid-rows glide, one text element throughout); the text is selectable. Pass `copy={() => statusReport(message, facts)}` **beside an error only**, with what an agent would need to act on it. `className` holds the line's voice and ink, `box` its place in the row; the buttons take one line of height, so the row never grows.

- Pass `summary` when the first line was written to stand alone, with the detail under it (a routine's outcome, a halt's cause): then only that line shows. Never for what a tool printed: `git push` names the remote first and the rejection second.
- Inside a region that is announced, take `line` and `actions` apart with `useStatusLine`, and keep `actions` outside it.
- In a clickable row, use `useSelectionGuard()`: `onMouseDown` on the row, and return early from its `onClick` when `selected(e)`. Text inside a `<button>` can't be selected in WebKit: use a `div` with `role="button"`, as Mission Control's cards do.
- Give it the error whole (`errorText(e)`), not its first line: folding is the line's job.

### Tour spotlight (guided tours — `TourOverlay`, 2026-10-30)

The one way to point at a piece of the real UI (What's new → **Show me**, and the clip recorder). Source: `src/components/TourOverlay.tsx`, `.octo-tour-spot` in `src/styles.css`, runner in `src/lib/tour/runner.ts`.

- **Scrim with a cut-out, one element.** `.octo-tour-spot` is a fixed box over the target (4px padding, 8px radius) whose `box-shadow: 0 0 0 200vmax` spread *is* the scrim — an onyx/80 wash, deeper than a sheet's `--scrim` so the cut-out reads — so the target shows through untouched. Its edge is a **1px `--brass-dim` outline**: hairline brass, no glow, no pulse (the single-beacon rule stands — a tour adds no beacon).
- **Glide, don't jump.** Moving between steps animates `top/left/width/height` on `--dur-standard` + `--ease-octo`; the overlay enters with `.octo-overlay-enter`, each caption crossfades with `.octo-fade-in`. Reduced motion: the global neutralizer collapses all of it to an instant move.
- **Caption bubble** — panel + hairline border, 300px, body sans 13px ivory, mono `2 / 4` counter, ghost **Back**, brass-ghost **Next**/**Done** (upright serif), a quiet `X` icon button with `title`. Anchored below the target, flips above when it would overflow, clamped 12px inside the viewport (`placeBubble`).
- **Look, don't touch.** A transparent click-catcher sits over the app; the interactive tour never performs a step's `action` (only the recorder does). Escape closes (captured, so the surface underneath doesn't also close), ←/→ page, focus is trapped in the bubble and handed back when the tour ends.
- Record mode (`window.__octoTour`, dev or `?octo-record=1`) shows the caption and counter only — no controls in the clip.

### Mode choice (2026-11-30, #1341)

A few ways to do **one** thing, exactly one chosen: how the Welcome desk begins (a crew on its own · step by step · think it through). Source: `src/components/genesis/ModeChoice.tsx`. It wears the segmented control's tray and segments (`SEGMENT_TRAY`, `segmentClass`), so the desk keeps one serif headline: the brief (#1925).

```tsx
<div role="radiogroup" aria-label="How to begin"
     className={`${SEGMENT_TRAY} mx-auto flex w-max max-w-full flex-wrap justify-center`}>
  <button role="radio" aria-checked title="…" className={segmentClass({ chosen: true })}>
    <Users size={13} aria-hidden className="text-octo-brass" /> A crew, on its own
  </button>
  <button role="radio" aria-checked={false} tabIndex={-1} title="…"
          className={`${segmentClass({ chosen: false })} aria-disabled:cursor-default aria-disabled:opacity-60 aria-disabled:hover:text-octo-mute`}>
    <Footprints size={13} aria-hidden /> Step by step
  </button>
</div>
```

- **A radiogroup, not navigation tabs.** It changes how one action behaves (its helper line, the prompt's placeholder, the CTA's phrase), never which surface is shown. Don't use it to switch views: that is the ModeSwitcher's job, and tabs stay retired.
- **Sans segments, 6px radius.** Each choice is a phrase with voice in sans 12.5/500 (`segmentClass`), in a 6px-radius segment inside the segmented control's tray on `panel-2`. Never serif (the brief is the desk's headline, #1925), never a pill, never uppercase mono. The tray is a control's boundary, so its border is `border-octo-border-strong` (3:1, WCAG 1.4.11), not the decorative hairline; `themePalette.drift.test.ts` holds every radiogroup to that.
- **One brass detail.** The chosen segment takes the `panel` ground, ivory ink, the soft hairline and `--lift-soft`; its icon turns brass. Everything else is mute, ivory on hover. No brass border, no brass fill.
- **Every choice has a `lucide-react` icon, a `title` and an `aria-label`.**
- **Honest about what can't be chosen.** A choice this Mac or this connection can't do stays in place, mute at 60%, `aria-disabled`, with the reason as its `title`; the helper line under the group says why in words and offers the way out. Never hide it.
- **Keyboard:** one tab stop (the chosen one); the arrow keys move and choose, wrap, and skip a choice that is off.
- **One helper line under it** (sans, sage, `aria-live="polite"`), crossfading through `<FadeSwap>` when the choice changes.

### Choice card, large (Atelier, refined, #1352, spec §3.7)

New project's four types. A radio in a `radiogroup` with one tab stop: `panel` with the soft hairline, `rounded-pop` (10px) and `--lift-soft` on the room; `border-strong` under the pointer; chosen: a `brass-dim` edge on `brass-ghost`, the icon brass. The icon sits in a 30px `panel-2` square (`rounded-control`) above the title (sans 13.5/600), then one sage line (12.5). The arrows move between cards; choosing has a side effect (it opens the details), so only Enter, Space or a click chooses. In a sheet the small form uses `bg` as its ground so it recedes on `panel` (the New mission PR).

### Fact with a popover (2026-11-30, #1341)

A fact the user should be able to read at rest and change or inspect one click away: what the crew runs on, the most it may cost, where it runs. Source: `src/components/genesis/Fact.tsx`.

```tsx
<Fact icon={CircleDollarSign} label="At most" value="$1.50" mono
      title="The most this build may cost" popLabel="At most"
      open={open} onToggle={toggle} onClose={close}>
  …the detail…
</Fact>
```

- **At rest:** a 14px `lucide-react` icon (mute), its key in the label voice (`.octo-label`, #1352) over its value (sans 12.5px ivory; mono 12px and `.octo-tabular` for an amount or a path). The value is always readable without opening anything: a fact is never an icon alone.
- **The keyless form (`keyless`, #1352):** when the value names itself (`Claude Sonnet 5.5`, not `$1.50`), the key is not shown and the fact is one 28px line, icon then value. The key still starts its accessible name (`Model: Claude Sonnet 5.5`) and heads its popover.
- **A selector (`caret`, #1352):** when the value is one of a list, a small `ChevronDown` (11px, mute) follows it.
- **It stays whole and alone.** The popover slides left just enough to stay inside what clips it (a narrow canvas, the window), never past its left edge, and narrows to the room when it is wider (`usePopoverFit`, measured from layout boxes so the entrance's scale doesn't skew it; the composer's help popover uses it too). Focus leaving the fact (Tab, a click on another control) closes it, so only one popover is ever open.
- **Its trigger** may take an `ariaLabel` when `label: value` doesn't say enough (`Permission mode: Edit freely`), `keyShortcuts` (its `aria-keyshortcuts`) and `onTriggerKeyDown` (a selector opens on ↑ / ↓). The `Selector` (above) is the fact for a list.
- **Open:** the button takes the `panel-2` ground and the soft hairline, its icon turns brass (the only brass), and the detail opens in a popover above it: `LIFTED_GROUND` (`--lift-float`), hairline, `rounded-pop` (10px), 292px wide (340px for a disclosure of paragraphs, `wide`), entering with `.octo-menu-enter` (`transformOrigin: bottom left`). The popover repeats the key as its heading, in the label voice, and is a `role="dialog"` with that name.
- **One at a time.** The host holds which fact is open. Escape closes it and returns focus to the fact; so does a click outside, unless that click put focus on another control (the prompt, a ticket), which keeps it. A `Listbox` inside keeps its own Escape.
- **A choice inside a popover** (the connections in **Runs on**) is a radiogroup with one tab stop: the arrow keys move between the options and wrap, Space, Enter or a click chooses. The arrows only move there, because choosing acts at once (it re-detects and closes the popover); the mode choice, whose choice only changes copy, moves and chooses.
- **A fact with nothing behind it is plain text** (`role="group"`), not a button that opens an empty popover.
- **A value that needs the user** (a required budget that is empty) reads in rouge, with the reason as the `title`.
- **No underlined links.** An action inside a popover, or beside a helper line, is the quiet framed action (`GENESIS_ACTION_CLASS`: a serif phrase in a hairline frame, 6px radius, sage ink, ivory on hover). The genesis block has no underlined text link.

---

## 5. Signature details — structural glyphs and active patterns

> **Decorative flourish retirement (2026-06-16), extended by the Direct beauty redesign (2026-07-11):** the brass *rule* divider, the `✦` flourish, `§` as a typographic mark, and Roman numerals are **gone app-wide** — not just retired-for-new-surfaces. `⟶` is retired as both ornament *and* as the Direct run-track/Mission-Control connector glyph; it survives only at two sanctioned structural sites (below). See §9 (Minimalism doctrine) for the replacement principles.

| Detail        | Status | Where to use                                                        |
|---------------|--------|---------------------------------------------------------------------|
| `&` in brass  | Active | One brass typographic accent (e.g. "Onyx & Brass") — typographic only; the product mark is **The Octo** (see "The Octo — mark & mascot" below), which replaced the interim `&` Welcome logomark |
| `⟜` in brass — structural | Active | Direct run-track / builder checkpoint gate — pauses the pipeline for human approval. Renders on the gate card's own header, not on a connector line. |
| `⟲` in brass — structural | Active | Loop badge (`⟲ {iter}/{max}`) on a looping run-track card, and the builder's review-loop edge pill. |
| `§`           | **RETIRED (app-wide, 2026-07-11)** | Was: tool call cards (`§ READ`), Direct focus-pane role headers (`§ PLANNER`), the Welcome logomark, Markdown export tool headings, the Composer/SlashMenu skill chip, the CommandPalette settings glyph, `@path` mention fences, EditorBinaryPane. All replaced by a `lucide-react` icon (`src/lib/roleIcons.ts` `iconForRole`/`iconForTool`, or a one-off like `FileWarning`/`Slash`) with a `title`, or dropped outright where the surrounding fence/label already carried the meaning. `grep -rn "§ " src` should only match doc comments citing a spec section number (`§4.1`), never a rendered string. |
| Roman numerals | **RETIRED (app-wide, 2026-07-11)** | Was: multi-step wizards (`I · II`), Direct run-track stage numbers, Mission Control's micro-track. All wizards (`NewProjectFlow`, `WorkspaceCreator`, `AddProviderDialog`) now render plain arabic (`STEP 1 OF 2`, `1 · 2`); run-track/Mission-Control position numbers are arabic in the mono meta line (`3 · sonnet · api`); the miniature run shape is `StageDots` (below), not numerals at all. |
| `⟶`           | **RETIRED as ornament and as the Direct connector/Mission-Control micro-track glyph.** Sanctioned structural survivors (nowhere else): `InlineTicketPicker`'s input prompt, `HunkRail`'s focus marker. The Composer's send glyph retired with the Talk PR of #1352 (Send is the ink button `Send ↵`; arrows are icons); `CLAUDE.md` takes the shorter list in the epic's sweep. | Do not add anywhere else. Flow between stages is now drawn as a **solid 1px line** (`--brass-line` traversed / `--hairline` pending) — see §6, §8. |
| Gradient lines | **BANNED — solid ink only.** Any `linear-gradient` used *as a rule, divider, or connector* is forbidden, full stop (not just "retired for new surfaces"). `.animate-brass-grow`/`@keyframes brassgrow` are deleted; the completion sweep (`.octo-sweep`) is a solid brass line, not a gradient streak. Radial/mask washes (`OverlayRoom`, `WelcomeScreen` background, `WorkContextPanel` edge-fades) are surfaces, not lines — untouched. | n/a |
| `StageDots` + the single beacon | **Active — the new signature mechanics.** `StageDots` (`src/components/direct/StageDots.tsx`) is the universal micro-track (5px dots, one per stage) replacing every bespoke shape line and the roman-numeral track. Dot colours: done verdigris, running verdigris + faint `--verdigris-strong` halo, awaiting gate brass, failed rouge, stalled amber, pending hairline — a running stage is never brass, so five busy crews put no brass on screen. `tone="shape"` (launcher tickets) paints every dot sage; `tone="pager"` (What's new modal page indicator, statuses `seen` / `current` / `upcoming`) paints seen pages verdigris, the current page brass (the active mark) and upcoming pages hairline — never pass a run status to mark a page. Exactly one pulsing element per attention scope at a time (brass for needs-you anchors, amber on an amber halt's Resume, verdigris while a stage runs) (`lib/beacon.ts`'s `beaconAnchor`; fleet scope = the longest-waiting needs-you card, FIFO by `statusSince`) — see §6. | Launcher tickets, Companion, Mission Control, run history, Talk crew cards, What's new pager. |
| Italic phrases| Active — **upright only** | Ceremonial CTAs use upright serif phrases; placeholders are sans except a brief's and an editable headline's (italics banned app-wide; see §9) |
| `⟳` in **amber** (`--color-octo-warning`) | Active | Direct mode transient halt — awaits **Resume**. Amber = caution, never brass — its Resume pulses amber when it holds the beacon (`.octo-stage-pulse-warning`, §6). |
| Substrate colours | Active | Direct mode only — `api` in `--color-octo-state-blue`, `cli` in `--color-octo-state-purple`. On the run track and the builder's nodes the substrate is plain mono in its state ink, no pill (#1352 PR 8); the builder's substrate control tints its chosen segment. |
| `✦` flourish  | **RETIRED** | Never use. Not in any existing surface; do not introduce. |
| `◈`           | **RETIRED (2026-08-21)** | Was: the ContextHeader's active-ticket marker. Dropped with the eyebrow-and-name redesign — the type-tinted ticket key already marks the ticket, so the diamond was a second badge for one fact. `grep -rn "◈" src` should only match tests asserting its absence. |

---

## The Octo — mark & mascot

The brand mark is **The Octo**: a solid-brass octopus creature (dome head, two
negative-space eyes, four front arms, four muted back arms) defined canonically
in `src/components/icons/OctoMark.tsx` (`viewBox 0 0 64 66`). Spec:
`docs/superpowers/specs/2026-07-11-octopush-logo-brand-design.md`.

- **Colors:** body `--color-octo-brass`, back arms `--brass-line`, eyes
  `--octo-eye` (defaults to `--color-octo-bg`). Never recolor, add gradients,
  outline, rotate, or drop the eyes. The one exception is the macOS menu bar,
  which is system chrome: there The Octo is a monochrome **template** image
  (shape in alpha only, inked by macOS for a light or dark bar), with no brass.
- **Adaptive detail:** below 20px the back-arm row is dropped automatically.
- **States** (`<OctoMark state=…>`): `static` (icon placements), `idle`
  (floats/paddles/blinks), `working` (double tempo + eye scan), `pushed`
  (one-shot rise + brass halo, happy eyes), `blocked` (freezes, eyes at
  half-mast — stillness is the signal). All motion ≤2.5px, reduced-motion safe
  (`octo-m-*` keyframes, §6).
- **Placements:** app icon (`src-tauri/icons/source.svg`), Welcome hero (idle;
  72px on a Mac that wasn't connected at the last detection, 88px once it was:
  three quarters of its earlier 96/116px, so the desk under it is the focal
  point, #1341),
  status-bar live mascot (`useMascotState`: blocked > working > idle; it was the top bar's until #1352), Project
  empty state (idle), run-ledger completion moment (pushed),
  Settings/About/legacy-sidebar (static), dev favicon, and the **menu bar
  status item** (#718, `src-tauri/icons/tray/`): still poses of the rig, never
  animated — `idle` at rest, `working` with the eyes at the end of their scan
  and the first and third arms raised a full stroke (2.4u), `blocked` (needs
  you) with the eyes at half-mast — rendered by `scripts/tray-icons.py`.
  Being still, it never competes with the app's one beacon.
- **Canvas behaviors:** the TALK empty-state **Watcher** (gaze-follow ±2.4u + fidget
  cycle look/scratch/peek after 15s idle — `chat/OctoWatcher.tsx`) and the pinned
  **Player** (`OctoPlayer.tsx` — the shared phase machine + figure): role classes
  `octo-mascot--write/read/search/run` + `octo-mascot--pushed-beat`. Two adapters
  feed it: TALK (`chat/OctoStatus.tsx`, `roleForActivity` over streaming/liveTools/
  approvals, identity = workspace) and DIRECT (`direct/StageOctoStatus.tsx`,
  `roleForStage` over the stage's live journal + status, identity = stage;
  `done` beats, `failed` leaves quietly). Keep new roles to eye/arm tempo changes
  on the same six rig pieces — never add elements to the rig.
- **Wordmark:** "Octopush" in Fraunces via `.brand-wordmark` — brand surfaces
  only (welcome, settings header, about). Spectral remains the UI serif; body,
  sans, and mono roles are unchanged.
- The `§` glyph and the interim `&` logomark are fully retired as logos.

---

## 6. Motion

```css
--ease-octo:    cubic-bezier(0.2, 0.8, 0.3, 1);
--dur-quick:    220ms;
--dur-standard: 280ms;
--dur-slow:     320ms;
--dur-reveal:   600ms;   /* one-shot ceremonies: completion sweep, etc. */
--stagger-step: 45ms;    /* shared list-entrance stagger step (RunFlow, StageFlow cards) */
```

| Use case                  | Duration / easing                            |
|---------------------------|----------------------------------------------|
| Key phrase fade-in        | 280ms ease-out, staggered (eyebrow → key → body → tool) |
| Mode glide (Talk/Run/Review) | 320ms ease-in-out                         |
| Completion sweep (`.octo-sweep`) | 600ms cubic-bezier(.2,.8,.3,1) — solid brass line, no gradient |
| Workspace switch          | 260ms ease-in-out                            |
| Hover lift                | 180ms ease-out, `translateY(-1px)`           |
| Depth-of-field opacity (essence↔hover, band ink) | 180ms ease-out (`duration-[180ms]`) |

**Forbidden:** spring physics, bouncing, confetti, jittering icons, scale > 1.05, rotation animations.

**Reduce transparency (#1355).** macOS "Reduce transparency" (System Settings › Accessibility › Display) is honoured the way reduced motion is, but WKWebView doesn't support `prefers-reduced-transparency`. So the core reads `NSWorkspace.accessibilityDisplayShouldReduceTransparency` at launch and on `NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification` (`reduce_transparency.rs`), and every window mirrors it as `data-reduce-transparency` on `<html>` (`lib/reduceTransparency.ts`, from `main.tsx`). Style it with `html[data-reduce-transparency] …` next to a `@media (prefers-reduced-transparency: reduce)` twin, which stays for engines that support the query. Today one surface needs it: the sheet scrim (`.octo-scrim`), which drops its blur and takes `--scrim-dense`. A new translucent or blurred surface adds its own pair of rules.

### Reusable entrance primitives (use these — don't hand-roll)

| Class | Use for | Built from |
|-------|---------|------------|
| `.octo-overlay-enter` | modal/dialog backdrops (scrim fade) | fade · --dur-quick |
| `.octo-modal-enter` | dialogs, popovers, sheets | fade+scale 0.97→1 · --dur-standard |
| `.octo-menu-enter` | context menus | fade+scale 0.97→1 · --dur-quick |
| `.octo-fade-in` | tab/mode content crossfade | fade · --dur-quick |
| `.octo-pop-in` | status dots / small badges appearing | fade+scale · --dur-quick |
| `.octo-rise-in` | list rows appearing | fade+rise 4px · --dur-standard |
| `<FadeSwap swapKey>` | mutually exclusive view swaps (canvas states, pane modes) | exit fade 120ms → `.octo-fade-in` (`src/components/primitives/FadeSwap.tsx`) |
| `<Reveal open>` | expanding/collapsing regions (decision strips, sub-panels) | grid-rows 0fr↔1fr · --dur-standard (`src/components/primitives/Reveal.tsx`) |
| `.octo-glide-height` | a box whose height is set in px gliding to its next height (Talk's draft, #1714): put on for one discrete change (a send, a brief, a keyboard step, a reset), never while typing or dragging | `height` transition · --dur-standard · --ease-octo (the reduced-motion neutralizer makes it a jump) |
| `<MidTruncate text tail lead?>` | identifiers whose head AND tail disambiguate (branch names, paths) | CSS `.octo-midtrunc` — head ellipsizes, tail pinned, `…` seated flush by one shared observer; optional `lead` glyph inside the box (`src/components/primitives/MidTruncate.tsx`) |
| `.octo-demote*` / `.octo-status-*` | the demotion ladder — shedding meta as a band narrows | `@container` + animated `max-width`/`opacity` |
| `.octo-prov-pop` | hover/focus disclosure anchored to a chip (branch provenance) | fade+scale, kept mounted, `:focus-within` |
| `.octo-tabular` | every live numeric value (cost, %, mm:ss, counters) | `font-variant-numeric: tabular-nums` |
| `.octo-sweep` | one-shot **solid** brass line sweep (Direct run-completion moment only; no gradient) | width 0→100% · --dur-reveal |

### Elision doctrine — middle truncation and the demotion ladder (2026-08-21; born in ContextHeader)

Two mechanics for any band that mixes elastic text with atoms that must stay whole. Reach for them before inventing a one-off.

**E1 — Middle truncation for identifiers.** `truncate` keeps the head and throws away exactly the part that tells two similar strings apart: `…-per-shard-copy` and `…-per-shard-guard` both render as `intermittent-component-not-…`. `<MidTruncate>` keeps both ends and elides the middle instead. CSS does the layout (`.octo-midtrunc`, `white-space: nowrap`) — the head ellipsizes into whatever room is left and the tail is pinned — and one measured pass then seats the `…` flush against the tail (`seatEllipsis`, #750): once the head overflows it is cut at the last grapheme boundary that fits beside the `…` (trailing whitespace dropped; when the whole head fits there is no cut and no `…`), and the head's `max-width` becomes those glyphs plus the `…`'s measured width (+0.5px against layout rounding), so the head's **own** `text-overflow: ellipsis` lands right after the last kept glyph and the box ends with it. The head is never held at `clip` once cut (#864): a clipped head beside a separately drawn `…` is, to WebKit and the visual audit's `text-cut` check, text cut with no ellipsis. Nor is it held there after a pass that fails (#865): a box whose measurement throws keeps the plain CSS ellipsis, and every other box in the shared pass is still released and cut. The `…` is measured on a ruler, `<span class="octo-midtrunc-ell" aria-hidden="true">…</span>`, laid out in the box's font but zero-width, invisible and unselectable — never shown. The read holds the head at `text-overflow: clip` for that frame only (#833): WebKit clips Range rects at its own ellipsis point, so measuring under `ellipsis` would cap the search at the engine's cut, trailing space included. The hold is the head's **own inline style**, set and cleared in the same pass, never a stylesheet rule keyed on the box (#872): with `.octo-midtrunc[data-measuring] .octo-midtrunc-head`, releasing the hold restyled the head only once the box's attribute change reached it, and Safari left the Review file header's `src-tauri` head cut with no ellipsis. `data-measuring` on the box only marks the pass; no rule in `styles.css` clips the head. The accessible name and a copy stay the full string, which never leaves the DOM. The pass re-runs when the **nearest ancestor with a definite width** resizes (`widthAnchor` skips any parent sized by its own content, which shrinks with the cut and would never grow back), through **one** shared `ResizeObserver` and one animation frame for every instance — reset all, read all, write all — and a resize under 1px from the width of the last re-cut doesn't re-cut (sub-pixel steps still add up). Right-to-left text keeps the plain CSS ellipsis. A line break, tab, form feed, vertical tab or Unicode line/paragraph separator (U+2028/U+2029) in the string renders as a space (the caller's `title` keeps the original); the `lead` is tracked by presence, not identity, so an inline `lead={<GitBranch/>}` doesn't re-cut on every render; a space at the head/tail seam starts the tail, which alone is `white-space: pre`, since `nowrap` would collapse it at the head's edge — it stays a plain space, so a copy and the accessible name are the string exactly. **Always pair it with a `title`.** Use it for branch names, file paths, run ids; NOT for prose, where the head is the meaning and plain `truncate` is right.

Two traps, both paid for once already:

- **A bare string inside a flex box is an anonymous flex item, and it wraps.** The short-name path renders through `.octo-midtrunc-whole` — a plain block with `white-space: nowrap` and a real `text-overflow: ellipsis` — never the flex box the split path uses. When the short path shared `.octo-midtrunc`, `check-in` broke at its hyphen into two lines inside a 14px row, and `main`, having no break opportunity at all, was hard-cut to `mai`.
- **Give the box a definite width, never a percentage `max-width`.** Inside a shrink-to-fit chain a percentage is a cyclic reference, and it resolved *below the text's own width* with 1200px of room to spare. Sizing the box from its own text is no better: WebKit then hard-cuts it with no ellipsis (the ContextHeader branch lost its tail with 130px of the band still empty, #400). The shape that works, proven in the rail: every wrapper between the band and the `.octo-midtrunc` box is `flex-1 min-w-0`, so the box elides into the room the band leaves. A second shape, for an elastic atom that must not grow (the window bar's branch fact, #1352): the box's direct parent has a **px** `max-width` cap (`.octo-bar-branch`, 240px), which is a definite size the box can elide into, while the wrappers stay content-sized (`min-w-0`). The wrapper that directly holds the box must itself be a **flex** container (`flex min-w-0 flex-1`), not a block: inside a block the inline-flex box is sized from its own unbreakable text, spills past its column and is hard-cut by whatever sits beside it (Settings → Project links ran under the key input, #757). When those grown wrappers are interactive, make them `pointer-events-none` with no wash or ring of their own and put the wash, hover colour and focus ring (`group-focus-visible:ring-1`) on the MidTruncate box, which opts back in with `pointer-events-auto` — blank space then does nothing and the wash stays the size of the text. A glyph that belongs to the chip goes in through `lead`, so it sits inside that box. Atoms that used to follow the chip (the base branch) move to the band's right end, outside the grown box. `ContextHeader.test.tsx` fails if a percentage `max-width` comes back anywhere in the chain.

**E2 — Truncation is not enough; shed on a stated ladder.** Below a certain width the *fixed* atoms stop fitting and start overlapping — no amount of truncating the elastic ones saves the row. So declare an order in which meta is shed, and animate each step's width instead of unmounting it (§6: nothing appears or disappears abruptly). The window bar's ladder (#1352; it replaced the ContextHeader's own, whose rungs moved into the mission card), and the shape to copy:

| Rung | Sheds | Where it survives |
|------|-------|-------------------|
| ≤ 1599px | the project; the ticket key → the chip's icon | the status bar, at every width; the chip's name and `title` |
| ≤ 1439px | the status tail, the word "unstaged", the PR number | `title`s |
| ≤ 1340px | the branch value → its icon | the fact's `title` and the mission card |
| ≤ 1180px | the inactive modes' labels → their icon; the mode's action → its icon | each segment's name and `title`; the action's name and `title` |
| floor | *nothing* — the name (12ch), the Shield, the glyphs, the mode icons, the fleet chip and the mode's action icon never demote | — |

The window widths are caps, not the whole story: a cluster with a ticket, a mission and a failing PR is far longer than one without, at the same width. So the bar also measures its left track (`lib/barFloor.ts`): the floor it sets on the grid leaves out every optional atom (`data-bar-optional`), and the room above that floor keeps them in the ladder's own order and sheds them in reverse (project, ticket key, "unstaged" with the PR number, branch value). A state-driven rung like this needs two guarantees, both kept here: what is shed never changes the floor it was shed against (no feedback, no flicker), and a shed rung inside a chip eats the gap before it, so the floor reads exact at every frame of the collapse.

Four rules generalise:

1. **The band is its own `@container`**, never a media query. The window's width says nothing about how much room a column between a rail and a companion actually has. (The window bar spans the window, so its container's width *is* the window's; it is still a container query, read on the bar.)
2. **Nothing is deleted at any rung.** Every shed item stays reachable — a tooltip, the popover, the tracker. A ladder that loses information is just a smaller bug.
3. **A rung is `flex: none`.** It is either fully present or collapsed by the ladder — never squeezed into an unreadable stub. All of the deficit goes to the one deliberately elastic atom in the band.
4. **Declare the floor.** Name the thing that never demotes (here: the identity — the key and the name). Without a floor, every atom is negotiable and the row eventually clips something load-bearing.

A dot-for-label swap (the retired header ladder's last rung) is §9's "a state shown by a dot does not also get a label" applied to width rather than to taste: both are mounted, and the ladder animates their widths so exactly one is visible.

**Shedding controls into "More" (2026-11-01; born in the Review toolbar).** When the shed atoms are *controls* rather than meta, a tooltip can't hold them — so the rung that sheds them is paired with an inverse rung: a `MoreHorizontal` button that grows in (same animated width) only once they are gone, opening a `.octo-menu-enter` menu with the same controls. The Review toolbar (`.octo-reviewbar`) sheds Side by side, Ignore whitespace, Tests and Commit history together at ≤ 600px; its floor is Diff/Editor, the diff's source, the review pass and Accept all. Popovers belonging to shed controls anchor to the band, never to the rung, whose `overflow: hidden` would clip them.

**Shedding by measured width (2026-11-03; born in the Review status tail).** A fixed container breakpoint only works when the rungs have fixed widths. The Review tail's rungs hold counts ("changed", then "· +2 −1"; floor "2 files"), so `ReviewTail.tsx` measures each rung's natural width against the track's and sheds through `.octo-demote-shed` (`rungsToShed`). The motion is the same. This only works when the measured box is sized by its parent (a grid track) and never by the content it sheds, so shedding can't feed back into the measurement.

**The mode band's ladder (2026-11-18 – 2026-11-30, retired).** The mode band and its ladder (labels at 720px, a control tail's floor and last rung at 334px) left with the band (#1352). Its lessons stand: one rung for every mode, so the switcher never changes width under the pointer; a label is a rung inside a button with a cap near its own width; a control that must never lose a button gets a floor. The mode labels are now the window bar's ≤ 1180px rung, and Run's session line measures a row of its own at the head of the Run canvas.

### Stability doctrine (binding for live surfaces; born in Direct)

- **S1 — Fixed-slot live text.** Text that changes while something runs lives in a fixed-height truncating slot that exists in every state — content changes never resize the container.
- **S2 — Tabular numerals.** Every live numeric value uses `.octo-tabular`; timers get a `ch`-based fixed width.
- **S3 — No abrupt subtree swaps.** Mutually exclusive views transition through `<FadeSwap>`.
- **S4 — Height changes are animated.** Anything that expands/collapses goes through `<Reveal>`.
- **S5 — No motion on live tickers.** Streaming values update in place; motion is reserved for state *transitions*.
- **S6 — Smooth, calm scrolling.** Autoscroll uses `scrollTo({behavior:"smooth"})`; entries enter with `.octo-rise-in`.

Collapsible regions use the **grid-rows `0fr↔1fr`** idiom (see `WorkContextPanel`, the rail project collapse, the Recently-closed drawer). All entrance/collapse motion respects `prefers-reduced-motion`.

### The single beacon (Direct beauty redesign, binding for live surfaces)

At any moment there is **exactly one** pulsing *live* element per attention scope — never two pulses at once. Its colour says why it holds the beacon: **brass** for a needs-you anchor (the decision card's primary — gate, halt, draft launch — or the ready launcher CTA), **amber** when that CTA is an amber halt's Resume (a transient fault or a Claude plan limit), **verdigris** while the anchor is a running stage. `src/lib/beacon.ts`'s `beaconAnchor()` is the pure priority selector (decision card primary → running stage card → ready launcher CTA → calm/`null`); components only ask "am I the anchor?" via the id it returns. Fleet scope (Mission Control / the `RunsTray` chip) has its own rule: only the **longest-waiting** needs-you card pulses (FIFO by `statusSince`), and the window bar's chip pulses (its brass dot) only when at least one run needs the director.

- The pulse itself is `.octo-stage-pulse` — a 2.4s looping `box-shadow` keyframe (`0%,100% → 0 0 0 0 transparent`, `50% → 0 0 0 3px var(--pulse-ink, var(--brass-ghost))`), never `infinite`-scaling or springy. Two custom properties carry its colour: `--pulse-ink` (the animated ring, brass-ghost by default) and `--pulse-halo` (the reduced-motion halo, brass-dim by default).
- **A running stage is never brass, even as the beacon.** When the anchor is a running run-track card, `RunFlow` adds `.octo-stage-pulse-running`, which swaps the pulse ink to `--verdigris-ghost` and the reduced-motion halo to `--verdigris-strong`. Without it the PRM halo drew a 1px brass ring on top of the verdigris border, and a working card read exactly like an awaiting-gate one (#749). Brass pulses stay with *needs-you* anchors (gates, halts, ready CTAs).
- **An amber halt is never brass, even as the beacon.** The amber "Resume the stage" of a transient halt (`⟳ awaiting retry`) and of a Claude plan-limit wait carries `.octo-stage-pulse-warning` beside the pulse (`RunControlBar`'s `AMBER_BEACON`), which swaps the ink to `--warning-ghost` and the reduced-motion halo to `--warning-border`, so the pulse matches the button's amber border (#818).
- The workspace rail's beacon is its own older primitive, `.animate-attention-pulse` (a 1.4s ring on the monogram), governed by the same law: `resolveAttention()` in `WorkspaceRail.tsx` lets exactly one row pulse and dots the rest.
- **Under `prefers-reduced-motion`:** the pulse animation is disabled and replaced with a **static halo** — a permanent `0 0 0 1px var(--pulse-halo, var(--brass-dim))` box-shadow — so the anchor is still legible without motion. The halo follows `--pulse-halo`: brass-dim for a needs-you anchor, `--warning-border` on an amber halt (`.octo-stage-pulse-warning`), `--verdigris-strong` on a running stage (`.octo-stage-pulse-running`).
- PRM handling lives at the CSS layer (the class's own `@media (prefers-reduced-motion: reduce)` block), not in `beacon.ts` — the selector is presentation-agnostic; only the visual expression of "this is the anchor" changes under PRM.

### Entrance keyframes are from-only — do not add a `to{}` block

`octo-enter-fade` / `octo-enter-pop` / `octo-enter-rise` (backing `.octo-fade-in` / `.octo-pop-in` / `.octo-rise-in` / `.octo-overlay-enter` / `.octo-modal-enter` / `.octo-menu-enter`) declare **only a `from{}` block** — no `to{}`. This is a fixed bug, not a stylistic choice: a `to{}` block combined with `animation-fill-mode: both` pins the element's opacity/transform at the animation's end state *forever*, silently overriding whatever utility opacity the element should settle into (e.g. an essence card's `opacity-[0.38]` or a settled row's `opacity-45`) — the depth-of-field dimming never actually rendered while the bug was in place. From-only keyframes animate *to the element's own underlying computed style* and then hand control back to it, so `0 → 0.38` (or whatever the resting opacity is) applies correctly and hover/focus opacity bumps keep working. `animation-fill-mode: both` still back-fills the `from` state during a stagger `animation-delay`, so there's no flash-of-unstyled-content. The one exception is `.octo-rise-in`, which fills `backwards` only: its forward fill is a visual no-op, but an animation still in effect on `transform` makes the row the containing block for its `fixed` descendants (the flyout of Run's former session rail landed under the terminal because of it), and `backwards` keeps the stagger back-fill.

**Exception:** genuine one-shot animations with a defined terminal state — `octo-exit-fade` (fades **to** 0, an exit), `octo-sweep` (width **to** 100%, a ceremony), `octo-flash` (a flash-and-settle) — legitimately keep both `from{}` and `to{}`. The from-only rule applies specifically to *entrance* keyframes that hand off into a resting, possibly-dimmed state.

**Centered/top dialogs → use `<ModalShell>` (`src/components/ModalShell.tsx`).** Don't hand-roll a backdrop. It bundles the canonical scrim (`.octo-scrim`: the theme's `--scrim` under a 6px blur that drops under reduced motion; under macOS "Reduce transparency" the blur drops too and the scrim takes `--scrim-dense`, through the `data-reduce-transparency` root attribute, because WKWebView has no `prefers-reduced-transparency` (§6, #1355); #1352 replaced the fixed `bg-octo-onyx/80`, a dark slab over Vellum's cream), `.octo-overlay-enter` + `.octo-modal-enter`, Escape-to-close, optional click-outside (`closeOnBackdrop` — set `false` for confirm/alert dialogs), and `align="top"` for command palettes. Pass only the panel content as children. Left-anchored popovers (e.g. the rail customizer menus) are NOT dialogs — they keep their lightweight anchored backdrop.

---

## 7. Common mistakes — DO NOT

- ❌ `text-violet-400` or any Tailwind palette color from outside the `--color-octo-*` namespace.
- ❌ Hardcoded hex (`#a78bfa`, `bg-[#101013]`). Tokens or nothing.
- ❌ `text-2xl font-bold` for a "page title" — use the upright `font-serif` H1 spec (italics are retired, see §9).
- ❌ `"+ New Project"` CTA — a CTA that starts something is a ceremonial upright-serif phrase (`"Begin a new study"`), **never italic**; an everyday action is a sans `Button` (§4, #1352); in compact chrome prefer the icon button over a text CTA.
- ❌ Brass on an everyday primary (Send, Continue, Commit): that is the ink button. Brass is the ceremonial CTA's (#1352).
- ❌ Mono for a label. Mono is data; a label is `.octo-label` (#1352).
- ❌ `rounded-full` on a control, or a hand-picked `rounded-[…]`: use the radius tokens (§3).
- ❌ `hairline-soft` as a control's resting edge: controls rest on `border-strong`.
- ❌ Adding a new tab system anywhere.
- ❌ A 4th font. A 12th color. A new accent. (Update the spec instead.)
- ❌ `transition: all` — be specific about what's animated.
- ❌ Icons from outside `lucide-react` (we standardized).
- ❌ Italics anywhere — buttons especially. `em, i { font-style: normal }` in styles.css enforces it; don't write `italic` classes that depend on the override.
- ❌ Status/severity in brass. Brass marks *the active thing*; danger is rouge, caution is warning, quiet is mute.

---

## 9. Minimalism doctrine (2026-06-10; extended 2026-06-16)

Binding norm: **reduce visual noise; give a sense of control and cleanliness — without losing features.** Simplify presentation, never capability. Octopush must feel professional and intentional — not like a generic AI tool.

- **Theme-agnostic via design tokens. Never hardcode.** All colors, fonts, and spacing go through `--color-octo-*` CSS variables and Tailwind token classes. A component that hardcodes a hex value, a font string, or a pixel color is a bug. When a token is missing, add it to `src/styles.css` (and `src/lib/tokens.ts` when it exists) — never inline it.
- **Zero italics, buttons especially.** Upright serif phrases are allowed for *moments*; controls never slant. `em, i { font-style: normal }` in `styles.css` enforces this globally.
- **No decorative flourishes, anywhere.** The brass *rule* divider, `⟶` as ornament or as a connector, `§`, Roman numerals, `✦` and the lucide `Sparkles` are retired app-wide (§5). The structural survivors are `⟜` (the checkpoint gate), `⟲` (the loop badge) and `⟶` at its two sanctioned sites (`InlineTicketPicker`'s prompt, `HunkRail`'s focus marker).
- **Every element earns its place.** A state shown by a colored dot does not also get a text label (the dot gets a `title`). A count visible in a list is not repeated in its header. A percentage encoded by a bar's width is not printed next to it.
- **One canonical chrome per concept.** A section's name is the label voice (`.octo-label`: sans 10.5/600, uppercase, 0.07em, mute; never brass, never mono, rule 2–3), on the ground with space under it, no bar and no rule. A quiet action is the icon button (`IconAction`, or `ICON_BUTTON_CLASS` where a plain `<button>` must carry it: 28px, mute, `panel-2` and ivory on hover, never brass; spec §3.8), a 15px lucide icon with one `label` for its `title` and `aria-label`. Anything else that acts is a `Button` casting (§4). Don't invent a third.
- **Icons over text where an icon + `title` tooltip says the same.** Prefer a `lucide-react` icon with a `title` attribute over a text label for any action where the icon is unambiguous in context. Truncated or elided text always carries `title`. Never ship an icon without a tooltip.
- **Smooth, token-driven enter/exit transitions.** Every element that appears or disappears uses the motion primitives in §6 (`.octo-modal-enter`, `.octo-menu-enter`, `.octo-fade-in`, `<Reveal>`, `<FadeSwap>`, `.octo-rise-in`). Do not hand-roll transitions; do not mount/unmount abruptly.
- **Boxes don't nest.** No border-inside-border-inside-border; if a container is already bounded, its children don't bring their own frame.
- **Nothing appears or disappears abruptly.** Mode/state swaps use `FadeSwap`; rows enter with `octo-rise-in`; collapses use grid-rows; async content prefers stale-while-revalidate over blank-and-reload. Reserve layout slots (border/glyph widths) so state changes never shift content.
- **Progressive disclosure over removal.** Secondary panels may default collapsed (persist the user's choice); features stay one click away.
- **Intuitive, not clever.** UI should be self-evident. Controls behave exactly as a professional developer expects. Avoid surprising interactions, undiscoverable gestures, or status that requires decoding.

---

## 8. Atelier layout grammar

```
┌──────────────────────────────────────────────────────────────┐
│ ●●● ▯ identity · branch · tree · PR │ Modes │ tail · fleet · action · ▯ │  window bar, 44px
├────┬─────────────────────────────────┬───────────────────────┤
│ R  │   Canvas                        │                       │
│ a  │   (Talk | Run | Review | Direct)│   Companion           │
│ i  │                                 │   (per-mode)          │
│ l  │   Input bar                     │                       │
├────┴─────────────────────────────────┴───────────────────────┤
│ Octo  Octopush · project                         perf monitor │  status bar, 24px
└──────────────────────────────────────────────────────────────┘
```

| Surface       | Width | Notes |
|---------------|-------|-------|
| Rail          | 280px / 44px | **The index** — one surface on the chrome (`bg`, §1.3), every line a 6px card (`panel-2` under the pointer, the active mission the one raised `panel` card), sans project lines, bare tinted mono glyphs, unboxed mono meta, a 2px state-only edge (brass active / marching), the single beacon; the find field at its head, Recently closed and Settings at its foot; collapsed it is the slim rail (44px, 32px cells). See "Workspace rail — the index" below. Groups (project sections and mission folders) are in the rail: see "Rail groups" below. |
| Window bar    | 100%, 44px | `WindowBar.tsx` (#1352): the one bar. See "The window bar" below. It replaced the 28px top bar, the floating ContextHeader card and the mode band; the Atelier surfaces all remain, three of them now share a line. |
| ContextHeader | the bar's left track | The identity cluster, one line: intent glyph · `project / [KEY] name` (sans 13) · the sandbox Shield · the branch fact (mono, middle-truncated) whose popover is the mission card · the working-tree chip · the PR chip. Identity only — never the modes. |
| ModeSwitcher  | auto, the bar's centre | The segmented control (§4 "Segmented control"), as the app's one segmented **tablist**: sans title-case labels, the chosen segment on `panel` with `--lift-soft` and its icon in brass, the rest mute; one tab stop, ←/→ open the next mode. Four modes: Run (`SquareTerminal`) / Talk (`MessageSquare`) / Review (`GitCompare`) / Direct (`Waypoints`). Icons go on **all four** — iconising only one segment reads as a special case rather than a mode — and the labels stay, because mode navigation is where a wrong guess costs the most; only a narrow window sheds them (≤ 1180px), and only on the inactive modes, which keep icon, tooltip and name. A mode that needs you carries a pulsing 5px brass dot. |
| Canvas        | flex  | On the well (§1.3; the body row paints it, so the gutters beside the canvas are well too). Active mode content (chat / terminal panes, labelled in a split view / diff / pipeline track+focus pane). Ends `--shell-foot` above the status bar. |
| Companion     | 312px (280–600), or 0 | On the `companion` step (§1.3), folding to nothing (its toggle is in the window bar). Per-mode panels, under one grammar (see "Companion grammar" below): Chats + Conversation · Context + Changes · Ready to commit? + How it was built + Branch · Runs + Current run, the work context above them, the mission foot under them in every mode. |
| Input bar     | flex  | Sans placeholder, ⌘K kbd hint. |

**Mode canvases at a glance:**
- **Talk** — chat timeline. Companion: Context + History.
- **Run** — one terminal card: the session tabs in its head (the one row that names a session), the panes in its body, labelled only in a split view. Companion: context · changes · mission.
- **Review** — the navigator and one card per file (see "Review mode — the canvas" below). Companion: ready to commit + how the change was built + branch & publish.
- **Direct** — horizontal assembly-line track + focus pane. Companion: runs + logbook. The 4th mode is per-workspace and optional; the trinity is always present.

Don't add chrome outside these surfaces. If a feature needs something new, propose extending the grammar in the spec — don't add it ad-hoc.

### The window bar (2026-11-30, #1352)

One 44px bar (`--bar-h`) on the chrome (`bg`, §1.3), a `hairline-soft` bottom edge, spanning the window. Source: `src/components/WindowBar.tsx`; spec `superpowers/specs/2026-11-30-atelier-refined.md` §4.1.

- **Three tracks, `minmax(var(--bar-left-floor),1fr) auto minmax(0,1fr)`** (`.octo-bar-grid`, inside the bar: a container query styles only descendants), so the mode switcher sits at the window's centre whenever the centred share holds the left track's floor. **The floor is measured** (`lib/barFloor.ts`, run by `WindowBar` from a ResizeObserver on the track and each atom, a MutationObserver for atoms that mount or change text, and font loads; one pass a frame at most, before paint): the lights' room, the rail toggle and the cluster with every fixed atom whole, the name at 12ch, the branch fact at its icon box, a hover-revealed control at its full width (`data-bar-reserve`), and every optional atom left out. Layout widths, not bounding rects: an atom entering with `octo-pop-in` is scaled, and a transform never resizes the box. When the floor is wider than the centred share, the switcher moves off centre only as far as the floor needs, so nothing overlaps. The tracks carry the bar's side padding, not the bar: the bar is a query container, which reads its content box, and the ladder's rungs are window widths.
- **Left:** the traffic lights' room (84px, the left track's padding, `WINDOW_CONTROLS_ROOM`, the class every room header takes, #1402; `trafficLightPosition` puts the lights in the bar's line: `y` sets the height of the title bar that holds them, button height + `y`, not their centre, so whether they look centred is checked on a real Mac; in macOS full-screen they are hidden and the room stays, in the bar and the rooms alike), the rail toggle (`PanelLeft`, "Fold the rail" / "Unfold the rail"), then the identity cluster (`ContextHeader`).
- **Centre:** the `ModeSwitcher`, only with a workspace open.
- **Right:** the mode's status tail (mono 10.5px, mute, whole in its `title`) · the fleet chip (26px sans; `{n} needs you` on a brass-dim edge with a pulsing dot) · the mode's **one action**, a `raised` sans `Button` (Talk **New chat**, Direct **Import crew**; Review none — Accept all stays in its toolbar; Run none — its "New session" repeated the session tabs' `+`, owner feedback on v0.4.169) · Scratchpad · History · the Companion toggle (`PanelRight`, `aria-pressed`, "Hide the Companion ⌘\\"). Icons are `IconAction`s, each with a `title` and an `aria-label`.
- **Drag region:** the bar carries `data-tauri-drag-region="deep"`, so the window drags from any empty point inside it, gaps and text included; Tauri leaves its clickable elements (buttons, links, inputs, tabs, anything with a `tabindex`) to their clicks. The mission popover is `"false"`: it paints over the canvas but is still inside the bar, and its rows are selectable text. No element inside the bar carries a bare or `"true"` value, which would stop the deep region for its subtree. Tested in `WindowBar.test.tsx`.
- **Ticket chip:** a `Ticket` icon and the key (mono, type-tinted on `panel-2`); the key is a rung, so the chip is its icon at ≤ 1599px or when the room sheds it, and the key stays in its name ("Open KEY in Jira") and its `title` ("KEY · STORY · HIGH — summary").
- **The branch fact's popover is the mission card:** Intent · Branch (full, Copy) · Base · Ports · Worktree · Within (the ticket chain) · Status. Hover, click or Tab opens it (`.octo-prov` / `.octo-prov-pop`, kept mounted and faded); `panel`, `border`, `rounded-pop`, `--lift-float`; anchored to the identity cluster. Its hover bridge (`::before`) is the 14px gap between the fact and the card and no more, so it can't take a click meant for the chips beside the fact. The fact never goes under its 32px icon box (`.octo-prov`): the value gives way, never the icon.
- **The ladder** (`.octo-bar`, its own `@container`; each step animates its width and leaves the tab order):

| Window | Sheds | Where it survives |
|--------|-------|-------------------|
| ≤ 1599px | the project (`.octo-bar-project`, whole or gone, slash included); the ticket key (`.octo-bar-ticket-key`) | the status bar names the project at every width; the chip's name and `title` keep the key |
| ≤ 1439px | the status tail (shed, it takes no room: its margin eats its own 6px and the track's gap, so the right track never pushes the fleet chip into the grid's gap), the word "unstaged", the PR number | the tail's `title`; the chip's `title`; the PR's `title` |
| ≤ 1340px | the branch value, down to its icon | the fact's `title` and the mission card |
| ≤ 1180px | the inactive modes' labels; the mode's action label (`.octo-bar-action-label`) | each segment's name and `title` (`Review (⌘⇧3)`); the action's `aria-label` and `title` |
| floor | *nothing more* — the name (12ch), the Shield, the branch icon, the tree count, the PR and CI glyphs, the four mode icons, the fleet chip, the mode's action icon | — |

- **The room sheds earlier** (`data-shed-<atom>` on the grid): the room above the floor keeps the optional atoms in order (branch value, then "unstaged" with the PR number, then the ticket key, then the project) while their needs add up, and sheds the rest, never skipping a rung. A need is the atom's whole content plus the gap before it; the branch value's is its readable minimum, measured off a hidden probe in its own face: 8ch (or its whole self when shorter) for a branch shown whole, and for one MidTruncate splits, the pinned 12-character tail, one head character and the ellipsis (`branchFloorChars`). A kept branch value adds that minimum to the fact's min-width (`--bar-branch-need`), so flex takes the rest from the name and the value is never a stub; it is re-cut when its collapse ends, since it grows inside a cluster that keeps its width.

Checked in headless Chrome over every combination of a ticket or none, a mission or none, a PR passing, failing or none, and short or long names, at 960, 1100, 1300, 1440, 1600 and 1728px, both widening and narrowing (288 layouts): no atom overlaps another or the switcher; no kept atom is cut; the switcher is centred at 1300px and up in every combination, and off centre only where the bare floor itself is wider than the centred share (the heaviest clusters at 960 and 1100px).

- **The status bar** keeps the rest of the old top bar: the live Octo at 14px and `Octopush · project` (see "Status bar (bottom)"). **Settings** is at the rail's foot (`⌘,` everywhere).

### Shell spacing (2026-11-18)

The air between the standing surfaces is three tokens (section 3), all 8px, on the 4px scale. Spec: `docs/superpowers/specs/2026-11-18-run-mode-and-rail-groups-design.md`, Part 5.

| Gap | Token | Where it is applied |
|-----|-------|---------------------|
| Rail to `<main>`, `<main>` to Companion | `--shell-gutter` | `<main>` in `App.tsx` (`mx-[var(--shell-gutter)]`) |
| Window bar to canvas (applied once, #1352) | `--shell-stack` | the canvas column in `App.tsx` (`pt-[var(--shell-stack)]`) |
| Canvas foot, above the status bar | `--shell-foot` | the canvas column in `App.tsx` (`pb-[var(--shell-foot)]`) |

Three rules:

1. **The shell is shared.** The same gaps hold in Run, Talk, Review and Direct, and with the rail or the Companion folded. A mode never adds its own outer margin to the canvas. If one mode needs air, it pads inside its own canvas.
2. **Change the token, not the class.** A surface that sits in the shell reads these tokens; it doesn't restate `8px` or reach for `mx-4`. `shellSpacing.test.ts` checks that the CSS and TypeScript values agree and that these four elements read the tokens.
3. **Inner spacing is the surface's own.** The tokens govern the gaps *between* surfaces. The rail's rows, the window bar's tracks and the Companion's sections keep their own scale values.

### Workspace rail — the index (2026-09-20; refined 2026-11-30, #1352)

The left rail lists projects and their missions as a **typeset index**, not a
file explorer. Spec: `docs/superpowers/specs/2026-09-20-workspace-rail-index-redesign-design.md`;
its restyle for Atelier, refined is spec `2026-11-30-atelier-refined.md` §3.4
(PR 3). Seven rules, each a direct consequence of §1, §6 and §9 (rail groups,
below, add their own):

1. **One surface on the window's ground.** No project cards, no bordered
   monograms, no chips. The rail sits on the chrome (`bg`) with a `hairline-soft` right
   edge; its list is inset 8px from both edges so that **every line is a 6px
   card** (`rounded-control`): no ground at rest, `panel-2` under the pointer,
   and the active mission's row the rail's one raised card (`panel` +
   `--lift-soft`). No border anywhere. Hierarchy is carried by weight, indent
   and space: a 32px sans 13/500 project line over 32px sans 13 rows indented
   10px under it, 4px between projects. A mission group adds one more cue of
   the same kind, an indent of its own: its members' cards sit 14px further
   in (see "Rail groups" below). No guide line beside them (owner feedback on
   v0.4.169: it ran through the selected row's card and its brass edge), and
   never a box around them. A project group adds a
   label with air above it, and a loose project right after a group takes a
   `hairline-soft` to close it: a line between blocks, never a card around
   them. The classes live in `src/lib/railStyles.ts` (`RAIL_LINE`,
   `RAIL_PRIMARY`, `RAIL_HOVER`, `RAIL_ACTIVE`, `RAIL_ICON_BTN`).
2. **The edge speaks of state, never identity.** A reserved 2px slot inside
   the card's left side, 4px in from its edge, 16px tall (8px off its top and
   foot), its ends rounded, so it reads as part of the raised card and nothing
   in the rail runs through it (owner feedback on v0.4.169; it was flush with
   the edge, 18px tall): brass on the active row,
   `.rail-bar-running` marching segments while the workspace works (brass on
   the active row, **sage** elsewhere — §7's "no status in brass"), a static
   sage bar on a selected row, transparent at rest. The marching dashes are
   3px on, 3px off, so a 16px bar holds more than two and reads as dashed,
   never as a lone mark. The workspace tint never colours the edge.
3. **The glyph is the one carrier of the tint.** A bare 20px **mono** glyph
   (11px; 12px in the slim rail) in the tint accent — no border, no fill. An
   untinted glyph is **mute** ink: brass is only ever a tint the user picks
   (PM decision, #1352; `resolveMonogram` returns `tint: null`). The
   Customize menus offer **No tint** first, the way back to it
   (`TintSwatches`). In solarized-dark (`NOT_AA_CAPABLE`) the mute glyph is
   2.79:1; the name beside it carries the information.
   Customisation (glyph + tint) gains visibility because nothing else on the
   row is coloured. A mission group's tint sits on the group's own mark (its
   chevron), above the rows and never on one: a member's glyph keeps its own
   tint.
4. **Meta is unboxed mono.** Ticket in sage, `↑N`/`↓N` in mute, PR in
   verdigris, uncommitted changes as a glyph; `.octo-tabular`; every glyph with
   a `title`. Header aggregates (`N missions · dirty · PRs`) appear only while
   the project is **folded** — a count visible in the list is never repeated in
   its header.
5. **The project line is quiet.** Hexagon mark in mute (the project's tint only
   when the user chose one, so N projects never mean N brass hexagons; in a
   tinted project group an untinted project's hexagon takes the group's tint), name in
   sans 13/500 (ivory for the project holding the active workspace), actions
   revealed on hover/focus (new mission · grip · chevron, 22px each). The
   `+` opens New mission for that project; its title names `⌘N` on the project
   that holds the active mission, the one the key opens it for. A sketch adds
   a mute **Sketch** in the label voice after its name (#1950), and nothing else.
6. **One beacon.** `resolveAttention()` gives the pulse to the flagged workspace
   waiting longest (`flag.since`, the first ping of the current wait — never the
   latest `at`) and a static 5px brass dot to every other; the active
   workspace and a running one never signal (the marching edge owns that row).
   `.animate-attention-pulse` falls back to a static `--brass-dim` halo under
   `prefers-reduced-motion`. When a fold hides the flagged workspace, the
   signal walks up to its **nearest visible ancestor**
   (`nearestVisibleAncestor` in `lib/beacon.ts`, `resolveAttentionCarriers`):
   the project group's header when that group is folded (its chevron pulses),
   else the project line when the project is folded (its mark pulses), else
   the mission-group header (its chevron pulses). A container hiding several
   signals shows the strongest: the pulse, otherwise one static dot. Still
   exactly one beacon.
7. **Collapsed, it is the slim rail.** 44px (the geometry of Review's
   collapsed navigator), 32px cells inset 6px, each a 6px card like an
   expanded row (the active one raised), the same reserved edge inside the
   cell's left side (2px in, up to the 24px monogram box and never over it), one cluster per project headed by its mark (a project group's
   clusters stand together between two `hairline-soft` lines that span the
   32px list), and a `fixed` hover/focus flyout in the MenuSurface chrome (where it
   sits in the label voice, outermost first: `project group · project ·
   mission group`; the name in sans; the status and `⌘N` in mono) instead of
   a native title. **Add a project** stays at its head.

**The head and the foot are the rail's only chrome.** The head: the **find
field** (a 28px well on `panel-2`, 6px, a sans placeholder in mute, the one
focus ring while it has the focus), the state filter and the one `+` (Add a
project), both icon buttons (§4 "Buttons"). The foot, over a `hairline-soft`:
**Recently closed** (a quiet button with the count in mono; it opens the
drawer of closed projects, which rises above the foot) at its left, only while
something is closed, and **Settings** at its right. Hits are washed with the
found-match tokens (§4). Nothing in the rail carries a border around anything,
and no line runs beside or through the rows: the one hairline between blocks
is where a project group ends.

**Focus.** The one ring (1.5px brass, §5 of the spec) is drawn on the line,
inset, when its own control has keyboard focus (`.octo-rail-line:has(
.octo-rail-primary:focus-visible)` in `styles.css`): a project's or group's
fold button, a mission's monogram or name. Inset, because the folds clip
anything drawn outside a line. The line's icon buttons draw their own, inset
too.

#### Rail groups (2026-11-18 · mission groups, project groups and groups everywhere else shipped)

Spec: `docs/superpowers/specs/2026-11-18-run-mode-and-rail-groups-design.md`,
Part 1. **Both are in the rail**: mission groups (`RailMissionGroup.tsx`) and
project groups (`RailProjectSection.tsx`; in the code a project group is a
"section", because `ProjectGroup` already names a project with its missions).
Beyond the rail they show in ⌘K, Mission Control and the archived-workspaces
modal, and the rail adds `⌘⌥G` **Move to group…** and a multi-selection of
missions: see "Groups beyond the rail, as built" below.

A **group** is a named, optionally tinted, foldable run of items: one
membership per item, no nesting, and it survives being emptied (it reads
`empty` until the user removes it). It adds two row types, so the rail has
four levels with **one signature each**:

| Level | Signature |
|-------|-----------|
| Project group (a section) · *shipped* | A label (`.octo-label`: sans 10.5px, 600, caps, 0.07em, mute) on a 26px line, with air above it and no line (#1352; it was a hairline and a mono 9px eyebrow). Its projects are not indented. Fold chevron on hover, focus or while folded. |
| Project | Hexagon + sans 13/500 name on a 32px line (rule 5). |
| Mission group (a folder) · *shipped* | A 28px header at the mission rows' inset: an always-visible chevron in the monogram column, the name in sans 12.5/500, sage (#1352; it was mono 11px). Its members are indented 14px, card and all; no guide line (owner feedback on v0.4.169). |
| Mission | Mono glyph + sans name, indented 10px under its project (rule 3). |

Each cue means one thing: a caps label is always a section of projects;
a chevron over an indented run is always one group of missions. Neither is used for
anything else in the rail.

**The tint rule.** A group's tint is drawn on its own mark only: its
chevron. **Monograms are never
recoloured**, so rule 3 stands. A project's hexagon may take its
section's tint, and only when the project has no tint of its own. The palette
is the seven `TINTS` of `lib/monogram.ts` plus None; no new hues, and brass
is never a group's default. The name always carries the meaning; the tint is
a secondary cue (WCAG 1.4.1).

**The mission group, as built.** Keep these when touching it:

- **Geometry.** The chevron is a 12px lucide `ChevronDown` centred in the
  20px monogram column, in the group's tint, mute when untinted; it rotates
  −90° when folded and is never hidden. The header is a line at the mission
  rows' inset (`ml-2.5 pl-2.5`), so the chevron stands in their monogram
  column. Members are the normal 32px rows with their **card** indented 14px
  more (`ml-6` instead of `ml-2.5`), the content keeping the loose rows'
  `pl-2.5`, so a member's text has the width it had. Nesting is the indent
  alone: no guide line (owner feedback on v0.4.169: a line beside the rows
  ran through the selected member's card and its brass edge). 2px above the
  group and 6px below it.
- **The edge is the card's own.** A member's card carries its edge inside its
  own left side (rule 2), so the selected member is an indented raised card
  with a short brass bar in it, and nothing crosses it.
- **Counts under rule 4.** The header shows its member count, a verdigris PR
  glyph and the attention dot **only while folded**. `empty` (mute) is the one
  exception: an empty group has no list to read it from. A folded header never
  marches; state stays on rows.
- **Folded over the active mission**, the name reads in ivory, the cue the
  project line gives (rule 5). Open, it stays sage: the active row is in
  sight and says it. No new colour, and never brass.
- **One tab stop.** The header is a button with `aria-expanded`: click folds,
  `←`/`→` fold and unfold, double-click or `F2` renames in place, `⇧F10` or
  the context-menu key opens its menu. Its hover `+` is not a tab stop (the
  menu carries the same action for the keyboard).
- **Folds** use the grid-rows idiom and persist in localStorage
  (`railGroupCollapsed`), like the project fold; a live filter unfolds
  everything without touching the stored state.
- **Placement.** A group stands where its first member stands; loose missions
  never move for it (`layoutMissions` in `lib/railGroups.ts`).
- **Collapsed (44px).** A 12px tinted chevron titled with the group's name
  that folds it, over the group's cells; 6px of air above and below the
  group. No guide line here either, and no room to indent: the chevron and
  the air say where the group starts and ends.
- **Drag.** A mission dropped on a group joins it; dropped on the project's
  loose area it leaves; a header dropped on a sibling takes its place. The
  accepting header takes a `--brass-ghost` wash, the one new use of brass here
  and an active state by §7.

**The project group, as built.** Keep these when touching it:

- **Geometry (refined, #1352).** Air above, no line: 12px after a loose
  project, 8px after a group, none at the rail's top; then a 26px header line
  (a 6px card, `panel-2` under the pointer) padded like a project line
  (`pl-1.5 pr-1`). The name is the label (`.octo-label`), mute, sage on
  hover. Its projects are the normal project lines at the outer alignment: no
  indent. (The prototype draws group labels with air and no line;
  a hairline above every label would have been a second meaning for the
  rail's one line.)
- **Where it ends.** A section has no closing mark of its own. The next
  group's label ends it, or the `hairline-soft` a **loose project takes when
  it comes right after a group** (8px, the hairline, 8px, then its line). A
  bare hairline therefore always reads "a group ended here"; nothing else in
  the rail draws one.
- **The chevron** is a 12px `ChevronDown` at the right end of the header, in
  the group's tint (mute when untinted). It shows on hover, on focus and
  while folded, where it rotates −90°. It is `aria-hidden` pointer
  decoration; the label button is the one tab stop (`aria-expanded`), with
  the mission group's keys: `←`/`→`, `F2`, `⇧F10` or the context-menu key.
- **Tint.** On the chevron, and on the hexagon of each project that has no
  tint of its own (`projectMarkColor`). No tinted line. A
  mission's monogram is never recoloured.
- **Counts under rule 4.** `N projects` and the attention dot only while
  folded; `empty` always. Folded over the active mission the label reads in
  ivory, the project line's cue; never brass.
- **Placement, and pinned projects.** `layoutProjects` never reorders
  projects (pinned first, then the manual order). A group stands where its
  first project stands and gathers the rest under it. **A pinned project
  stays in its group**, leads it, and brings the group up into the pinned run;
  pinning takes no project out of its group and moves no other group. The
  groups' own `sortOrder` is not a law between them here (projects have a
  manual order, missions don't): it only orders the empty groups, which stand
  last.
- **Drag.** The pointer says which container a dragged project is over; the
  block's centre only picks a place inside it (a block is tall and is held by
  a grip at its top, so its centre is far from where the user points). Over
  another group, anywhere on it, the project **joins as that group's last
  project**, always, and that group's header takes the `--brass-ghost` wash.
  Over its own group it is reordered. Anywhere else it is on the ungrouped
  top level and leaves its group: beside the nearest top-level block, or last
  when dropped on the ungrouped area under the rail's last block, which draws
  nothing. A group dragged by its header moves as one unit, by the sortable
  list's own transform: **no `<DragOverlay>`** for a project or a group (it
  would stop the dragged block following the pointer).
- **The drop cue is on the dragged block,** where the eye is: the opaque
  block covers the target's label, so its wash alone can go unseen. While
  a project drag would change membership, the block's top line shows,
  right-aligned in the label type (`.octo-label`), `Into {group}` in brass (the drop would
  join that group: an active state) or `Out of {group}` in mute (it would
  leave its group). Nothing for a reorder, nothing for a group dragged as a
  whole. It sits over the line's end on the block's own ground, so the block
  never resizes; a long name ends in an ellipsis; it crossfades with
  `octo-fade-in` when the target changes. The cue, the target's wash and the
  drop are one resolution (`resolveTopDropWithCue`), so the label cannot
  disagree with the result. The target label keeps its wash. The dragged line drops its own hover ground, so the cue sits on the block's ground with no seam.
- **A dragged block is a lifted surface.** The block itself moves (there
  is no overlay), across other blocks and other groups' labels, so while
  it is dragged it wears `DRAGGED_BLOCK` (`lib/railDnd.ts`): the menus' own
  ground and lift (`LIFTED_GROUND` in `lib/menuStyles.ts`: `bg-octo-panel`
  and their shadow), a hairline ring (so it keeps its size), `rounded-pop`,
  and `z-10`. It is opaque and its content keeps full opacity: the thing
  under the pointer is never dimmed. The ground is `panel`, never `panel_2`,
  because `panel_2` recesses in Vellum (§1.1, rule 5) and would read as a
  slab. A group holding its own dragged project is raised to `z-10` as
  well: its filled `octo-fade-in` entrance makes it a stacking context,
  which would otherwise trap the project under every later block.
- **A dragged block is moved, never scaled.** Only the translation of
  dnd-kit's transform is written (`blockShift` in `lib/railDnd.ts`); written
  whole, it scales the block to the size of what it is over and pulls it off
  the pointer. Over a target outside its own list the block follows the
  pointer by the drag's delta (`useFollowPointer`), so it never snaps back
  mid-drag; a group lifts its fold's clipping while one of its own projects
  is dragged, so the block never vanishes at the group's edge; the list's
  scroll is held to its own room for the length of the drag. Keyboard: a
  project's grip steps through projects in any group; a group moves with its
  menu's **Move up** / **Move down**, each offered only when the step would
  show (never one the pinned-first order would undo). An empty group has no
  project to drag: its **Move up** / **Move down** trade places with its
  neighbour among the empty groups at the foot, and it never steps above a
  group with projects (`stepEmptySection`).
- **A move draws once.** A project's new group and its new place reach the
  rail in one update, before the backend answers: the group never jumps to
  an in-between layout. A refused move puts both back with one toast,
  `Couldn't move {project}` / `Your rail is back as it was.`; nothing fails
  silently.
- **One meaning for "New group" per menu.** In a project's menu the group
  action is **Move to group ›**, about project groups, and its **New group…**
  makes a group that already holds the project. The mission-group action in
  that menu reads **New mission group** (`FolderPlus`) and sits with the
  project's missions, a block away. A group made from an item never starts
  empty.
- **Escape takes a new group back.** A group made from a project, a mission
  or a selection opens with its name in edit; Escape there deletes it and
  returns each member to where it was, so the gesture leaves no trace. Once
  that first name is in, Escape on a rename only keeps the old name.
- **Collapsed (44px).** A sub-cluster: the group's project clusters between
  two `hairline-soft` lines that span the 32px list (`w-full` inside its 6px
  inset), where the line
  between two projects is 20px. No name, no fold and no header control at
  this width; a project's mark is titled `group · project` and the flyout's
  label starts with the group. Hexagons keep the inherited tint.

**Groups beyond the rail, as built.** Keep these when touching them:

- **⌘K, a Groups section.** One row per group, in the rail's reading order
  (`paletteGroups`). The row leads with the group's own mark, the 14px
  chevron in its tint (mute untinted): the palette borrows the rail's sign
  for "this holds things and folds" rather than inventing a glyph. Name over
  a mono meta line (`acme-api · 3 missions`, `2 projects`, `empty`), the
  Workspaces row's two-line recipe. Choosing it **reveals** the group:
  every fold above it opens, a filter that hides it is cleared, the slim
  rail opens, and the header takes the focus. The palette is navigation
  only; it has no sub-steps or text entry, so renaming and moving stay with
  the header's own keys and menus. A mission row's meta reads
  `project · group · branch`, outermost first like the slim rail's flyout.
- **Mission Control, `group · workspace`.** The card's workspace atom gains
  the mission group's name before it, in the same mute mono with a `·`; the
  group truncates first (`shrink-[100]`). Nothing when ungrouped. No tint
  (the tint lives on the rail's chevron), no chip, no new band.
- **The archived-workspaces modal** names a mission's group before its
  branch (mute mono, `Fixes ·`). Restoring returns the mission to that group
  if it still exists, else it comes back loose; a group that is gone shows
  nothing, so the modal never promises a return it cannot make.
- **The keyboard's Move to group (`⌘⌥G`).** Rail-scoped: the rail's own
  `keydown` hears it only on a focused mission row or project line. The
  editor's and the scratchpad's `⌘⌥G` (go to line) are CodeMirror keymaps
  that only hear keys pressed in them, so the chord means one thing wherever
  the focus is, and no global binding is spent. It opens the submenu's
  choices as a menu of their own at the row (`MoveToGroupMenu`, MenuSurface
  chrome, `octo-menu-enter`; `⌘⌥G` on a Mac only, never Ctrl+Option, which
  is VoiceOver's; Ctrl+Alt+G elsewhere), with a mono header `Move to group` (`Move N missions to group` for a selection), the
  current group focused first and type-ahead on the group names. A mission
  row now also answers `⇧F10` and the context-menu key, like a project line
  and a group header, so every rail row has a keyboard path to its menu.
- **The selected row.** A multi-selection of missions (`⌘`-click on a Mac,
  Ctrl-click elsewhere; `⇧`-click; one project) has no colour of its own.
  A selected row that is neither active nor working takes a **static 2px
  sage bar in the identity edge's reserved slot** (`IdentityEdge`'s
  `selected`), and holds the hover ground (`bg-octo-panel-2`) and an ivory
  name. The edge is what tells it apart from a hovered row, which changes
  only its ground and name: in Onyx `panel_2` on the rail's `bg` is about
  1.1:1, too close to read alone. Sage, because the edge already speaks sage for
  "working" elsewhere in the rail and never brass for a status (§7); static,
  because marching is the working edge's. The active row keeps its brass
  edge and its raised `panel` card even when selected, and a working row keeps
  its marching edge, so brass still marks the one place you are. The
  selection holds only rows the rail draws: a row archived or deleted away,
  or folded out of sight (its group, project or project group), leaves it,
  so the menu's count always matches what is on screen.
  The selection's menu (`Group N missions…`, `Move N missions to group ›`,
  `Clear selection`) is plain MenuSurface rows. Missions only: projects have
  no multi-select.

### Run mode — the terminal card (Atelier, refined, 2026-11-30, #1352)

Spec §3.11 and §4.2. Run's canvas is **one card** and nothing else: the card
is where you act, the Companion says what surrounds it (principle 1).

- **The card.** `rounded-card` (12px), the card's quiet edge (`card-edge`)
  and `--lift-card` on the well (the surface ladder, owner 2026-12-01, §1.3:
  the terminal card no longer keeps the strong `border`; it stands off the
  well by tone and shadow), on `terminal-bg`, which every built-in theme puts
  on the card (Solarized Dark keeps its base03). `RunCard.tsx`.
- **The head** (38px, `card-head`, a `card-edge` line under it) is the session
  tabs: tabs and `+` from the left, the view's controls (the terminal ground
  toggle, then the layout button) at the right end. Controls are the 28px
  icon button; tabs are 26px high. The head is the one row that names a
  session (owner feedback on v0.4.169).
- **The terminal ground** (PR 6b). Off (the default), xterm sits on the
  theme's `terminal_bg`. On, every session's terminal takes the other ground:
  the theme's text as the ground, its background as the ink, and the
  other-ground ink set (§1). It changes xterm alone: the head, a split view's
  pane labels and the card stay on the theme. The toggle is a `Moon` or `Sun` icon button
  showing the ground the terminals are on now ("Terminal ground: switch to the
  other one", `aria-pressed` while on). The same choice is in Settings ›
  Appearance. A switch replays the pane's `.octo-fade-in` in place, so the new
  ground fades in rather than flips, and the terminal never remounts.
- **The body** is the panes, split by `hairline-soft`. A lone pane is the
  terminal alone, right under the head: no line of its own repeats the name
  its tab already shows. In a split view each pane sits under a 28px label
  (icon, name, the waiting suffix, the minus) on the theme's terminal ground
  over a `hairline-soft` line, so it reads as the top of its pane rather than
  as more chrome, and the focused pane's label keeps the `border-strong`
  focus line.
- **Corners survive the host.** The terminals are drawn by `TerminalHost` in a
  layer of their own, outside the card, so the card's clip never reaches
  them. Each `TerminalSlot` publishes the corners its pane rounds
  (`paneCorners`: the card's bottom corners, `calc(var(--radius-card) - 1px)`,
  on the panes that reach them), and the host rounds the frame. Any new
  surface that hosts slots in a rounded card does the same.
- **No entrance on the card itself.** A filled entrance (`.octo-fade-in`,
  `.octo-pop-in`: anything that keeps its opacity or transform) makes an
  element a stacking context, the rail's trap (see "A dragged block is a
  lifted surface"). On the card, it would rank the pane dividers' `z-10`
  inside the card, under the `TerminalHost` frames, so their ±3px grip and
  its washes would be lost over the terminals, leaving a 1px target. The
  head fades in; the panes enter on their own (the frames fade, a split
  view's labels rise). `RunCard.test.tsx` holds the dividers' ancestors free of
  filled entrances.
- **The terminal itself** (terminal polish, R3). Run stays a real terminal:
  xterm.js, nothing rendered into it. Its look is Settings › Appearance ›
  Terminal (`terminalPrefsStore`), and every choice applies to the open
  terminals in place, then refits.
  - *Density* is the padding around xterm, inside the pane: three token pairs,
    `--terminal-pad-{y,x}-compact` 6/10px, `-comfortable` 12/18px (the
    default), `-roomy` 20/30px (mirrored in `tokens.ts` as `terminalPad`),
    chosen by the pane's `.octo-terminal[data-density]`. The right side gives
    half its padding to xterm's 14px scrollbar gutter. The padding sits on
    `.xterm-container`; xterm opens in the unpadded `.xterm-host` inside it,
    because the FitAddon counts padding on the element xterm opens in as room
    for rows. Anything that aligns to the terminal's first column (the session
    header, the starting line) uses `--terminal-pad-x`.
  - *Type:* one monospace face (JetBrains Mono by default; the faces this Mac
    has in Settings), 13px, rows 1.45× the font size. Each curated face is a
    token, `--font-face-<key>` in styles.css (SF Mono's reaches the system
    face through `ui-monospace`), keyed in `tokens.ts` · `terminalFaces`;
    no component writes a family. xterm needs a literal stack, so it reads
    the token off `:root` as the colours are read; Settings' preview sets it
    as `--terminal-face` on `.octo-terminal-face`. The line height is a multiple of the font size, as in CSS, in
    every face (`xtermLineHeight` converts it for xterm, which multiplies the
    face's own height).
  - *Cursor:* a 2px bar in the theme's accent (on the other ground, its solved
    ink); block and underline on request. It blinks in the focused pane and
    stays still under Reduce motion; other panes show a hollow cell.
  - *Scrollbar:* a 6px rounded thumb in xterm's gutter, shown while the
    terminal scrolls or is pointed at, fading on the standard clock.
  - *Contrast:* `minimumContrastRatio` is the target our ANSI inks already
    clear on their ground, so xterm never recolours them and lifts only what a
    program brings (truecolor inks picked for another ground, ANSI black).
    Bold may brighten only where that adds contrast: every bright slot is its
    colour, but white and black.
- **The session header** (R3). An agent session's pane opens on one 30px line
  (`--session-header-h`) at its top, on the terminal's ground, above xterm and
  inside the pane (never in the card's head): a `Bot` icon, the agent's name
  in sans 12.5/500 ivory, then mono 11px meta in mute split by `·`: the
  version, the model (sage), the worktree (middle-truncated, `~` for home). An
  inset `hairline-soft` line sits under it, from the first column to the last.
  On the other ground it takes that ground's ink (70% for the meta). It shows
  only what Octopush knows (a value it can't vouch for is left out with its
  separator), only while an agent CLI holds the PTY, and only while the pane
  keeps 24 of xterm's own rows beneath it (their height read after every
  fit, so the zoom and xterm's rounding count): it never takes rows from a
  short pane. It folds
  on the grid-rows `Reveal`. A plain shell gets none: its prompt already
  says where it is.
- **No prompt line under the terminal** (owner, 2026-11-30): a PTY has its
  own input.
- **States.** *Empty:* the idle Octo, a serif headline, one sans line, an ink
  **Open terminal** (opening a terminal is everyday, not ceremonial).
  *Loading:* "Starting shell in ‹workspace›…" in the prompt's slot, the
  tab's dot is a hollow ring and its title reads `starting`. *Running:* the
  tab's dot is verdigris and its title shows the live command. *Error:* a rouge label **Session didn't
  start**, one sentence, a **Technical detail** disclosure, a ghost **Try
  the shell again**. *Offline:* one line above the card (`WifiOff` in amber,
  as in Talk): sessions on this Mac keep working; agent CLIs can't reach
  their models.

### Run mode — session navigation (shipped 2026-11-18; tabs since 2026-12-01)

Spec: `docs/superpowers/specs/2026-11-18-run-mode-and-rail-groups-design.md`,
Parts 2 and 3. Terminal navigation lives in the session tabs in the head of
the Run card (#1352; they were the mode band's right track, then a row above
the canvas), never in the Companion: the Companion collapses, and a collapse
must not remove the only way to change session.

**One row of sessions** (owner feedback on v0.4.169). The head held the
session cells and, under it, every pane carried a 32px caption: a lone pane
read its name twice, the cells' `+` repeated the window bar's "New session",
and the caption's `⋯` held the actions far from the name. Now:

- **The tab is the session's one home.** Its role icon, its name, a status
  dot and a chevron; its state in words and its `⌘⌥N` in the tab's `title`;
  rename on double-click or `F2`; its menu (Rename, Open beside, Show in pane…,
  Swap with…, Leave the view, Close session) from the chevron, a right-click, `⇧F10` or
  the context-menu key; a middle-click closes it. A fact with two homes
  drifts.
- **One `+`.** The strip's `+` (*New session*) is the only one; Run has no
  action on the window bar.
- **A split view labels its panes,** because which pane shows which session
  is the one thing a tab can't say (a tab is a session, not a place on
  screen). The label is the icon, the name, the waiting suffix and the minus;
  nothing else, so it never repeats the tab. A lone pane has no label.

The rules, reusable wherever a set of live things needs a compact switcher:

- **The icon is the identity; the number is the address.** A tab carries the
  session's **role icon** at rest, and it flips to its `⌘⌥N` number while
  **⌥** is held (`useModifierPeek` — ⌥ only, or every plain ⌘ shortcut would
  flash the strip on its way past), in the icon's 13px slot so the name never
  shifts. The hint arrives when the hand is already on the modifier — and
  nothing lives only behind the gesture: the number is also in the tab's
  title, the instant label and the `⌘⌥K` switcher.
- **Names while there is room.** Every tab carries its name in mono 11.5px
  (truncated past 16 characters) while every named tab fits, whatever the
  count: the strip is where a name shows now. Narrower, the focused tab keeps
  its name (and its chevron) while the others shed to 26px icon tabs; then it
  sheds too. The ladder below goes on from there.
- **An icon must encode difference.** A terminal glyph on every session says
  "this is a terminal" once per session — information the user already has. The
  session icon names what is *running* instead (`lib/sessionRole.ts` →
  `iconForSessionRole`): shell `ChevronRight` · dev `Globe` · build `Hammer` ·
  test `FlaskConical` · deps `Package` · git `GitBranch` · agent `Bot` ·
  editor `PenLine` · unclassified `Terminal`. Roles are **sticky** — only a
  placeable command replaces one — so identity survives the quiet between
  rebuilds (S1: slots hold their meaning while things run).
- **One channel per fact.** Two facts on one channel fight: a focused session
  that was busy could only show one of them. So:
  - the tab's **ink and ground are presence** — ivory on the card's ground
    and `--lift-soft` in a pane (the surface ladder's step above
    `card-head`, so the session on screen reads as part of the card under
    it), mute off screen. Under the pointer an off-screen tab takes half
    that step (`hover:bg-octo-card/50`): a hover is always quieter than a
    shown tab, in every theme, never a `panel-2` wash that outweighs it.
    Never brass: five busy sessions must not put five brass icons on screen
    (§7, "no status in brass");
  - the underline's **colour is focus** — a reserved 2px slot under the tab,
    brass under the focused pane's session and nowhere else. It no longer
    marches: work is the dot's;
  - the **dot is state**, one colour each (`sessionDotTone`, the law
    `StageDots` follows): **brass** when the session needs the user (Claude
    Code waits there, the focused session too, or it rang while it wasn't in
    focus), **rouge** when it didn't start or its setup failed, **verdigris**
    while something runs, a **hollow ring** while nothing lives in it
    (starting, or exited: a live flag of the store, kept across a workspace
    reload), **mute** at rest. A shell that didn't start beats a wait; a wait
    beats a failed setup script, which leaves a working shell. Static, not a second pulse,
    because the mode switcher's pulse owns that signal at the scope above
    (Law 2). The ring is a shape, so "nothing lives here" never depends on
    colour alone; and the words are always in the tab's `title`. An icon tab
    carries its dot in its corner, and only when it says something other than
    "at rest".
- **The chevron is the pointer's way in; the keyboard has its own.** It
  shows under the pointer, on focus within the tab and always on the focused
  session's tab. Every named tab keeps its slot, shown or not, and the
  chevron fades in by opacity alone (none under reduced motion): revealing it
  never moves a tab. (A review round tried collapsing the hidden slot to
  even out the gap after each dot; the next review sent it back, because a
  tab that widened under the pointer slid its neighbours and `+` out from
  under it. A constant width wins over an even gap.) It is not a tab stop
  (a `tablist` holds tabs): the tab carries `aria-haspopup="menu"` and
  `aria-keyshortcuts="Shift+F10"`, focusing it reveals the chevron, and
  `⇧F10` or the context-menu key opens the same menu. The one focus ring is
  drawn around the whole tab, chevron included (`.octo-session-tab`).
- **The label is instant and has no actions — for icon tabs.** An icon tab
  has no room for its name: hovering it, or focusing it from the keyboard,
  opens a label under it with no delay (the name in sans, then what the
  session is doing and its `⌘⌥N` in mono), because a native `title` takes
  about a second and six of eight sessions can share one glyph. A named tab
  has its name on screen and says the rest in its `title`. The label carries
  nothing to click, it is `aria-hidden` (the tab's accessible name is the
  same text), and it enters and leaves with `.octo-fade-in` / `.octo-fade-out`.
- **A pane has no `×`.** Taking a pane off screen keeps its session running,
  and `×` reads as "close" everywhere else: a session that looks closed while
  its agent keeps spending is the worst outcome here. Leaving the view is a
  **minus** (*Leave the view · the session keeps running*), on a split view's
  pane label, or *Leave the view* in the session's menu; Talk's terminal seat
  closes with the same minus. Closing is by name, at the foot of the
  session's menu, sage until pointed at (`MENU_ITEM_ROUGE`), or a
  middle-click on the tab, which asks exactly when the menu row would. The
  middle-click acts on the button's release, not on `auxclick`, which WebKit
  before Safari 18.2 never sends.
- **The layout button shows the layout.** Its glyph is the panes on screen
  (`PaneLayoutIcon`: one frame and its dividers, a single family for one to
  four panes). Pane count and orientation are chosen there, not in a
  session's menu: they belong to the view, not to a session. While a
  session is shown on its own, it shows the grid, which is what it edits.
- **The grid stays put** (owner report, 2026-12-10). The grid is a layout
  the user composed, and it changes only when the user changes it: a click,
  `⌘⌥N`, the switcher or `+` never puts a session in place of one the user
  placed. A session off the grid is **shown on its own** instead: the card's
  whole body, with the grid kept behind it (its slots unmounted, its tracks
  where they were, so coming back is the panes fading in where they were).
  Replacing a pane's session is always named: ⌥-click with four panes full,
  or a session menu's *Show in pane…*, opens a `MenuSurface` that lists the
  slots as mini-maps with the session each shows.
- **The solo strip** (`SoloStrip`, `RunPanes.tsx`): the pattern for a view
  that stands in for a layout the user will want back. A 28px line at the
  top of the pane, on the terminal ground over a `hairline-soft` line,
  exactly where a pane label sits, entering with `.octo-rise-in`: what the
  view is (*Shown on its own*, sans 12.5/500 ivory), what waits
  (*· your 4 panes wait in the grid*, mute, truncating first; the two words
  are the strip's `role="status"`, the button is not), and one ghost
  `sm` button back (**Back to the grid**, the grid's own `PaneLayoutIcon`
  as its glyph, `⌘[` as its key, since `⌘[` is the Mac's Back). No brass:
  nothing here is live or begins; no focus line: there is one pane.
- **The slot glyph** says where a thing sits in a layout: `PaneLayoutIcon`
  with `slot`, the layout's frame and dividers with that slot's cell filled
  (`currentColor`, 2 units inside its lines, at the cell `paneGrid` gives
  the slot at even splits, so glyph and panes always agree). 11px after a
  session tab's dot, in the tab's ink, while the grid has two or more panes;
  13px on a row of the Show in pane picker. It pops in (`.octo-pop-in`) as a
  session enters the grid or changes slot and fades out (`.octo-fade-out`)
  as it leaves; reduced motion drops the exit's wait. Its place is reserved
  on every named tab from the workspace's second session on (`SLOT_PX`,
  `reservesSlot`), so neither a session entering or leaving the grid nor
  the grid going from one pane to two moves a tab under the pointer, and
  its words (*· top-right pane*,
  `slotName`) are in the tab's `title` and accessible name, and in an icon
  tab's instant label, which has no room for the glyph.
- **Narrow, it sheds whole atoms, down to a floor** (E2). The names shed
  first (the focused one last); then the tabs fold from the left into one
  `N sessions` button that opens `⌘⌥K`; narrower still that button is a list
  icon. The fold button, the focused session's tab, `+` and the view's
  controls are the floor and never go: the strip measures its own row, the
  Run card's head, so it never competes with the mode switcher for a track
  (#1352). Past eight sessions the last tab reads `+N`.
- **A menu's opener toggles it, and the keyboard goes back.** A press on the
  chevron or on the layout button while its menu is open closes it and does
  not open it again; when the menu closes (Escape, a press elsewhere, a
  pick), keyboard focus returns to the tab or the button that opened it
  (`useAnchoredMenu`, and its rule in `SessionTabs`). A destructive row is
  rouge on keyboard focus as well as on hover.
- **Closing asks only when something would be lost mid-flight.** An idle
  session closes at once. A busy one (an agent or a command running in it),
  or one Claude Code waits in, opens a confirm on `ModalShell`, like the
  Abort confirm: a short question, *Keep the session* focused, *Close the
  session* beside it, Escape keeps it. The menu row carries its ellipsis only
  in that case, and a middle-click and `⌘⌥K`'s `⌫` follow the same rule
  (`useCloseSession`).
- **The focus line needs something to tell apart.** The `border-strong` line
  under the focused pane's label is drawn in a split view, the only place a
  label is.

Run's switcher is a visible row, not a keyboard-only one: it is the head of
the card it switches (#1352; it was the mode band's tail). A keyboard-only
switcher is a switcher nobody finds.

**Where the shipped work differs from the spec**, each because of what the
code can do today:

- **Close has no Undo.** A closed session's shell and scrollback are gone
  (`delete_terminal` removes the row and kills the PTY), so there is nothing
  to restore and no toast to offer it. Instead a busy session asks before it
  closes, and an idle one closes at once, as it always did.
- **`+` names no shortcut.** No key is bound to "new session". (`⌘T` was only
  a hint in the command palette, never a binding; the hint is gone.) Its
  title is *New session*, and ⌘⌥K and the palette open one too.
- **The attention dot:** a session that **rang** is marked while it is *not
  the one in focus* (the spec says "off screen"); a session put on screen in
  an unfocused pane keeps its dot until it is answered. A session Claude Code
  **waits** in is marked focused or not, since the line under the tabs that
  said so for the focused one is gone (owner feedback on v0.4.169).
- **The layout menu has one more row.** With two or three panes it adds
  *Automatic orientation*: the way back to the 72-column rule once a two-pane
  row has set an override. A layout that needs more panes than the workspace
  has sessions (plus the one empty seat) is disabled rather than filled with
  several empty seats, and a smaller layout never takes the focused session's
  pane off screen.
- **The floor costs the switcher its centre and its inactive labels.** The
  spec's floor (the focused cell, `+` and the layout button always stay) did
  not fit a small window with the rail and the Companion both open while the
  switcher stayed centred and fully labelled. The band's ladder pays for it:
  the labels shed, and below that the switcher slides left.

### Companion grammar (2026-11-18)

Three rules for the Companion in every mode. Talk, Review and Direct already
follow rules 1 and 2; new Companion work follows all three.

1. **The Companion never repeats the canvas.** It shows what surrounds the
   work on the canvas: what the canvas can't say about itself.
2. **It follows the focus.** Its content describes the focused thing (the open
   chat, the focused pane, the selected run), and says which one when more
   than one is on screen.
3. **A section that doesn't apply is not drawn.** When a section has no
   meaning for the focused thing (a context meter for a plain shell), it folds
   away through the grid-rows idiom; nothing is invented to fill it. A section
   that applies but is empty keeps its one calm line ("No runs yet", "The
   working tree is clean."); those empty states stay.

| Mode | Canvas | The Companion answers |
|------|--------|-----------------------|
| Talk | The conversation | Which chats; how full the context is and what it cost |
| Review | The diff | How the change was built; where the branch stands |
| Direct | The run | The runs and the current run |
| Run | Terminals | **Context** (the focused pane's Claude Code session: context meter, spend, cache share and model; not drawn for anything else in the pane, or when Octopush can't tell the figures are that pane's current session's) · **Changes** (the workspace's uncommitted files, each row opening Review) |
| Every mode | — | **The mission foot**: the mission's worked time, saving and spend, pinned under the sections; it opens the Logbook |

**Atelier, refined (2026-11-30, #1352, spec §3.5): the look.** Classes in
`src/lib/companionStyles.ts`; components `CompanionSection`, `CompanionLink`,
`CompanionFoot`.

- **Ground.** On the `companion` step of the surface ladder (§1.3: a hair from the chrome toward the well), a `hairline-soft` left edge. The header is the label
  "Companion" (`.octo-label`), 36px, nothing else: the toggle is the window
  bar's, and the Companion **folds to nothing** (no strip).
- **Sections** are split by **22px of space** (`SECTION_SPACE`), never a rule,
  and hold no framed card. A title is sans 12.5/600 in ivory
  (`SECTION_TITLE`); its meta sits at the right in mono 10.5, mute
  (`SECTION_META`). A foldable section folds from its title; the chevron is at
  the line's right end, shown under the pointer, on focus and while folded.
- **Rows** are 26px label/value pairs: a sans label in sage, a mono value in
  ivory at the right (`ROW`). A row that is a link is a quiet
  full-width button, `panel-2` under the pointer (`ROW_BUTTON`); the current
  one of a list (the open chat, the viewed run) is the raised `panel` card
  with `--lift-soft` (`ROW_CURRENT`).
- **Links** are sans 12.5/500 ivory with a trailing `ArrowRight` icon that
  turns brass and steps forward under the pointer (`CompanionLink`). Arrows are
  icons, never a glyph in the text.
- **The foot** is the mission line, `Worked 2h 10m · saved $1.10 · $3.93`, in
  mono 10.5 over a `hairline-soft`, pinned in every mode; a click opens the
  Logbook. It replaced Run's Mission section, Talk's mission row and Direct's
  Logbook card.
- **The work context's lists** are a small segmented control
  (`SEGMENT_TRAY`, `segmentClass` `sm`), not pills.
- **Brass** is left for a meter's fill, a link's arrow under the pointer, a
  paused run's status and the one ceremonial CTA ("Make it a project"). A
  cost is data: Talk's `spent`, like Run's Spent and the foot's spend, is
  ivory, never brass.

Run's sections (`CompanionRun`) follow the spec
`docs/superpowers/specs/2026-11-18-run-mode-and-rail-groups-design.md`, Part 4.
What they share, for any Companion section built after them:

- **One chrome.** Sections hang on `CompanionSection` (or its classes): one
  title each, 22px of space after each, no framed cards inside the panel.
- **The title's `meta` says which one.** A section about one thing (a
  session) or one figure (`3 files · +84 −12`) puts it at the right of its
  title: mono, mute, and the part that truncates.
- **Figures stay with their owner.** A section that follows the focus is
  cleared when the focus moves and shows the newly focused thing's figures
  only once its own answer arrives; an empty or failed read clears it too.
  While it folds away it keeps what it showed until it has left. Where the
  owner can't be established (Run's Context: see `docs/FEATURES.md`,
  "Session usage"), the section is not drawn.
- **Label and value rows** are 26px pairs: a sans label in sage, a mono value
  in ivory.
- **Brass in Run** is the context meter's fill and a link's arrow under the
  pointer. A file path keeps its file name whole (`MidTruncate`, the tail
  pinned to the name).

### Review mode — the canvas (Atelier, refined, 2026-11-30, #1352)

Spec §4.5. The navigator and the canvas sit on the well (§1.3), 12px apart; what you act on is a card (`card`, `card-edge`, `--lift-card`), its file header on `card-head`.

- **Navigator** (`ReviewSidebar`): 232px by default (200–640, the resize handle in the gap), folds to a 44px strip (folded by default on a narrow Review area). Where the area can't hold it beside the canvas at their least widths (below `OVERLAY_BELOW`, 572px: a 960px window with the rail and the Companion open), it opens **over** the canvas, a lifted panel (`LIFTED_GROUND`, `octo-menu-enter`) beside the strip and under the canvas's toolbar, at its own width, so neither its opener nor Accept all is covered. It is a drawer: it takes the focus as it opens, folds on Escape, a click outside or a picked file, and gives the focus back to its opener (which carries `aria-expanded`); what it opens out of its own DOM (a menu, a confirm) counts as inside. The strip stays in flow, so the canvas never moves. Head: the small segmented control filling the width (`Changes · N` / `Files`, each with its icon) and the fold icon (`PanelLeft`). The folded strip's open panel is raised on `panel` with `--lift-soft`, never brass. Changes: the conflict card when there is one, then "Staged" and "Unstaged" in the label voice (count in mono; the unstaged diff's `+N −M` at Unstaged's right; **Unstage all** as a quiet text action), 30px rows (stage box on the control edge, status letter in mono, never brass, the shortened mono path, Discard as an `X` icon on hover or focus). At the foot, the **commit card** (`panel`, `hairline-soft`, 12px, `--lift-soft`; `border-strong` while the focus is in it): the message in sans 13, then a bar on a `hairline-soft` top line with Draft (`PenLine` icon), Amend (checkbox) and the git menu (`⋯`). Under it the provenance switch row, then **Commit** as a split ink button (the chevron's menu: Commit and push, above the row, 224px but never wider than the row; an item that can't run stays focusable, mute, with its reason in a second mute line), then Push (ghost) · Fetch · Pull (quiet), then Open a pull request (quiet). Files: "Files" in the label voice with the filter and show-ignored icons at its right.
- **Toolbar**: one row on the ground, 10px above the diff. Diff / Editor and the diff's source are small segmented controls; the Markdown layout is a small segmented control of icons. At the right, icon buttons (Side by side, Ignore whitespace, Tests, Commit history), the review pass (`ScanSearch`), then **Accept all** as the ink casting at the end, next to the diff: it ends the review, so it outweighs a hunk's ghost Accept (#1924). Nothing in the toolbar spends brass.
- **File card**: one per file, 12px apart; `overflow: clip` (never `hidden`, which would make it a scroll container and unstick the hunk headers). Header 40px: the status letter in an 18px `panel-2` square, the mono path (middle-truncated), the hunk count (a word when there are none: `Binary`, `Renamed`…), then the fold chevron and **Mark as viewed** (a check icon, verdigris once viewed).
- **Hunk header** (spec §3.10): 34px on `card-head` (the surface ladder; it was `panel-2`) between `hairline-soft` lines, sticky. The range in mono (`Lines 12–20`, both sides in its title), `+N` verdigris, `−N` rouge; then Why? (quiet, `CircleHelp`), Ask for a change (icon), Reject (quiet), Accept (ghost), at the small button size. The focused hunk: the sanctioned `⟶` in brass before the range and a 2px brass edge inside its left side. Code rows are 24px, mono 12. The Why? drawer opens under the header that asked, on `panel`.
- **Binary body** (#1890): a summary line on `card` (a `StatusLine`, 36px while folded), the kind in sans ivory and its numbers in mono sage (`old → new`), then, for an image, the stage: `well`, as tall as the card's width and the window give (`clamp(368px, 68cqw, min(62vh, 760px))`; `36cqw` for two halves), never as the image asks, so nothing under the pointer moves as images load. Two versions share one scale; an icon (72px or less) is drawn whole times larger, pixels sharp; "Before" and "After" are labels. The view switch is a small segmented control of icons; the swipe's divider is ivory with an onyx edge (brass only while it holds the keyboard focus). **Any transparent image sits on `.octo-checker`**, two mid-tones mixed from the theme's ink and ground, never on a bare ground: black art disappears on Onyx and white art on Vellum. A hairline outline says where an image ends. The same stage opens at the window's size in a sheet (`ImageSheet`): `SHEET_FRAME` under the window bar, a `SHEET_HEAD` with the mono path, its numbers and the controls, no foot.
- **States**: *Empty*, a serif headline (26px), one sans line in sage, and a sans link with an arrow icon where one applies. *Loading*, a card with the label "Reading the diff…" and three static skeleton rows, fading in after 120ms; never a spinner. *Error*, the label "Couldn't read the diff" in rouge, one sentence, and a ghost **Read it again**.
- The reject undo and the test output are cards under the diff; the review pass is a card over the diff's right side on `--lift-float`.

### The New mission sheet (Atelier, refined, 2026-11-30, #1352)

Spec §3.6, §3.7, §4.6; two steps and quiet rows since #2155. The wizard sheet pattern, as `MissionCreator` draws it:

- **Frame:** `ModalShell` (`closeOnBackdrop={false}`: like a macOS sheet it never closes on an outside click; `yieldEscape`: an inner menu or popover keeps its Escape), 620px, `panel`, `border`, `rounded-sheet` (14px), `--lift-float`, over `--scrim`. It scrolls inside its body, never past the window (`max-h: 100vh − 48px`).
- **Header (52px, a `hairline-soft` rule):** the project as a `Chip` with a small verdigris dot, the step index (mono number, sans name; current ivory and `aria-current="step"`, the other sage), then Close (`X`, "Close · Esc"). A step already answered says its answer, not its name: `1 Test a ticket` (#2155).
- **Body:** one serif headline (24px, upright) and one sans line in sage, then the step. A step asks one thing: its field, 34px on the ground with the control edge (`border-strong`), brass while focused, named by the headline and an `aria-label`.
- **Footer (on the ground, a `hairline-soft` rule):** key hints in mono at the left, or Back as a quiet button; the one ceremonial CTA (**Begin the mission ↵**) at the right of the last step. A step whose choices are their own way on (the cards) has no Continue. The hint names the key that works where the focus is: `↵`, or `⌘↵` in a field where Return is a new line.
- **Focus across steps:** a step change never drops the focus to the page: the sheet (`tabIndex=-1`) holds it while the body crossfades, then the step's first field takes it on mount. A sheet a dialog opened names that field as the `ModalShell`'s `initialFocus`. A key hint like ↵ always sits in a mono `<kbd>`.
- **A popover that only explains** and scrolls makes its scroll area a named region with `tabIndex=0`, so the keyboard can reach and scroll it.
- **Choice cards (§3.7):** one radiogroup with one tab stop; each card on the sheet's ground (`bg`), 10px, `hairline-soft`, `border-strong` on hover; chosen: `brass-dim` edge, `brass-ghost` ground, brass icon. Title sans 13.5/600 with a 15px icon, one line of sage help, the key in a mono corner on `panel-2`.
- **Quiet rows (#2155):** what the mission starts with, already filled in, under the one thing the step asks. One row each, at least 38px, split by `hairline-soft`: the key in the label voice in a 56px column, then the value, sans 12.5 or mono 12 in ivory, with no icon, because the row names it. A value is changed where it stands: a list behind a small chevron (`Selector`, `BaseBranchPicker`, both the keyless fact without its icon); a name in place, in a field that shows its edge under the pointer and while edited, with a mute `Pencil` beside it; a longer thing opens under its own row (`Reveal`), on the value's edge. What there is to say about a value sits under its row, in one line. What never changes for a person isn't a row.
- **Switch rows:** the mono name over one sans line that says what turning it on costs, the `Switch` at the right, split by `hairline-soft`.

### Direct mode — canvas patterns

Direct introduces a set of new visual patterns. Use them only in Direct mode; don't migrate them into other surfaces.

**Substrate colours** — identify the execution substrate of each pipeline stage.

| Label | Color token | Use |
|------------|-------------|-----|
| `api`      | `--color-octo-state-blue` | Stage runs via the Claude API directly |
| `cli`      | `--color-octo-state-purple` | Stage runs via a CLI agent (Claude Code or Codex) in the worktree |

Atelier, refined (#1352 PR 8): on the run track and the builder's nodes the substrate is **plain mono in its state ink**, lowercase, no pill and no fill (the spec's "no pills"); the builder's substrate segmented control tints its chosen segment with the state ghost. Never use these two colors outside Direct's substrate marks.

**Provider dot tokens** — `--provider-anthropic / -openai / -deepseek / -ollama` exist for the decorative identity dots in the ModelPicker (and Direct surfaces that embed it). Decorative only; never for text or borders.

**Atelier form controls** (`src/components/controls/`) — `Button` and `IconAction` (the five castings, §4, #1352), `Chip`, `SegmentedControl` (restyled by #1352, §4), `Switch` (§4; `TogglePill` is retired), `Stepper` (a `role="group"` named by its setting, in the segmented control's tray, `SEGMENT_TRAY`: the `border-strong` edge and 28px of the small `SegmentedControl`, never the hairline; its steps are lucide `Minus` / `Plus` at a segment's 22px with a title, never text glyphs; the value an `<output>` that is a polite live region, so each step is announced; at a limit its button is `aria-disabled`, never `disabled`, so the keyboard focus stays on it), `Sheet` (`SheetHead`, `SheetTitle`, `SheetFoot`; §4 "Sheets, dialogs and palettes"), `Listbox` (sans 13 with a `ChevronDown`, the list on `LIFTED_GROUND` at 10px, a brass `Check` on the chosen option and the inset brass edge on the keyboard's row; it closes on an outside press heard in the capture phase, so the press that starts a window drag, which Tauri stops at the document, closes it too; portal + fixed positioning; **keyboard-navigable — a full native-`<select>` replacement**: type-ahead, arrow/Home/End roving highlight via `aria-activedescendant`, Enter/Space select, Escape/Tab close, `triggerClassName` to match a form's sibling inputs), `IconButton`. **No production surface uses a native `<select>`, checkbox, or number spinner** — `grep -rn "<select" src --include='*.tsx' | grep -v .test.` returns nothing; new form UI must reach for these controls first.

**The run view's grammar (Atelier, refined, #1352 PR 8, spec §4.4; classes in `src/lib/directStyles.ts`).** The run view sits on the canvas's ground (the well, §1.3), padded 12px 14px: the run header and the stage track are chrome, the focus pane is **the one card** where you act (`DIRECT_CARD`: `card`, `card-edge`, 12px, `--lift-card`; its stage header on `card-head`), the ledger is a mono line, and the decision card appears only when the run waits on you or has ended. Nothing else is standing chrome: the panel bands under the header and the track are gone.

**Run header** — `Stage 2 of 3` in the label voice, the brief in sans 13 ivory (truncated; a button that opens the full brief, its `Maximize2` icon shown under the pointer and on focus), then Pause / Stop stage / Abort as 28px icon buttons (`iconButtonClass`; always mounted, faded and natively disabled while not applicable, Abort rouge under the pointer). The brief here is a line, not the headline: the brief's 17px serif is the launcher's.

**Run track (`RunFlow`)** — the horizontal stage list under the header, governed by Law 1 (depth of field) and Law 2 (single beacon).

- Each stage is a **two-geometry small card** on `panel` (10px, `hairline-soft`): the **subject** (running / awaiting-checkpoint / failed / selected) renders at full ink, 220px wide with `--lift-soft` — gate mark (if any) + role icon (`iconForRole`, mute) + the title in sans 13/600 + status glyph (a hard halt shows a rouge `AlertTriangle` with a `role="img"` name instead of `✕`; a transient halt keeps the amber `⟳`), then the status word in sans 12 sentence case (sage; rouge Halted, amber Stalled, mute Aborted) + a fixed-width `5ch` tabular timer, one fixed-height mono 10.5 live line (running activity / done verdict / idle cost and tokens, S1), and a mono meta line (arabic position · model · context · notes in sage · the substrate in its state ink), plus a loop badge (`⟲ {iter}/{max}`, brass, then a mute "back to N") when the stage loops back. Every other stage recedes to a dimmed **essence** — 150px, `opacity-[0.55]` rising to `opacity-[0.85]` on hover/focus — role icon + title + status glyph + arabic position · cost · tokens only. A cost is ivory, never brass. The selected card takes the brass-dim edge on brass-ghost. Nothing is dropped; full detail is one click away in the focus pane. The 17ch / 30ch shed rules (`essenceShedsTokens`, `subjectShedsContext`) are measured for these widths at 10.5px mono.
- Stages connect left-to-right with **solid 1px drawn lines**, 22px long, not glyphs: `--brass-line` (55% alpha brass) once the stage to the left is done, `--hairline` ahead — progress visibly fills in as solid ink, never a gradient. The `⟜` gate mark renders on the gated card's own header, not on the connector.
- Only the card matching the single beacon (`beaconStageId`, from `lib/beacon.ts`) carries `octo-stage-pulse`; a card's own status color (running verdigris border, awaiting brass, failed rouge, stalled amber) is independent of whether it currently holds the beacon — and the pulse follows that color: a running beacon pulses verdigris (`.octo-stage-pulse-running`), never brass. (The prototype draws the running subject's edge in brass-dim; the app keeps verdigris, because a running stage is never brass, #749.)
- The track scrolls horizontally (`RunFlowNav` chevrons, 28px icon buttons, appear only on overflow: "Earlier stages" at the track's left edge, "Later stages" at its right, each beside the stages it brings back); the focus pane below is always visible. An edge that hides stages fades out with a 32px `mask-image` edge-fade (`railEdgeFade`), so a connector whose stage is scrolled away never reads as a broken line.

**Focus pane (`StageFocus`)** — the one card, filling the canvas under the track.

- Shows the selected stage's artifact: a markdown plan, a code diff, or a test result.
- Header: **one row**, wrapping as a whole when narrow — role icon (mute, with `title`) + the stage's name in sans 13/600 + its role in the label voice only when the name is the author's own + the model in mono + the attempt navigator; at the right the context reading, tokens (mute) and cost (ivory), then the director's controls: the gate `Switch` beside "⟜ Gate", edit and re-run as 28px icon buttons. The serif title row and the mono brass role eyebrow are retired.
- Journal entries are **ledger rows** (`direct/JournalItems.tsx`, shared with the Talk crew journal): tool icon (`iconForTool`, 12px mute) + the tool in mono caps (10.5, mute, tracked 0.06em) + its target in sage + ✓/✕ and the truncated result detail at the right. Prose is sans 12.5 sage; a notice is a mono 11 meta line in mute (no brass eyebrow); the artifact's text stays mono 12.
- A halt is a banner with a 2px status edge on its ghost tint (`HALT_CARD`), "stage halted" after an `AlertTriangle` (or "⟳ awaiting retry" in amber), the error in mono; it stays sticky over an opaque `panel` layer.
- For code stages, the worktree diff is embedded beneath the artifact using the same diff styling as Review mode (`--verdigris` adds / `--rouge` dels).
- Labels inside it ("archived attempt", "sent back with", "worktree when this stage finished", "work journal") are the label voice.

**Decision card (`RunControlBar`)** — docked under the ledger line while the run waits on you (a `⟜` gate, a halt, a question, a plan limit, a draft) or has ended; it appears with `.octo-fade-in` and its editors unfold through `<Reveal>`.

- One row: the state word in the label voice in its status ink ("⟜ checkpoint" brass, "stage halted" rouge after an `AlertTriangle`, "⟳ awaiting retry" amber…), one sans sentence with the stage's name in ivory ("Verify holds the gate.", "Fix ran out of turns"), then the actions, which wrap below as a group on a narrow canvas.
- **Casting** (spec §2.3, §3.8): the one primary is **ink** at the right edge and carries the beacon (Approve, Resume · N turns, Re-run · N turns, Send answers, Keep it); the secondary beside it is **ghost** (Send back to {role}, Re-run, Re-run with feedback); the rest are **quiet** (Reject, Abort, Accept partial work, Discard changes). Only a CTA that starts something stays **ceremonial** (Begin this run, Begin it step by step). An amber caution's Resume and a guard override (Proceed regardless) are ghosts in their status ink (`toneButtonClass`), never brass; the amber Resume pulses amber when it holds the beacon.
- The loop meter (`review loop · 2 of 3 used`) renders in a fixed slot in the label voice with tabular numerals and turns brass at the cap.
- Confirms (abort, discard, keep what exists) are sheets (`DIRECT_SHEET`): a serif headline, sans copy, a quiet keep and the rouge or ink action.

**Ledger strip (`RunLedger`)** — a single calm mono 10.5 line on the canvas's ground between the focus card and the decision card, **savings-first** (the differentiator leads); it wraps rather than clips.

- Format: `saved $0.089 · 86% under all-premium · spent $0.014 · at most $0.50` — verdigris saved value, ivory spent value (a cost is data, never brass), mute labels, all `.octo-tabular`. The budget reads "at most", the launcher's word for it. No baseline ⇒ `baseline unavailable` (the slot never disappears). (The prototype leads with spent; the app keeps savings first, the doctrine above.)
- No progress bar beneath: the printed `N% under all-premium` is the one encoding of the savings share. Clicking the line (a chevron icon, `panel-2` under the pointer) unfolds the per-stage breakdown via `<Reveal>`.
- **Completion moment:** when a run completes, a one-shot **solid** brass line (`.octo-sweep`, no gradient) crosses the strip and a serif phrase restates the savings. The one ceremony in Direct; failed/aborted runs get none.

**The launcher ("The Commission", `PipelineSetup`; Atelier, refined, #1352 PR 7, spec §4.4)** — a composition surface, not a wizard, in a 760px column. Reading order:

1. **The headline** "Direct the work" (serif 28px) and one sans line; under it, offline only, the line that says what still works.
2. **The brief card** (the composer card of §4, `data-tour="direct-launcher-brief"`): the brief in serif 17px/1.5 (a brief is the headline of a run), then the bar — the linked-issue `Chip`, **Ship an issue** (quiet, `CircleDot`), the **At most** fact (the budget, its input and the estimate in the popover), the **Runs in** fact (a sandbox / this Mac / read-only), the unattended fact (`Moon`: "Runs unattended" for Pro; `Pro` with the upsell popover for Free), a spacer, and **Begin the run ⌘↵**, the ceremonial `Button`, carrying the single beacon (`.octo-stage-pulse`) only when ready. Disabled, it is the ceremonial frame in mute on a hairline, focusable, the reason in its `title` and again in one line under the card. The bar's facts open one at a time: the launcher holds which (`openFact`), as the Welcome desk does; a fact also closes when the focus leaves it, and its popover slides to stay inside the canvas (`usePopoverFit`).
3. **The notes**: every preflight line, between the card and Crew, each an `AlertTriangle` (amber) or `Info` (mute) icon and one sans sentence (versions in mono). None blocks; each says the run can still begin.
4. **Crew**: the label, then the estimate (mono 11, mute, the range in sage, the saving verdigris, the per-stage breakdown in its tooltip) and **Import a crew** (quiet) on its line; the ticket rail, a radiogroup of 150px `PipelineTicket` cards (`panel`, soft hairline; chosen = `--brass-dim` edge + `--lift-soft`; every crew at full ink, the depth-of-field dimming dropped in the launcher; one tab stop, the arrows move without choosing) and the dashed **Compose a new one**; the chosen crew's description (sans); its **stage line** (`StageFlow`, a card: role icon in mute + name in sans ivory per stage, solid 22px hairline connectors, `⟜` and `⟲ ×N` in brass, mute mono meta for an override, an effort or an escalation, and the pencil icon button that unfolds the crew editor); the runs-left line (`3 runs left this month · Free`, mono, tinted by how much is left); the crew suggestion line; the repo's crews under the label "From this repo".

No rule anywhere; structure is the card step and space. Brass in the launcher: the open fact's icon, `⟜` / `⟲`, the `&` seal on an Octopush original, the ceremonial CTA's frame and its beacon.

**The builder (`PipelineBuilder` + `builder/*`)** — Atelier, refined (#1352 PR 8). The head is a label ("Crew builder"), the crew's name as the surface's one serif headline (24px input) and its description as a sans sentence. Nodes are small `panel` cards (10px, `hairline-soft`, `--lift-soft`): role icon + the name in sans 13/600 + status, meta `archetype · model` in mono 10.5 with effort and escalation in sage; gate nodes carry `⟜` before the icon; the substrate is plain mono in its state ink. The selected node takes the brass-dim edge and a 3px brass-ghost ring and its icon turns brass. **No beacon in the builder** — nothing needs the user in an editor, brass marks selection only. Edges: normal flow is a calm brass hairline with a minimal arrowhead; a review-loop edge is a **dashed** `--brass-line` arc with a `⟲ ×N` badge (a 6px `panel` chip, mono, no caps; dashed is structure, not a gradient); a selected edge's disconnect ✕ is a 24px 6px-corner button, rouge under the pointer. The palette is a small `panel` card with the soft lift: "Stages" and its groups in the label voice, roles in sans; folded, a raised "Stages" button. The toolbar (undo, redo, tidy, export, copy) is a small `panel` tray of 28px icon buttons; the zoom controls and the minimap are small `panel` cards (8px), `panel-2` under the pointer. The inspector reads like the Companion: on the window's ground with a soft hairline at its left (on a builder narrower than 640px, `STACK_DOCK_BELOW`, it docks under the flow instead, full width and 48% of the height with the hairline above it, so the graph keeps its width), a header of icon + name (+ the archetype in the label voice only for a custom name) + a 28px close, groups split by 22px of space (no rules), field names in the label voice, fields on `border-strong`, the gate a `Switch` beside "⟜ Gate", tools and MCP servers as choice chips (§4), substrate and loop mode small segmented controls. The action bar puts the validation read-out at the left (the first blocker in rouge, else the first caution in amber, after "Name the pipeline to save it" in sage for an unnamed crew, else `4 stages · ready` in mono) and Delete (quiet, rouge under the pointer), Cancel (quiet) and the ink **Save pipeline** / **Save as my copy** at the right edge; a save that can't happen says why in its title. The `Listbox` (Archetype, Return to) reads in sans since the sweep (§4 "Atelier form controls").

### Full-screen rooms (Settings · Mission Control)

A **room** is a transient, full-screen overlay for an **app-scoped** concern —
something that belongs to the whole app, not to one workspace, and therefore
cannot live in Canvas or Companion. It is NOT a dialog (no ModalShell): it
frames a destination, not an interruption. Rules:

- Use **`<OverlayRoom>`** (`src/components/primitives/OverlayRoom.tsx`) — it owns
  the container (`absolute inset-0 z-40`, onyx + `--brass-faint` radial wash,
  `octo-fade-in`) and the capture-phase Escape handling (defers to ModalShell
  dialogs stacked on top at z-50; never hijacks Escape from a focused field).
  `<RoomClose>` is the canonical Close: a quiet `Button` reading `Esc` (mono,
  mute) and "Close", titled with its label and `(Esc)` (#1352 PR 13).
- **`<RoomHeader>`** (same file, #1402) is every room's header. A room covers
  the window bar, so the traffic lights draw over its top-left corner; the
  header does the bar's two jobs there: a `--bar-h` (44px) line, the line
  the lights sit in, with the window controls' room on its left
  (`WINDOW_CONTROLS_ROOM`, the class the bar's left track takes, so the two
  can't drift), and `data-tauri-drag-region="deep"`, so the window drags from
  any point of it but its controls. Callers pass their gap and right padding
  only; never a left padding, a vertical padding or a height of their own
  (`expectRoomHeader`, `primitives/roomHeaderExpect.ts`, refuses them). A
  header that wraps (the Logbook, Mission Control) gives each item the bar's
  height, so every line is a bar line and a narrow window drops the right
  cluster to a second line instead of overprinting. Notes with selectable
  text (Mission Control's sign-in command, `.octo-selectable`) go under the
  header, outside the drag region. A popover inside a header closes on a
  press in the capture phase, since a press that starts a window drag never
  bubbles past Tauri's `document` listener (`genesis/Fact.tsx`).
- Header (Settings, Atelier, refined, #1352, spec §4.8): a `RoomHeader`; the
  Octo at 18px, the room's name in the label voice (`.octo-label`), and at the right a
  quiet `Button` reading `Esc` (mono, mute) + "Close". No serif headline in the
  header: each pane carries one. Mission Control and the Logbook take the
  same header since the sweep (PR 13): the Octo, the label, then their own
  facts (the fleet's counts and ledger; the scope and period switches and the
  totals) and actions, and `RoomClose`. Their bands and table heads are in
  the label voice; their cards are `panel` cards on `--lift-soft`.
- **Settings nav:** 220px on the room's ground, a `hairline-soft` right edge;
  groups in the label voice; rows 32px, 6px, sans 13 in sage (ivory on
  `panel-2` under the pointer); the current row takes `panel` + `--lift-soft`
  and ivory ink, never a brass fill or a brass edge. Weight and height never
  change between states, so switching tabs moves nothing.
- **Settings panes — cards of rows** (`settings/shared.tsx`): `PaneHeader`
  (one serif 24px headline, the pane's name, over one sans 13px line in sage),
  `SectionTitle` (sans 12.5/600 ivory, optional sage help line; never mono,
  never brass), `SettingsCard` (`panel`, `hairline-soft`, `rounded-card`,
  `--lift-soft`, rows split by the soft hairline) and `SettingRow` (title sans
  13/500, help sans 12 sage, the control at the right: a `Switch`, a field on
  `border-strong` (`ROW_INPUT`), a small `SegmentedControl`, a `Stepper`, a
  quiet or ghost `Button`). `ToggleRow` and `SegmentedRow` are rows of that
  shape. Sections are 22px apart (`PANE_SECTIONS`). A row's status line
  ("Saved") is mono 11px verdigris. The `Switch` is 30 × 18: off, a
  `border-strong` track and a sage knob; on, brass-ghost under a brass-dim
  edge with a brass knob (the one place a setting spends brass: it is live).
- **Master and detail inside a pane** (Models' providers, Issue tracking's
  trackers): the master list sits on the room's ground like the nav (32px
  lines, the current one the raised `panel` line, `aria-pressed`); the detail
  is a card headed by the item's name (sans 13.5/600) and a chip.
- **Stats** (`Stat`): a card; the label in the label voice, the figure mono
  18, its note mono 11. Usage's mode cards are choice-like buttons: the soft
  hairline at rest, brass-dim edge on brass-ghost when chosen.
- **A Settings dialog** (`DIALOG_FRAME`): the sheet's frame at 360–420px,
  `DIALOG_LABEL` (sans 12.5/500) over `DIALOG_FIELD`s, Cancel quiet and the
  primary ink at the right.
- **Choosing a theme** (Appearance): `panel` cards (10px, soft hairline) in a
  2-column `radiogroup`; the chosen card takes a brass-dim edge, the soft lift
  and a brass check. Arrows move focus without applying (applying repaints
  the window); Enter, Space or a click applies.
- Settings panes share one content column: `Settings.tsx` renders every pane
  inside `max-w-[var(--settings-content)]`, so cards and notes end at the same
  x on every tab. A pane never sets a width of its own; one that needs two
  columns (Models, Integrations' issue tracking) splits inside the column.
  `settings/contentWidth.test.ts` fails if a pane brings back a pixel
  `max-w-[…]` (a ModalShell panel is not pane content and is exempt).
- `closeOnEscape={false}` leaves Escape to the room's content: New project
  holds the genesis desk, whose facts take Escape on `document` in the
  capture phase, after the room's window-level listener would already have
  closed it. Such a room listens itself, in the bubble phase, and still
  ignores Escape from a field or under a dialog; once it handles one it stops
  its propagation, so nothing behind the room acts on it. A room moves focus
  into itself when it opens and back to its opener when it closes.
- A room is **entered from existing chrome** (the window bar, the rail foot, a shortcut) and never
  persistent — it adds zero standing pixels. One room per concept (§9).
- Current residents: **Settings** (`⌘,`) and **Mission Control** (`⌘⇧M`) — the
  fleet cockpit: every active Direct run across all workspaces as live crew
  cards in triage bands (Needs you / In flight / Settled; 32px premium breath
  above each band's eyebrow, 12px from it to the first card row) with Law 1 ink
  grading (needs-you full ink, in-flight `opacity-75`, settled `opacity-45`
  rising to `0.85` on hover/focus), each card carrying `StageDots` (not
  numerals — the roman-numeral micro-track is retired) plus a fixed-width
  time-in-state slot (`mm:ss` rolling to `Hh MMm`, S1/S2 — there is no
  `WAITING {n} MIN` eyebrow), a fixed-slot live ticker (S1/S5: activity /
  "{stage} holds the gate" / halt reason / settled epitaph), and the
  savings-first fleet ledger. Law 2's fleet scope: only the **longest-waiting**
  needs-you card pulses (FIFO by `statusSince`); every other needs-you card
  keeps a static brass border. The header shows a combined live-cost figure
  (`saved $X · Y% under all-premium · spent $Z`; saved verdigris, spent ivory)
  over active runs only — this
  figure is Mission-Control-only; the window bar's `RunsTray` chip dropped it (see
  §9/FEATURES for the chip's own vocabulary).

### Status bar (bottom)

A single full-width strip at the very bottom of the window (24px,
`--status-h`), beneath both the rail and the main column. It is the one
sanctioned piece of bottom chrome. Rules (Atelier, refined, #1352):

- `bg-octo-chrome` (the surface ladder's chrome, §1.3), top `border-octo-hairline-soft`, JetBrains Mono `text-[10.5px]`.
- Labels and readings in `text-octo-mute`/`text-octo-sage`. No brass: nothing
  here is live or begins.
- Calm: no motion, no spring. It informs, it doesn't perform.
- Residents: at the left, the live Octo at 14px (its body language is the
  app's state, `useMascotState`) and `Octopush · project` (the project
  middle-truncated in 240px); at the right, the performance monitor (RAM +
  CPU + disk free). Future bottom-bar content must keep this quiet,
  single-line character.
