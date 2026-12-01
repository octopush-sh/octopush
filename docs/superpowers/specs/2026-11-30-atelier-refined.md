# Atelier, refined

A design-system revision for the whole Octopush app. Approved by the owner on 2026-11-30 (epic #1352). It lands in the PRs of section 6; a surface is shipped only once its PR is in a stable release.

- **Prototype:** [`2026-11-30-atelier-refined-prototype.html`](2026-11-30-atelier-refined-prototype.html) (same folder). Self-contained, all eight themes, four modes, five states per mode, New mission, New project, Settings. Deep links: `#mode=talk&st=error&theme=vellum`, `#overlay=mission&mStep=2`, `#overlay=settings&tab=appearance`.
- **Read against:** `main` at `b0ed63d4` (v0.4.158): `CLAUDE.md`, `VISION.md`, `docs/design-system.md`, `docs/FEATURES.md`, `src/styles.css`, `src-tauri/src/theme.rs`, and the Welcome desk (#1341, `GenesisPrompt.tsx`, `genesis/ModeChoice.tsx`, `genesis/Fact.tsx`).
- **Binding inputs:** every theme stays and the default stays atelier; serif CTAs only for actions that start something; no pure white (since 2026-12-01, except Vellum's card: §7); no `✦`, no ornamental `⟶`, no emoji; no pills; arrows are icons; no feature is lost.

Sections 1–3 are the system. Section 4 is one part per surface, each with layout, copy, states and an inventory. Section 7 lists what needs the owner.

---

## 1. Principles

1. **One bar, one card, one Companion.** The window has one bar (identity, modes, the mode's one action). Each mode has one card where you act (the composer, the session, the diff). The Companion says what surrounds it. Nothing else is standing chrome.
2. **Ground, then card, then nothing.** Chrome (bar, rail, Companion, status) sits on `bg`. What you work on sits on `panel` cards with a 12px corner. Structure comes from that one step and from space. A border is drawn only where a control needs its boundary or two things would otherwise merge. *Since 2026-12-01 the ground is a ladder (§2.4): chrome, the Companion, the well under the cards, a card's head and the card, each its own tone in every theme.*
3. **Three voices, strictly cast.** Spectral: headlines and the CTAs that start something. Sans: every label, control and sentence. Mono: data only (paths, branches, ids, amounts, counts, keys, code). Labels stop being mono; a label is not data.
4. **Read at rest, change in one click.** Every setting of an action is a fact you can read without opening anything (`At most $1.50`, `Edit freely`) and change in a popover above it. No setting hides behind a disclosure, and no icon stands alone for a value.
5. **Brass means "this is live or this begins".** It marks the chosen thing's icon, the focused session, the attention beacon, a meter's fill and the ceremonial CTA. Everyday primary actions use ink, not brass. Target stays ≤ 5% of pixels.
6. **Calm and native.** 6px controls, 12px cards, 14px sheets. A segmented control for modes. A sidebar toggle where macOS puts it. Motion only from the shared primitives, 220–320ms, off under reduced motion.
7. **Themes are a mood, not a layout.** Every new value is derived from the 15 `ThemeConfig` fields. No theme gains or loses a field, so a hand-written `theme.json` keeps working.
8. **Nothing is lost.** Every feature in `docs/FEATURES.md` keeps an entry point. Where one moves, section 4 says where.

---

## 2. Tokens

### 2.1 What does not change

All 15 `ThemeConfig` fields and their values in all eight themes (since 2026-12-01, §2.4 and §7: Vellum's `bg`, `panel`, `panel_2`, `border` and `terminal_bg`, and every theme's `terminal_bg` but Solarized Dark's); atelier as first paint and default; the three font stacks; `--ease-octo`, `--dur-*`; the motion primitives; the solved alphas (`--brass-*`, diff tints, match wash); `--lift-soft`; `border` vs `border_strong`; the shell spacing tokens.

### 2.2 New tokens (all derived in `themeStore.applyThemeToDom`, first-paint values in `styles.css`)

| Token | Rule | Use |
|---|---|---|
| `--color-octo-hairline-soft` | `border` when `contrast(border, panel) ≤ 1.4`, else `mix(border, panel, 50%)` | A card's own edge, dividers inside a card, the lines between chrome regions. `border` stays for popovers, sheets and the terminal card. |
| `--lift-float` | dark: `0 18px 48px -18px rgba(0,0,0,.6)`; light: same geometry in the theme's `text` at 35% | Popovers, menus, sheets. Replaces `shadow-2xl` in `LIFTED_GROUND`. |
| `--scrim` | dark: `bg` at 55%; light: `text` at 28% | Sheet backdrop, with a 6px backdrop blur. Replaces `--onyx-40` on `ModalShell`. |
| `--color-octo-ink-fill` / `--color-octo-ink-on` | `text` / `bg` | The everyday primary button (ink button). |
| `--color-octo-terminal-alt-bg` / `-alt-fg` | `text` / `bg` | The terminal's other ground (3.11). |
| `--radius-control` `6px` · `--radius-tray` `8px` · `--radius-card` `12px` · `--radius-sheet` `14px` | static | Replace `rounded-md/lg/[10px]` literals. Popovers and small cards keep 10px (`--radius-pop`). |
| `--bar-h` `44px` · `--status-h` `24px` | static | The window bar and the status bar. |

Per theme (computed from `theme.rs`; the prototype computes the same way):

| Theme | `hairline-soft` | ink fill / label (contrast) | terminal other ground bg / fg | `lift-soft` | `scrim` |
|---|---|---|---|---|---|
| atelier | `#2a2419` (= border) | `#f4ecdb` / `#0c0a08` (16.8) | `#f4ecdb` / `#0c0a08` | none | `rgba(12,10,8,.55)` |
| vellum | `#e4e1db` (= border, since 2026-12-01; `#e2d8c1` before) | `#2a201a` / `#f2efe9` (13.9) | `#2a201a` / `#f2efe9` | `0 6px 22px -12px rgba(42,32,26,.28)` | `rgba(42,32,26,.28)` |
| mossbank | `#233028` (= border) | `#e8e5da` / `#0a120c` (15.1) | `#e8e5da` / `#0a120c` | none | `rgba(10,18,12,.55)` |
| porcelain-indigo | `#2a3252` (= border) | `#e8e8ee` / `#0a0e1c` (15.8) | `#e8e8ee` / `#0a0e1c` | none | `rgba(10,14,28,.55)` |
| ember | `#2d1d15` (= border) | `#f0e0d0` / `#100806` (15.4) | `#f0e0d0` / `#100806` | none | `rgba(16,8,6,.55)` |
| dark | `#1f1f25` (= border) | `#e4e4e7` / `#0a0a0b` (15.6) | `#e4e4e7` / `#0a0a0b` | none | `rgba(10,10,11,.55)` |
| midnight | `#21262d` (= border) | `#c9d1d9` / `#0d1117` (12.3) | `#c9d1d9` / `#0d1117` | none | `rgba(13,17,23,.55)` |
| solarized-dark | `#30525c` | `#839496` / `#002b36` (4.7) | `#839496` / `#002b36` | none | `rgba(0,43,54,.55)` |

`--lift-float` is `0 18px 48px -18px rgba(0,0,0,.6)` in the seven dark themes and `0 18px 48px -18px rgba(42,32,26,.35)` in vellum.

Notes:
- **No pure white,** with one exception the owner made on 2026-12-01: Vellum's card (`panel`, and so its terminal) is `#ffffff`. The ink stays off-black, 15.9:1 on it. The references' white cards map to `panel`.
- **The terminal's other ground needs its own inks.** A theme's accent and muted inks fail on its inverted ground (atelier mute on ivory is 3.3:1). On the other ground xterm takes the opposite ground's solved set: `vellumInks` on a light ground, the Onyx set on a dark one. `contrast.test.ts` holds both to 4.5:1 (solarized-dark keeps its `NOT_AA_CAPABLE` exemption).
- **Tests to extend:** `styles_css_first_paint_matches_atelier` (new first-paint lines), `themePalette.drift.test.ts` (ink button, hairline-soft never on a control), `contrast.test.ts` (ink fill ≥ 4.5 in every AA-capable theme; other-ground inks).

### 2.3 Changed rules (updates to `docs/design-system.md` and `CLAUDE.md`)

| Today | Becomes |
|---|---|
| Eyebrow: mono 10px, tracking 0.25em | **Label:** sans 10.5px, weight 600, uppercase, tracking 0.07em, mute (`.octo-label`). Used far less: rail groups, Companion header, popover headings, fact keys. Mono no longer carries labels. The Welcome desk's eyebrows and fact keys take it through the shared class. |
| Serif for display, key phrases, CTAs, placeholders, rail project lines, the header name, menu option labels | Serif for **headlines** (one per surface) and **ceremonial CTAs** only. The brief's text (Welcome, Direct, New project from a prompt) stays serif 17px: a brief is the headline of a run. Everything else is sans. The "key phrase" lead sentence is retired. |
| Every CTA is a serif phrase | **Ceremonial** (serif, brass-ghost): Begin the run, Begin this run, Begin the mission, Set a crew on it, Begin it step by step, Think it through first, Begin a new study. **Everyday** (sans): everything else. |
| Brass on the primary action of a surface (Send, Accept all) | Everyday primaries are **ink buttons**. Brass is left for the ceremonial CTA. |
| `AppTopBar` (28px) + floating `ContextHeader` card + `ModeBand` | One **window bar** (44px) holding all three (4.1). The Atelier surfaces all remain; three of them share a line. |
| ModeSwitcher: mono caps labels, brass-ghost active fill, gliding brass indicator | Segmented control: sans title-case labels, the active segment takes `panel` + `--lift-soft`, its icon turns brass. Same grammar as the desk's mode choice. |
| Companion: sections split by hairlines; folds to a 56px strip | Sections split by 22px of space; folds to nothing, because its toggle is in the bar. |
| `Sparkles` icon on "From a prompt" and AI review | Retired with `✦`: `PenLine` for From a prompt, `ScanSearch` for the review pass, `CircleHelp` for Why?. |
| `TogglePill` (Link / Copy in the mission wizard) | `Switch`. |

Unchanged and restated: tokens only; three families plus Fraunces for the wordmark; no italics; `⟜`, `⟲` and the three sanctioned `⟶` sites; StageDots and the single beacon; English copy; `ModalShell` and `OverlayRoom`.

### 2.4 The surface ladder (owner, 2026-12-01)

Every theme paints five grounds, derived in `themeStore.deriveSurfaceLadder` from the 15 fields (no field is added), first-paint values in `styles.css` and `tokens.ts`, restored before first paint by `index.html`:

| Token | Rule | Use |
|---|---|---|
| `--color-octo-chrome` | `bg` | The window bar, the rail, the status bar. |
| `--color-octo-companion` | halfway from the chrome to the well | The Companion. |
| `--color-octo-well` | chrome + w · (card − chrome); w = 0.6 light, −1 dark | Every mode's canvas, behind the cards. |
| `--color-octo-card-head` | 40% of the way from the well to the card | The strip at the top of a card: Run's session line, Review's file and hunk headers, Direct's stage header. |
| `--color-octo-card` | `panel` | A card's body: the terminal, Talk's composer and asks, Review's diff, Direct's and Settings' cards. |
| `--color-octo-card-edge` | `text` at the alpha that makes a 1.14 step on the card | A card's own edge. Decorative only. |
| `--lift-card` | light: `0 4px 20px` text 4%, `0 1px 3px` text 3%; dark: the same in black at 24% / 18% | A card's lift on the well. |

On paper the card is the lightest surface (white in Vellum); in the dark it is raised, and the well is a step deeper than the chrome (a whole one: at −0.5 the dark steps were too small to read). Every built-in theme sets `terminal_bg` to `panel` so the terminal is the card, except Solarized Dark (its body text clears AA only on its base03). The per-theme values and the ΔL* between neighbours are in `docs/design-system.md` §1.3; `surfaceLadder.test.ts` pins them, the ordering and AA on every step.

Vellum, retuned toward the owner's reference: chrome `#f2efe9` (was `#f2ece0`, less yellow), card and terminal `#ffffff` (was `#faf6ec` / `#f2ece0`), `panel_2` `#eae7e1` (the ink at about 4% over the chrome), `border` `#e4e1db` (the ink at about 7%; was the strong `#c9ba95`). Its inks, accent included, are unchanged and clear AA on every surface (accent 4.94:1 on `panel_2`, its worst).

---

## 3. Component patterns

**3.1 Composer card.** One card where the user says what they want. Shared by Welcome (shipped), Talk, Direct and New project › From a prompt; Run's session card uses the same frame and bar anatomy.
- Frame: `panel`, `hairline-soft`, 12px, `--lift-soft`; `border-strong` while focus is inside. (Since 2026-12-01: `card`, `card-edge`, `--lift-card`, §2.4.) Max width 720px, centred (Direct: the launcher column, 760px).
- Text: sans 14/1.5 (Talk); serif 17/1.5 for a brief. Placeholder in mute. Grows to 8 lines.
- **Action bar:** a `hairline-soft` top line, 8px 10px padding. Left to right: facts and selectors, icon actions, a spacer, the estimate (mono, mute, fixed slot), then exactly one primary. It wraps as a whole group; the primary keeps the right edge.
- One primary per card: ceremonial where the card starts a run, ink where it sends.

**3.2 Fact and selector (one component, `Fact`).** A 28px button, 6px corner, transparent at rest, `panel-2` + `hairline-soft` on hover and while open. Icon 14px mute; optional key in the label voice; the value in sans 12.5 ivory (mono for an amount or a path); a small chevron when the value is one of a list. A key is shown only when the value does not name itself (`At most $1.50` yes; `Claude Sonnet 5.5` no). Open: the icon turns brass and a popover (292px, `panel`, `border`, 10px, `--lift-float`, `.octo-menu-enter`) rises above it, headed by the label. Options are a radiogroup with a check on the current one and one line of help each. One popover at a time; Escape or an outside click closes and returns focus. As shipped in `genesis/Fact.tsx`; this adds the chevron and the keyless form.

**3.3 Segmented control.** Tray: `panel-2`, 1px `border-strong`, 8px corner, 2px padding. Segment: 26px, 6px corner, sans 12.5/500, mute, ivory on hover. Chosen: `panel`, `hairline-soft`, `--lift-soft`, ivory; in the mode switcher its icon is brass. Small size (22px) for Diff/Editor, Working tree/Since base, Changes/Files, tab width. It is a radiogroup, except the mode switcher, which is a tablist. Never used for app navigation beyond the four modes.

**3.4 Rail.** On `bg`, a `hairline-soft` right edge, 280px or 44px. Head: the find field (`panel-2`, 6px, sans placeholder), the state filter, Add a project. Group labels in the label voice. Project line: 32px, the `ProjectMark` in mute, name in sans 13/500 (ivory for the open project), count or hover actions at the right. Mission row: 32px, the 2px state edge, monogram in mono, name in sans 13, unboxed mono meta. The active row takes `panel`, 6px and `--lift-soft`; no border. Foot: Recently closed and Settings.

**3.5 Companion.** On `bg`, a `hairline-soft` left edge. Header: the label "Companion". Sections: a sans 12.5/600 title with mono meta at its right, 22px between sections, no rules, no framed cards. Rows are 26px label/value pairs (sans label in sage, mono value in ivory). A row that is a link is a quiet full-width button; the current one takes `panel` + `--lift-soft`. A text link is sans 12.5/500 ivory with a trailing arrow icon that turns brass on hover. **Foot:** the mission line (`Worked 2h 10m · saved $1.10 · $3.93`), pinned in every mode, opening the Logbook.

**3.6 Wizard sheet.** `ModalShell`, 620px, `panel`, `border`, 14px, `--lift-float`, over `--scrim` with blur. Header (52px): the project chip, the step index (`1 Intent  2 Task & branch  3 Setup`; the current step ivory, done steps sage), Close. Body: one serif headline (24px), one sans line, then the step. Footer on `bg`: key hints in mono at the left, Back as a quiet button, the primary at the right. Intermediate steps use an ink **Continue**; the last step uses the ceremonial CTA.

**3.7 Choice card.** A radio. `bg` ground inside a sheet (so it recedes on `panel`), `panel` + `--lift-soft` on a room. 10px corner, `hairline-soft`; `border-strong` on hover; chosen: `brass-dim` edge, `brass-ghost` ground, brass icon. Title sans 13.5/600 with a 15px icon, one line of sage help, a mono key hint in the corner where keys choose. The large form (New project) puts the icon in a 30px `panel-2` square above the title.

**3.8 Buttons.** Height 28px, 6px corner, sans 12.5/500.
- **Ink** (`ink-fill` ground, `ink-on` label): the one everyday primary of a surface. Send, Continue, Commit, Open terminal, Resume, Clone it, Open the folder.
- **Ghost** (`border-strong` edge): the secondary beside a primary, or a lone action in a card. Accept, Stop, Push, Re-run, Check again.
- **Quiet** (no edge, sage, `panel-2` on hover): everything else. Reject, Back, Why?, Discard, Edit.
- **Raised** (`panel`, `hairline-soft`, `--lift-soft`): an action that floats on chrome. The bar's mode action, Talk's suggestions.
- **Ceremonial** (serif 15.5, 32px, `brass-dim` edge, `brass-ghost` ground, ivory): starts a run, a mission or a project. One per surface. Disabled: mute ink, hairline, no fill, with the reason in its `title` and in a line beside it.
- **Icon button:** 28px, mute, `panel-2` on hover or when pressed. Always a `title` and an `aria-label`.

**3.9 Chip.** Mono 11px on `panel-2`, 6px corner, no border, 2px 7px. For data only: a branch, a ticket key, a count, a file, a key binding. Not clickable unless it is a `<button>` with a title. Never a rounded pill.

**3.10 Diff hunk header.** A 34px bar on `panel-2` between `hairline-soft` lines, sticky. Left: the range in mono (`Lines 11–17`), `+1` verdigris, `−1` rouge. Right, in order: **Why?** (quiet, `CircleHelp`; opens the origin drawer under the header), **Ask for a change** (icon, `MessageSquarePlus`), **Reject** (quiet), **Accept** (ghost). Sans, sentence case; the mono caps are retired. The range is the elastic atom. Since base shows Why? only; This turn shows Why? and Revert.

**3.11 Terminal surface.** A card: 12px, `border`, `--lift-soft`. Head (38px, `panel`): the session line, then the terminal ground toggle and the layout button. (Since 2026-12-01: the card's quiet `card-edge` and `--lift-card`, the head on `card-head`, the body on the card, §2.4.) Under it each pane keeps its 32px caption. Body: xterm on `terminal_bg`.
- **Ground toggle:** a `Moon`/`Sun` icon button, "Terminal ground: switch to the other one". Off (default): the theme's `terminal_bg`. On: the other ground (`text` as ground, `bg` as ink, the opposite ink set). Global, persisted in `settings.json` (`terminalGround: "theme" | "other"`), mirrored in Settings › Appearance. It changes only xterm's theme; the card's head and captions stay on the theme.
- **Session cell:** 26px, role icon + name in mono 11.5, mute; ivory on `bg` when shown in a pane. The 2px underline keeps its two channels: colour is focus (brass), motion is work.

---

## 4. Surfaces

Conventions for the inventories: **same** = unchanged entry point, restyled by tokens only; **moved** = new place, named. Anything not listed in a "moved" row keeps its place.

### 4.1 Shell

**Layout.** Rows: window bar 44px · body · status bar 24px. Body columns: rail 280/44 · canvas · Companion 312 (280–600, resizable) or 0.

**Window bar** (`data-tauri-drag-region`; three tracks, `1fr auto 1fr`, so the switcher is centred on the window):
- *Left, the ContextHeader:* traffic lights · rail toggle · intent icon · `project / name` (sans 13; project sage, name ivory 600; the name is the ticket summary when a ticket resolves, with its key as a chip before it) · sandbox toggle (`Shield`) · branch (a fact: icon + mono branch, middle-truncated) · working tree chip (`● 1 unstaged`) · PR chip (`#128` + the CI glyph).
- *Centre:* the mode switcher (Run · Talk · Review · Direct), attention dot on a segment that needs you.
- *Right:* the mode's status tail (mono, mute) · fleet chip · the mode's one action (raised) · Scratchpad · History · Companion toggle.
- The branch fact's popover is the mission card: intent, full branch with Copy, base, ports, worktree, ticket chain and status. It replaces the provenance popover and holds what the eyebrow held.
- **Ladder** (the bar is its own container): ≤ 1439px the tail, the word "unstaged" and the PR number shed; ≤ 1340px the branch value sheds to its icon; ≤ 1180px inactive modes shed their labels. Floor: project / name, sandbox, branch icon, tree count, PR and CI glyphs, the four mode icons, the fleet chip, the mode action.

**Mode actions:** Run `New session` · Talk `New chat` · Review none (Accept all stays in Review's toolbar) · Direct `Import crew`.

**Status bar:** left, the live Octo (14px, `useMascot` states) and `Octopush · project`; an `offline` mark when the network is down; right, the performance monitor.

**Copy.** `Fold the rail` / `Unfold the rail` · `Hide the Companion ⌘\` · `1 needs you` / `2 in flight` / `3 done` / `1 ended` · `Find a project or mission` · `Add a project` · `Show missions by state` · `Recently closed` · `Settings ⌘,`.

**States.** *No project:* Welcome (unchanged). *Project, no mission:* the Octo, "No missions here yet.", ink button **New mission**. *Loading:* the rail shows its rows at once from the store; a canvas that is reading shows a label and three skeleton lines, never a spinner. *Error:* the existing error boundaries, restyled as a centred label, one sentence and a ghost **Reload this view**. *Offline:* the status-bar mark plus one line at the top of the canvas saying what still works in this mode.

**Inventory**

| Feature (FEATURES §1, §2 rail) | Where it lives |
|---|---|
| Vertical frame, three columns, always-mounted canvas, error boundaries, drag region, traffic-light reservation | same |
| Shell spacing tokens | same; `--shell-stack` now applies once (bar to canvas) |
| Four modes, per-workspace mode memory, mode overlay crossfade, `⌘⇧1/2/3/D` | same |
| Mode band, ModeSwitcher | moved into the window bar's centre |
| Mode status tail | moved to the bar's right; full reading in its `title` |
| Mode-tab attention pulse | same, as the segment's brass dot (static under reduced motion) |
| Cross-mode "Run in terminal" hand-off; `@file` / `/skill` in briefs | same |
| ContextHeader eyebrow: intent, sandbox toggle (#1230), branch chip, working-tree indicator, PR chip, CI checks | bar left, at rest |
| ContextHeader: ticket chain, ticket status, `from <base>`, workspace ports, full branch + copy | the branch fact's popover (hover, click or Tab, as today) |
| ContextHeader name line | bar left, sans; full text in its `title` |
| Demotion ladder | same doctrine, new rungs above |
| Active project name, live Octo + wordmark | status bar left (the Fraunces wordmark stays on Welcome, Settings, About) |
| Fleet chip → Mission Control (`⌘⇧M`) | bar right |
| Cross-machine History (Pro) | bar right, icon |
| Library sync | same (Settings › Account) |
| Scratchpad toggle; CanvasSplit | bar right, icon; same |
| Settings button | moved to the rail foot; `⌘,` same |
| Companion: resizable, mode crossfade, `⌘\`, folded while Run shows two panes or Talk's seat is open | same |
| Companion: collapse to a 56px strip | folds to 0; the toggle is in the bar |
| Companion: Work context (Jira/Epiku pills, per-project collapse, refresh, workspace-jump chip, Elsewhere footer + modal) | same place (above the mode's sections), section chrome of 3.5; the pills become a small segmented control |
| Command palette `⌘K`, file finder `⌘P`, text search `⌘⇧F` | same; sheet chrome of 3.6, labels in the label voice |
| Toasts, native notifications, webhook, Dock badge, menu bar Octo, chime, UpdateNotifier, What's new, guided tour | same; toast = `panel` card, 12px, `--lift-float` |
| Mission Control, Logbook Room, Settings (rooms) | same; card and label patterns apply |
| Rail: one surface, project header, fold, header aggregates while folded, search line, state filter, Merged · archive?, Add project, scroll into view, selection, row anatomy, state edge, monogram, posture tooltip, beacon, meta + demotion rung, `⌘1–9` hint, per-project New mission, reorder (drag + menu), context menus, mission groups, project groups, slim rail + flyout, empty state, collision radar | same; restyled per 3.4 (project lines sans, active row a `panel` card) |
| Rail collapse toggle (status bar today) | moved to the bar's left |
| Recently-closed drawer | same (rail foot) |
| Performance monitor, disk-cache monitor | same (status bar right) |

### 4.2 RUN

**Layout.** The canvas is one terminal card (3.11). Head: session line · ground toggle · layout button. Each pane: caption, then xterm. Up to four panes inside the one card, split by `hairline-soft`.

**Copy.** `Open a new session` · `Terminal ground: switch to the other one` · `Layout · 1 pane` · caption: name · what it is doing (`claude · waiting on your input`) · `⌘⌥1` · `Session actions`. Empty: headline **Start a new terminal.** / "It opens in this mission's worktree. Keep several sessions, switch between them, or set them side by side." / ink **Open terminal**.

**States.** *Empty:* above. *Loading:* "Starting shell in ‹workspace›…" in the prompt's slot, caption reads `starting`. *Running:* the session's underline marches; the caption shows the live command. *Error:* label **Session didn't start** (rouge), one sentence for the cause, a **Technical detail** disclosure, ghost **Try the shell again**. *Offline:* one line above the card: "You're offline. Sessions on this Mac keep working; agent CLIs can't reach their models."

**Companion.** Context (the focused pane's Claude Code session: meter, used, spent, from cache) · Changes (`1 file · +2 −2`, rows open Review, **Read the diff**, **Open it**) · mission foot.

**Inventory**

| Feature | Where it lives |
|---|---|
| Session line: cells, click / ⌥-click, one tab stop, reorder by drag, ⌥ number peek, instant label, bell marker, `+N` past eight, layout button | moved from the mode band into the card's head; cells gain the session name while four or fewer fit, then shed to icons (same ladder idea) |
| Session switcher `⌘⌥K`, cycle `⌘⌥←/→`, `⌘⌥1–9`, `⌘[` `⌘]`, Open beside `⌘D` | same |
| Pane caption: role icon, rename (double-click, `F2`, menu), doing line, waiting marks, Restored badge, shortcut, `⋯` menu, minus in a split | same |
| Session roles, starting shell line, spawn failure state | same |
| Sessions side by side (up to four), Talk's terminal seat | same |
| xterm: links, file-path links into Review, clipboard, OSC 52, word jumps, option-drag select, attention surfacing, Claude Code hook signals, scrollback replay | same |
| Setup terminal session, session restore toast, recap / export | same |
| Companion · Run: Context, session usage, Changes, Open it, Mission | same; Mission becomes the shared foot |
| Run recipes: inference, saved recipe, Open it dialog, result card, preview server | same; dialog takes the sheet chrome |
| Run empty state | same; "Open terminal" becomes an ink button |
| **New:** terminal ground toggle | card head; Settings › Appearance |

### 4.3 TALK

**Layout.** A 720px column: the conversation, then the composer card pinned at the bottom. Turns read apart as today: the ask (a `panel-2` block, 12px corner, right-aligned), the work (ledger rows: icon, mono caps tool, target, result), the answer (sans 14/1.6). The Player sits bottom-centre above the composer.

**Composer.** Text, then the bar: **Model** (`Cpu`, value, chevron) · **Effort** (`Gauge`: Swift / Standard / Deep) · **Mode** (`Eye` Plan only / `Hand` Ask first / `PencilLine` Edit freely; `Lock` and no popover when a read-only mission forces Plan only) · Attach (icon) · spacer · estimate (`≈ $0.02 · 3k tokens`) · **Send ↵** (ink), crossfading to **Stop** (ghost) while a turn runs.

**Copy.** Placeholder `Ask anything.  @ file · / skill · $ command`. Empty: headline **Begin a conversation.** / "Octopush reads files, runs commands and writes changes inside this worktree." / suggestions `Review what changed` · `Ask about a file` · `Explain this workspace`. Popover help: Swift "Short answers, least reasoning." · Standard "The model's own default." · Deep "Longest answers, most reasoning." · Plan only "Reads and plans. Changes nothing." · Ask first "Asks before each change." · Edit freely "Edits inside this worktree." Budget line (unchanged wording): "Today's global cap of $0.10 is spent." · **Raise the cap** · **Send this turn anyway** (both quiet buttons now).

**States.** *Empty:* the Watcher Octo, headline, suggestions. *Loading:* label "Opening the conversation…" and skeleton lines; the composer is usable. *Running:* ledger rows tick, the Player names the role, Send is Stop, `Esc` stops. *Error:* a `panel` card with a 2px rouge left edge: what happened ("The model is overloaded."), what is kept ("Work up to round 3 is kept. Your message is kept."), the provider's text in mono, one ghost action for its kind (**Try again**). *Offline:* a line above the composer: "You're offline. Cloud models can't answer; a local model still can." The model fact offers the local models first.

**Companion.** Chats · Conversation (meter, context, spent, saved, tool calls, unstaged) · Follows (instruction files, MCP servers, `skills · N`, `agents · N` as chips) · Allowed (grants) · Budget · mission foot.

**Inventory**

| Feature (FEATURES §3) | Where it lives |
|---|---|
| Multi-conversation, new / select / delete, titles, regenerate title, copy as Markdown | same (Companion › Chats; row actions on hover and focus) |
| `⌘⌥K` conversation switcher, `⌘⌥N` | same; **New chat** is also the bar's mode action |
| Streaming, agentic loop, narration, retries and pacing notices | same |
| Turns read apart; editorial rendering; clickable file paths; per-message copy; per-message token and cost meta | same; the serif key phrase becomes plain sans |
| Tool cards (resolved and live ledger rows), card actions, Run in terminal | same |
| Sub-agents: crew card, tier mix, crew journal (Companion), sub-agent thread reply, plan per sub-agent | same |
| The Player | same; its label in sans |
| Approval card, grants, what asks before it runs, `⌘⌥A`, `⌘↵` / `Esc` on the card | same; Approve is the card's ink button, Deny quiet |
| Persisted errors with one action per kind | same; card form above |
| Composer: autosize, Enter to send, prompt history, `@` autocomplete and context chips, `/skill`, images | same |
| `$` direct shell, cwd badge, live process panel, pinned mini-terminal, background processes panel, stop process | same; panels are cards of 3.1 |
| Model picker | composer bar, a selector |
| Effort (segmented today) | composer bar, a selector with a popover (one click more to change, the value readable at rest) |
| Permission mode control, `⌘⌥P`, forced Plan only | composer bar, a selector; same menu content |
| Inline cost preview and its ladder; unpriced reading | composer bar, the estimate slot |
| Send / Stop crossfade, `Esc` stops, budget hard-stop line and override | same |
| Checkpoints: rewind, undo, what a turn changed, fork from here, Review these changes | same (on the turn) |
| Terminal seat icon | same (top right of the canvas) |
| First-run crew invite | same; a card of 3.1 with a ceremonial CTA |
| Talk empty state (the Watcher) | same |
| Companion · Chats, Conversation, instructions, capabilities, allowed, budget rows, mission line | same; mission line becomes the foot |

### 4.4 DIRECT

**Layout, launcher.** A 760px column: serif headline, one line, the brief's composer card, then **Crew**: the ticket rail, the chosen crew's stage line, the runs-left line.
- Bar of the brief card: **Ship an issue** (quiet, `CircleDot`) · **At most** `$1.50` (budget; the estimate inside) · **Runs in** `a sandbox` / `this Mac` · unattended (`Moon`: "Runs unattended" for Pro, `Pro` with the upsell popover for Free) · spacer · **Begin the run ⌘↵** (ceremonial; carries the single beacon when ready).
- Ticket: 150px card, `hairline-soft`; chosen: `brass-dim` edge + `--lift-soft`. Name, StageDots, "N stages"; the pencil to the builder on hover and focus. The depth-of-field dimming is dropped in the launcher (every crew reads at full ink; the chosen one is marked by its edge). Last card: **Compose a new one** (dashed).
- Stage line: a card with role icon + name per stage, solid hairline connectors, `⟲ ×2` and `⟜` in brass, and the pencil that unfolds the crew editor.

**Layout, run.** Run header (label `Stage 2 of 3`, the brief, Pause / Stop stage / Abort as icon buttons) · the stage track (subject card 220px at full ink; others 150px at 55%) · the focus pane (a card: stage header, then the journal as ledger rows, the inline Player at its tail) · the ledger strip (mono) · the decision bar (a card) when the run waits on you.

**Copy.** Headline **Direct the work** / "A crew of agents, your brief, one run." · placeholder `What should the crew take on?  @ file · / skill` · `Crew` · `est. $0.15–$0.46 · saves ~62% vs all-premium` · `3 runs left this month · Free` · "The crew stops and asks when it reaches this." · decision bar: "Fix ran out of turns. Its work so far is kept." · **Resume · 40 turns** (ink) · **Re-run** (ghost) · **Accept partial** · **Discard** (quiet). Gate: "Verify holds the gate." · **Approve** (ink) · **Send back** (ghost) · **Reject** (quiet). Draft: **Begin this run** (ceremonial).

**States.** *Empty:* the launcher. *Loading:* tickets as skeleton cards; the estimate reads `estimating…`; Begin stays disabled with the reason. *Running:* the run view; nothing in the decision bar; the beacon on the running stage. *Error:* the halted stage carries a rouge word and an alert icon; the decision bar states the cause and the remedies. *Offline:* a line under the headline: "You're offline. A crew on cloud models can't start; one on Claude Code or a local model can." Begin is disabled only when the chosen crew needs the network.

**Companion.** Runs (list, `+`, "Saved $0.92 across 2 runs.") · Current run (StageDots, stage, cost, Claude plan line) · Logbook · Tickets · mission foot.

**Inventory**

| Feature (FEATURES §4) | Where it lives |
|---|---|
| Launcher: title, brief with `@file` / `/skill`, linked-issue chip, `⌘⏎` | same |
| Ship a GitHub issue (picker, preflight) | brief bar, first action |
| Budget input; pre-run estimate with the per-stage hover; "rough" | the **At most** fact (value at rest, input and estimate in its popover); the estimate also stays on the Crew line |
| Sandbox toggle (`SandboxOffDialog`) | the **Runs in** fact |
| Unattended readiness (Free lock / Pro confirmation), upgrade sheet | the unattended fact |
| Pipeline ticket rail, Compose a new one, pencil → builder, crews from this repo, Perf probe / Greenfield defaults | same |
| Launcher crew editor (per-stage model, effort, escalation, gate and loop badges) | same (pencil on the stage line) |
| Runs-left ledger, quota and concurrency gates, savings line | same (under the stage line) |
| Preflight notices (Claude Code version, model needs, Codex notes, repo hooks; never block), superseded / retiring model offers | same: note lines between the brief card and Crew |
| "Run it again" prefill; First build promise strip and its end | same |
| Import crew (review sheet) | the bar's mode action; export stays in the builder and on the ticket's menu |
| Builder: node graph, palette, inspector, stage MCP servers, validation, undo / redo, tidy, minimap, save / fork / delete, role editor | same layout; nodes and inspector take the card, fact and button patterns |
| Run header, director pause / stop stage / abort | same |
| Living pipeline rail: depth of field, single beacon, context meter, loop badge, essence line and its ladder | same |
| Focus pane: journal, iteration navigator, archived attempts, diff snapshots, hot-edit, field edits, re-run from here / after changes, gate toggle, result card, focus-follows-action | same |
| Cost ledger strip, live cost and baseline, crew report card and right-sizing | same |
| Decision bar: draft, checkpoint, halt (turn stepper, why this halted), blocked ask, terminal | same; actions cast as ink / ghost / quiet |
| Inline comments at a gate; escape valve answers | same |
| Halt recovery: resume, re-run with feedback, accept partial, discard; Claude plan limit park; budget enforcement stops | same |
| Detached runs, Routines, interrupted-run recovery, notifications | same |
| Companion · Runs, current run, Claude plan line, savings, Logbook card | same |

### 4.5 REVIEW

**Layout.** Navigator (232px, resizable, folds to a 44px strip; folded by default on a narrow canvas) · canvas.
- Navigator: Changes · N / Files (small segmented control) and the fold button · the list (Conflicts, Staged, Unstaged under labels; or the file tree) · the commit card (message, then a bar: Draft the message, Amend, the git menu) · **Commit** as a split ink button (Commit · the chevron for Commit and push).
- Canvas toolbar: Diff / Editor · Working tree / Since base · spacer · icons: Side by side, Ignore whitespace, Run tests, Review this change with a model, Commit history. ≤ 600px the icons fold into More, as today. **Accept all** sits at the toolbar's end, next to the diff (owner, 2026-11-30).
- Diff: one card per file. File header (status letter, mono path, `2 hunks`, Mark as viewed). Hunks under the header of 3.10. Code rows 24px, solved diff tints, syntax inks from `syntaxPalette.ts`.

**Copy.** `Describe the change` · **Commit** · `Draft the message from the staged diff` · `Accept all` · hunk: **Why?** · `Ask for a change` · **Reject** · **Accept**. Empty: headline **Nothing to review.** / "The working tree is clean, and there are no commits since main." (the other empty cases keep their wording; **Read what was committed** becomes a link with an arrow icon).

**States.** *Empty:* above. *Loading:* a card with the label "Reading the diff…" and skeleton rows. *Running:* while a crew or a turn still writes here, the file header shows a marching 2px edge and the tail reads "still changing". *Error:* label **Couldn't read the diff** (rouge), "Git didn't answer for this worktree.", ghost **Read it again**. *Offline:* "You're offline. Reviewing and committing work as usual; push and pull requests wait." Push and Open a pull request are disabled with that reason in their titles.

**Companion.** Ready to commit? (verdict, secret guard line, collision line) · How this change was built · Branch (sync line, **Push** ghost, **Open a pull request** quiet, Scan this branch's commits) · mission foot.

**Inventory**

| Feature (FEATURES §5, §6) | Where it lives |
|---|---|
| 3-column canvas, Diff ⇄ Editor, toolbar ladder + More, deep links | same |
| Continuous hybrid diff, word diff, gutters, syntax, file header, collapse / viewed, jump and flash | same |
| Per-hunk rail: Accept, Reject + undo, Why?, Revert, Ask for a change | hunk header of 3.10 |
| Accept all | Review's toolbar, next to the diff (hidden in the Editor view) |
| Inline / Side by side, ±WS, Tests, AI review | toolbar icons with titles |
| Since base, This turn | same (toolbar control; This turn from Talk) |
| Keyboard triage (`j k ] [ space a x A v o w m`) | same |
| Why? drawer; review comments and their keys | same |
| Changes ⇄ Files navigator, fold to strip, resize, narrow default | same |
| File tree: lazy, icons, show ignored, filter, keyboard, reveal, context menu and file ops | same |
| Editor: tabs, breadcrumb, save, find / replace, go to definition, back / forward, multi-cursor, diff gutter, folding, blame, status bar, Ask Talk about this, binary pane, Markdown view modes, split ratio | same |
| File I/O: guarded read, large-file confirm, external change, save conflict | same; dialogs take the sheet chrome |
| AI review: request, drawer, model picker, findings, severities, stale | same; the model picker is a selector |
| Conflicts: section, ours / theirs, mark resolved, Resolve with AI, continue / abort | same |
| Test runner: command popover, result drawer | same |
| Stage / unstage (file, all, hunk), discard, commit, amend, provenance trailers, drafted message | same (navigator and commit card) |
| Push / publish, pull, fetch, reconcile; secret guard refusal and confirm | same |
| GitOpsMenu: branches, stashes, clean, history (reset, cherry-pick, tags) | the commit card's `⋯` and the toolbar's history icon |
| Open a pull request (`⌘⇧P`), PR composer | same; also in the Companion |
| Companion · Review: readiness, secret guard line, scan commits, collision line, provenance, Branch & publish | same |

### 4.6 New mission

**Layout.** The wizard sheet (3.6), three steps.
1. **Intent.** Six choice cards, two columns, keys `1`–`6`.
2. **Task & branch.** Task (input; under it `Link a ticket` and `Start from a pull request`) · Branch (mono input; under it the preview `from origin/main · ‹worktree path›`) · a row of facts: **From** (base branch picker) · **Git** (Own worktree / Ephemeral) · **Runs in** (a sandbox / this Mac). The Isolation disclosure is gone: its two values are facts, readable at rest. A read-only intent shows one chip, `Read-only`, in their place; Test a ticket shows `Ships nothing`.
3. **Setup.** The setup script (mono textarea) · the share list as switch rows (Link a dependency folder, Copy an env file), shown only when there is something to list.

**Copy.** 1: **What is this mission about?** / "The intent decides how its worktree is isolated." Cards: Build something new "A feature, a surface, a capability." · Fix something broken "A bug, a regression, a rough edge." · Review the work "Read the code and judge it. Read-only." · Probe a question "Investigate. Changes nothing. Read-only." · Chase a regression "Profile it and find what got slow. Read-only." · Test a ticket "Build it, run it, ship nothing." Footer `1–6 to choose · Esc to cancel` · **Continue ↵**. 2: **Name the task and its branch** / "Octopush gives this mission its own Git worktree." 3: **Set it up** / "Runs once in the new worktree. Remembered for this project." · **Begin the mission ⌘↵**.

**States.** *Empty:* step 1 with Build chosen; Continue on step 2 is disabled until there is a task or a branch. *Loading:* branches and PRs load inside their popovers ("Reading branches…"). *Running:* after Begin, the sheet closes and the setup terminal opens in Run. *Error:* a rouge line under the field at fault ("A branch with this name exists. Try ‹name›-2."); a failed create keeps the sheet and says why above the footer. *Offline:* `Start from a pull request` and `Link a ticket` are disabled with the reason; everything local works.

**Inventory**

| Feature (FEATURES §2) | Where it lives |
|---|---|
| Three steps, intent first; six intents; keys, arrows, Enter; `initialIntent` | same |
| Read-only intents force `readonly`; Test a ticket is `ephemeral` | same; shown as a chip instead of a note |
| Task → short branch, override, uniqueness, 60-character cap | same |
| Branch preview with the capped worktree path | same (under the Branch field) |
| Base branch picker | the **From** fact |
| Start from a PR (`PrPicker`) | link under Task |
| Link a ticket on create; existing-workspace guard; test brief seeding | same |
| Isolation: Git state and Execution listboxes | two facts |
| Setup script, per-project memory, Conductor prefill and variables | same |
| Share with new missions (link / copy) | same; switches replace the toggle pills |
| Setup terminal; ensure-or-adopt creation | same |
| Entry: per-project `+`, `⌘N`, backlog "Test this ticket" | same |

### 4.7 New project

**Layout.** A room (`OverlayRoom`) or full screen when no project is open. Header: Back · the step index (`1 Type  2 Details`) · Close. A 680px column, 9vh from the top.
1. **Type.** Four large choice cards: Empty (`FolderPlus`) · Clone (`Download`) · Open (`Folder`) · From a prompt (`PenLine`).
2. **Details,** by type: Empty: Name, Location, **Begin a new study** (ceremonial). Clone: Git URL with the host under it, Name, Location, the progress meter and its mono line, **Clone it** (ink). Open: the chosen folder as a row with **Choose another**, **Open the folder** (ink). From a prompt: the Welcome desk's composer card (Runs on · At most · In) with **Set a crew on it** (ceremonial).

**Copy.** **Where does it begin?** / "Start empty, clone a repository, open a folder, or let a crew scaffold it." Cards: "A fresh git repository on this Mac." · "From a remote Git URL." · "A folder already on this Mac." · "Describe it. A crew builds the first slice." Under the cards: "You can also drop a folder anywhere on this window." Details: **Name your new study** / "A folder, a git repository and a first commit." · **Clone a repository** / "Uses your own git sign-in." · **Open a folder** / "If it isn't a git repository yet, Octopush makes it one." · **What do you want to build?** / "A project is born from your prompt, and a crew builds its first slice."

**States.** *Empty:* step 1, nothing chosen. *Loading / running:* the clone meter (`Receiving objects · 420 / 1000 · 42%`); the button reads "Cloning…" and is disabled. *Error:* the private-repo panel (username, token, Remember for ‹host›) or the SSH-key panel, as cards under the URL; other failures as a rouge line with the git message in mono. *Offline:* Clone is disabled with the reason; From a prompt follows the desk's own rule (a local model or Claude Code can still start).

**Inventory**

| Feature (FEATURES §2) | Where it lives |
|---|---|
| Two steps, four types; reachable from the rail and with no project | same |
| Create empty project | same |
| Clone: URL parsing and host badge, name, location, live progress | same |
| Clone auth fallback (PAT), SSH-key-missing fallback, save credentials | same |
| Open existing folder with the preview row | same |
| From a prompt: the shared genesis block, Location, templates, connections | same (the desk, unchanged) |
| Folder drag and drop | same; now said in words |

### 4.8 Settings

**Layout.** A room. Header: the Octo (18px), the label "Settings", **Esc Close**. Left nav (220px): the five groups in the label voice (Setup · Intelligence · Automation · Connections · App), rows 32px in sans 13; the current row takes `panel` + `--lift-soft` and ivory ink (no brass fill, no brass border). Content: the 720px column; each pane is one serif headline (24px), one line, then sans section titles over cards of rows. A row: title, one line of help, its control at the right (switch, input, small segmented control, quiet or ghost button).

**Copy.** Headlines are the pane names. Leads: General "How Octopush behaves on this Mac." · Editor "The editor in Review." · Models "Providers, their models and prices." · Usage "What was spent, what was saved, and the caps." · Routines "Crews that run on a schedule." · Integrations "Issue tracking, MCP servers and Claude Code." · Account "Sign-in, plan and sync." · Appearance "Every theme runs the same design. Pick a mood." · Shortcuts "The keys, for reference." · Privacy keeps its statement word for word (the website quotes it). · About: the version. Pane actions that were serif become sans: **Look for a newer version**, **Sign out**, **Manage your account**, **Check again**.

**States.** *Empty:* Models with no provider shows the connect rows; Routines and Budgets show one line and a ghost **New routine** / **Add a budget**. *Loading:* Readiness rows read "Checking…"; Usage shows skeleton stats. *Running:* a write in flight keeps `aria-busy` on its row. *Error:* a failed check is a row with a rouge icon, the cause and the command to copy. *Offline:* Pricing refresh, sign-in and update checks say "Offline. Try again when the network is back."; everything stored locally is editable.

**Inventory**

| Feature (FEATURES §8–§10) | Where it lives |
|---|---|
| Room, grouped nav, Escape handling, `⌘,`, `⌘⇧T` | same; opened from the rail foot |
| General: Readiness card and every row, attention settings, webhook, sub-agent turn limit | same, as cards of rows |
| Editor pane | same |
| Models: master-detail, provider detail, add provider, add / edit model, remove confirm, pricing refresh, connect rows | same inside the column |
| Usage: report, period and mode controls, stats, charts, by model, reconciliation, Claude plan card, budgets, CSV export | same; stats are cards, period and mode are small segmented controls |
| Routines | same |
| Integrations: issue tracking, MCP servers, Connect to Claude Code | same |
| Account: sign-in, plan badge, upgrade, sync toggles | same |
| Appearance: theme grid with live swatches, Legacy group | same |
| **New:** Appearance › Terminal ground | under the theme grid |
| Shortcuts, Privacy, About (updater, What's in this version) | same |

---

## 5. Accessibility

- **Contrast.** Nothing new paints text with an ink the theme gates don't already hold. The ink button is `text` on `bg` reversed: 12.3–16.8:1, and 4.7:1 on solarized-dark. `hairline-soft` is decorative only; every input, tray and switch keeps `border-strong` (3:1). Brass text sits only on `bg`, `panel` and `panel-2`, where each AA-capable theme already clears 4.5:1.
- **Not colour alone.** Diff rows keep `+` / `−`; a halted stage has an icon and a word; the fleet chip has a count and a word; offline has an icon and a sentence.
- **Names.** Every icon button has a `title` and an `aria-label`; every icon that carries meaning has a `<title>`. The prototype's test finds no unnamed button.
- **Roles.** Modes: `tablist` with one tab stop and arrow keys. Segmented controls, choice cards, tickets, option lists: `radiogroup` with one tab stop; arrows move, and choose only where choosing has no side effect. Facts: a button with `aria-expanded` and a `role="dialog"` popover named by its label. Sheets: `aria-modal`, focus trapped, focus returned to the opener. Session line: unchanged (`toolbar` + `tablist`).
- **Keyboard.** Nothing loses a key. The wizard keeps `1`–`6`, arrows, Enter, Escape. Escape closes the innermost thing first: popover, then sheet, then room.
- **Focus.** One ring everywhere: 1.5px brass, 2px offset. Never removed; a card that contains the focus also takes `border-strong`.
- **Targets.** Controls are 28px high with at least 4px between them; rail rows and settings rows are 32px.
- **Motion.** Only `.octo-fade-in`, `.octo-rise-in`, `.octo-menu-enter`, `.octo-modal-enter` and the grid-rows reveal. Under `prefers-reduced-motion` all are off; the beacon and the attention dot become a static ring; the marching edge becomes a solid bar. The sheet's backdrop blur is dropped under `prefers-reduced-transparency`.
- **Zoom and width.** Works at 1280×800 with the rail and the Companion open (tested). The bar, the composer bar and the Review toolbar each have a ladder; nothing clips.

---

## 6. Rollout

Each PR is reviewable alone, keeps every feature, updates `docs/FEATURES.md` and `docs/design-system.md` for what it touches, adds a changeset, and ships screenshots in Onyx and Vellum plus one legacy theme.

1. **Tokens and primitives.** The new derived tokens in `themeStore` + first-paint lines; radius tokens; `.octo-label`; `Button` variants (ink, ghost, quiet, raised, ceremonial); `Chip`; `SegmentedControl` restyle; `Fact` gains the chevron and keyless form; `--lift-float` in `LIFTED_GROUND`; `ModalShell` scrim. Tests extended. No layout change; the Welcome desk picks up the label voice.
2. **The window bar.** `AppTopBar` + `ContextHeader` + `ModeBand` become one bar: identity cluster and mission popover, segmented mode switcher, tail, fleet chip, mode action slot, Scratchpad, History, Companion toggle; the bar's ladder; the Octo and project name to the status bar; Settings to the rail foot; rail toggle to the bar.
3. **Rail.** 3.4: sans project lines, the `panel` active row, the find field, foot. Geometry and behaviour untouched.
4. **Companion.** 3.5: section chrome, rows, links, the mission foot, fold to zero. All four modes in one PR (it is one component family).
5. **Talk.** The composer card and its bar (model, effort and mode as selectors, estimate, Send / Stop), turn restyle, error card, empty and loading states.
6. **Run.** The terminal card, the session line in its head, captions, empty / loading / error states; then, as its own small PR, the terminal ground toggle (new setting, new xterm ink set, Appearance row).
7. **Direct launcher.** Brief card with its facts, tickets, stage line, notes, offline rule.
8. **Direct run view and builder.** Stage cards, focus pane, ledger strip, decision bar casting; builder nodes and inspector.
9. **Review.** Navigator and commit card, toolbar, file cards, the hunk header, empty / loading / error states, Accept all in Review's toolbar.
10. **New mission.** The sheet, choice cards, the three facts replacing Isolation, switches for sharing.
11. **New project.** The room, large choice cards, details per type.
12. **Settings.** Nav, pane header, cards of rows, across all eleven panes (two PRs if large: shell + General/Editor/Appearance, then the rest).
13. **Sweep.** Palette, switchers, toasts, dialogs, Mission Control, Logbook, History sheet, What's new: label voice, buttons, sheets. Remove dead classes; update `CLAUDE.md` / `AGENTS.md` for the changed rules in 2.3.

PRs 1–2 first and in order. 3–4 next. 5–12 are independent of each other.

---

## 7. Owner decisions (2026-11-30; 2026-12-01)

1. **No prompt line under the terminal.** A PTY has its own input.
2. **The wordmark and the live Octo move to the status bar** at 14px. The mode switcher sits in the window's centre.
3. **Accept all stays in Review's own toolbar, next to the diff.** Review has no window-bar action.
4. **Effort becomes a selector**, the same pattern as model and permission mode.
5. **`Sparkles` retires along with `✦`** (PM decision, consistent with the retired glyph). Use the replacements in 2.3.

On 2026-12-01, after v0.4.169 (follow-up R1, the surface ladder):

6. **Depth in every theme.** In Vellum everything shared one beige tone and the terminal was the darkest surface. Every theme now paints a surface ladder, chrome, Companion, well, card-head and card, each its own tone (§2.4). In light themes the card is the lightest; in dark themes it is raised and the well is a step deeper than the chrome.
7. **Vellum toward the owner's reference.** Less yellow and more white: chrome `#f2efe9`, a white card and terminal, a quiet hairline. This is a palette change made on the owner's word, so "no new colours without a spec update" is met here and in `docs/design-system.md` §1.3. The reference's typefaces, accent and colour names are not imported: Vellum keeps its own inks and our three voices.
8. **Softer containers.** A card's border is a faint hairline (`card-edge`, about the reference's 7% ink) and a card takes a soft shadow (`--lift-card`): the separation comes from tone and shadow. The terminal card gives up the strong `border` it kept.

Also binding:
- every existing theme is kept and adapted, and the default theme is unchanged;
- serif is for headlines and ceremonial CTAs only, and everyday actions are sans.

---

## 8. Where we go further

A cleaner shell is parity; the edge is what the one card carries. Under every way of working, Octopush puts the terms the developer answers for in view before anything starts: which model, the most it may cost with an estimate from this Mac's own history, where it runs and what it may touch, and which crew, stage by stage and vendor by vendor. The same facts follow the work into the run view, the Companion and Mission Control, in any of eight themes, so directing ten crews reads like directing one. That rests on what only Octopush has: crews, worktree missions, the sandbox, the cost ledger and mixed-vendor stages.
