import { create } from "zustand";
import { ipc } from "../lib/ipc";
import {
  contrastRatio,
  DIFF_TINT_TARGET,
  hexToRgb,
  isDarkBackground,
  isHexColor,
  mixHex,
  rgba,
  solveMarkInk,
  solveMatchWashAlpha,
  solveTintAlpha,
  WORD_DIFF_ADD_ALPHA,
  WORD_DIFF_DEL_ALPHA,
} from "../lib/contrast";
import { stateInks } from "../lib/tokens";
import { PALE_TINTS, TINTS } from "../lib/monogram";
import type { ThemeConfig } from "../lib/types";

/** localStorage key holding a mirror of the applied theme.
 *
 *  The real store is `~/.octopush/theme.json`, but reading it costs an async
 *  IPC round trip that resolves long after first paint — so a vellum user used
 *  to watch the window flash onyx on every launch. The pre-paint script in
 *  index.html reads THIS mirror synchronously and paints the correct ground
 *  before React mounts. Keep the key in sync with that script. */
const MIRROR_KEY = "octo:theme";

/** Media query backing "follow the OS" mode. */
const darkQuery =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

/** Guards against stacking a second OS listener if `load()` ever runs twice
 *  (a remount, a retry after a failed IPC call). The listener is cheap but
 *  duplicates would repaint — and dispatch `octo:theme` — once per copy. */
let systemListenerBound = false;

interface ThemeState {
  theme: ThemeConfig | null;
  themes: ThemeConfig[];
  loading: boolean;
  /** True while no explicit choice is stored, so the app is tracking the OS
   *  appearance. Any `apply()` persists a choice and turns this off for good. */
  followingSystem: boolean;

  load: () => Promise<void>;
  apply: (theme: ThemeConfig) => Promise<void>;
  /** Paint a theme chosen in another window (Quick View follows main). Does
   *  not persist or re-broadcast — the window that chose it already did. */
  adopt: (theme: ThemeConfig) => void;
}

/** The theme to paint for a stored choice. `theme.json` holds a whole copy of
 *  the palette the user picked, but a built-in is chosen by its name (the
 *  Appearance grid marks the current one by name), so a stored built-in takes
 *  this release's palette: otherwise a retune such as the surface ladder
 *  (owner, 2026-12-01) would never reach anyone who had already picked the
 *  theme. A theme under a name no built-in uses is the user's own and is
 *  painted exactly as written. */
export function resolveStored(stored: ThemeConfig, themes: ThemeConfig[]): ThemeConfig {
  return themes.find((t) => t.name === stored.name) ?? stored;
}

/** The built-in theme to seed with when the user has no stored preference.
 *  Falls back to the first built-in (atelier) if a name ever goes missing. */
function seedTheme(themes: ThemeConfig[], prefersDark: boolean): ThemeConfig | null {
  if (themes.length === 0) return null;
  const wanted = prefersDark ? "atelier" : "vellum";
  return themes.find((t) => t.name === wanted) ?? themes[0];
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: null,
  themes: [],
  loading: false,
  followingSystem: false,

  load: async () => {
    set({ loading: true });
    try {
      const [stored, themes] = await Promise.all([
        ipc.getTheme(),
        ipc.listThemes(),
      ]);

      // An `apply()` may have landed while the IPC above was in flight — a
      // click during startup, or a second `load()`. Everything below derives
      // from `stored`, a snapshot taken before that choice existed, so acting
      // on it now would repaint over the user's pick (and, on the seed path,
      // switch OS-following back on, leaving the listener free to keep
      // overwriting it until restart). The themes list is still worth
      // keeping — it only populates the picker.
      //
      // Checked BEFORE the `stored` branch, not after: a returning user is
      // precisely the case where `stored` is non-null, so guarding only the
      // seed path would leave the more common half of the race open.
      if (get().theme && !get().followingSystem) {
        set({ themes, loading: false });
        return;
      }

      if (stored) {
        const chosen = resolveStored(stored, themes);
        set({ theme: chosen, themes, loading: false, followingSystem: false });
        applyThemeToDom(chosen);
        return;
      }

      // No explicit choice: honour the OS and keep honouring it. We do NOT
      // persist this — writing theme.json here would freeze the app to
      // whatever the desktop happened to be on first launch, which is the
      // opposite of respecting the preference.
      const seeded = seedTheme(themes, darkQuery?.matches ?? true);
      set({ theme: seeded, themes, loading: false, followingSystem: true });
      if (seeded) applyThemeToDom(seeded, { following: true });

      if (darkQuery && !systemListenerBound) {
        systemListenerBound = true;
        darkQuery.addEventListener("change", (e) => {
          // Re-checked on every fire rather than captured: the user may have
          // picked a theme since, which ends the tracking for good.
          if (!get().followingSystem) return;
          const next = seedTheme(get().themes, e.matches);
          if (!next) return;
          set({ theme: next });
          applyThemeToDom(next, { following: true });
        });
      }
    } catch {
      set({ loading: false });
    }
  },

  apply: async (theme) => {
    set({ theme, followingSystem: false });
    applyThemeToDom(theme);
    await ipc.setTheme(theme);
    // `octo:theme` is a DOM event, local to this window; tell the others.
    ipc.broadcastTheme(theme).catch(() => {});
  },

  adopt: (theme) => {
    set({ theme, followingSystem: false });
    applyThemeToDom(theme);
  },
}));

/** The soft hairline is the theme's hairline wherever that hairline is already
 *  quiet against `panel`. Above this step it would frame every surface loudly
 *  (solarized-dark's is a published base tone), so the soft edge takes the
 *  half-way mix toward `panel`. Vellum's own hairline has been quiet since the
 *  surface ladder (owner, 2026-12-01). */
export const HAIRLINE_SOFT_MAX_STEP = 1.4;

/** The tokens "Atelier, refined" derives from a theme (epic #1352, spec §2.2).
 *  Every value comes from the 15 `ThemeConfig` fields, so no theme gains or
 *  loses a field and a hand-written `~/.octopush/theme.json` keeps working
 *  (spec §1, principle 7). Pure, so it is tested against all eight built-in
 *  themes without painting them; `styles.css` holds atelier's answer for first
 *  paint, which `styles_css_first_paint_matches_atelier` (theme.rs) and
 *  `themeStore.test.ts` hold to this function. */
export interface RefinedTokens {
  /** A card's own edge, the dividers inside a card, the lines between chrome
   *  regions. Decorative only: never the resting edge of a control, which
   *  keeps `border-strong` (3:1, WCAG 1.4.11). */
  "--color-octo-hairline-soft": string;
  /** Popovers, menus and sheets. Same geometry in every theme: a dark ground
   *  shades in black, a light one in its own ink, so Vellum's stays warm. */
  "--lift-float": string;
  /** A sheet's backdrop (`ModalShell`), under a 6px blur. */
  "--scrim": string;
  /** The same backdrop under macOS "Reduce transparency" (#1355): denser,
   *  and never blurred, so what lies behind a sheet recedes. */
  "--scrim-dense": string;
  /** The everyday primary button (the ink button): the theme's text as the
   *  ground, its background as the label. */
  "--color-octo-ink-fill": string;
  "--color-octo-ink-on": string;
  /** The terminal's other ground (spec §3.11): the same reversal, for xterm. */
  "--color-octo-terminal-alt-bg": string;
  "--color-octo-terminal-alt-fg": string;
}

/** The soft hairline (spec §2.2). Falls back to `border` itself when either
 *  colour can't be read, which is always a valid edge. */
export function hairlineSoft(border: string, panel: string): string {
  const b = hexToRgb(border);
  const p = hexToRgb(panel);
  if (!b || !p || contrastRatio(b, p) <= HAIRLINE_SOFT_MAX_STEP) return border;
  return mixHex(border, panel, 0.5) ?? border;
}

export function deriveRefinedTokens(t: ThemeConfig): RefinedTokens {
  const dark = isDarkBackground(t.bg);
  return {
    "--color-octo-hairline-soft": hairlineSoft(t.border, t.panel),
    "--lift-float": `0 18px 48px -18px ${dark ? "rgba(0, 0, 0, 0.6)" : rgba(t.text, 0.35)}`,
    "--scrim": dark ? rgba(t.bg, 0.55) : rgba(t.text, 0.28),
    "--scrim-dense": dark ? rgba(t.bg, 0.8) : rgba(t.text, 0.45),
    "--color-octo-ink-fill": t.text,
    "--color-octo-ink-on": t.bg,
    "--color-octo-terminal-alt-bg": t.text,
    "--color-octo-terminal-alt-fg": t.bg,
  };
}

/** The surface ladder (owner, 2026-12-01): one formula, every theme.
 *
 *  Five grounds, from the frame inward. **Chrome** (the window bar, the rail,
 *  the status bar) is `bg`. **Card** (a card's body, the terminal, Talk's
 *  composer, Review's diff) is `panel`. The rest are derived on the straight
 *  line between the two, in sRGB (`mixHex`, which extrapolates past either end):
 *
 *  - **well** (the canvas behind the cards) = chrome + w · (card − chrome),
 *    w = `WELL_STEP.light` (0.6, toward the card) on a light ground and
 *    `WELL_STEP.dark` (−1, as far below the chrome as the card is above it)
 *    on a dark one. On paper the card is the lightest thing and the well a
 *    lighter desk under it; in the dark the card is raised and the well is a
 *    step deeper than the chrome. Near black a step has to be a whole one to
 *    read: at −0.5 atelier's well sat 0.9 L* under its chrome and the
 *    Companion 0.3, one sRGB code, and the three read as one black.
 *  - **companion** = halfway from the chrome to the well: a hair lighter than
 *    the chrome in a light theme, a hair deeper in a dark one.
 *  - **card-head** (the strip at the top of a card) = the well washed over
 *    the card, 40% of the way from the well to the card.
 *
 *  So in every theme `well < card-head < card` in lightness, and the chrome
 *  sits below the well on a light ground and between the well and the card on
 *  a dark one. The ΔL* between neighbours is recorded in design-system §1.3
 *  and held by surfaceLadder.test.ts. Each step falls between `bg`, `panel`
 *  and a ground deeper than `bg` on a dark theme, so every ink that clears AA
 *  on those clears it on the ladder too.
 *
 *  A card's edge is the theme's text at the alpha that makes one constant,
 *  quiet step on the card (`CARD_EDGE_STEP`, the reference's 7% ink over
 *  white), and its lift a soft two-layer shadow in the theme's ink on a light
 *  ground, in black on a dark one. Tone and shadow separate a card from the
 *  well; the edge only finishes it. */
export const WELL_STEP = { light: 0.6, dark: -1 } as const;
export const COMPANION_STEP = 0.5;
export const CARD_HEAD_STEP = 0.4;
/** The contrast step a card's edge makes against the card itself: the
 *  owner's reference draws its card edges in its ink at 7% over white, which
 *  is a 1.14 step. Solved per theme, so the edge is equally quiet on paper
 *  and on onyx, and never louder than the soft hairline it replaces. */
export const CARD_EDGE_STEP = 1.14;

export interface SurfaceLadder {
  /** The window bar, the rail and the status bar. */
  "--color-octo-chrome": string;
  /** The Companion: a hair from the chrome toward the well. */
  "--color-octo-companion": string;
  /** Every mode's canvas: the ground the cards sit on. */
  "--color-octo-well": string;
  /** The strip at the top of a card: Run's session line, Review's file and
   *  hunk headers, Direct's stage header. */
  "--color-octo-card-head": string;
  /** A card's body: the terminal, Talk's composer and asks, Review's diff,
   *  Direct's and Settings' cards. */
  "--color-octo-card": string;
  /** A card's own edge: the quiet hairline (decorative, never a control's). */
  "--color-octo-card-edge": string;
  /** A card's soft elevation on the well. */
  "--lift-card": string;
}

export function deriveSurfaceLadder(t: ThemeConfig): SurfaceLadder {
  const dark = isDarkBackground(t.bg);
  const chrome = t.bg;
  const card = t.panel;
  // An unreadable colour in a hand-written theme.json flattens the ladder to
  // the two grounds it was given rather than writing a broken value.
  const well = mixHex(chrome, card, dark ? WELL_STEP.dark : WELL_STEP.light) ?? chrome;
  const edgeAlpha = solveTintAlpha(t.text, card, CARD_EDGE_STEP);
  return {
    "--color-octo-chrome": chrome,
    "--color-octo-companion": mixHex(chrome, well, COMPANION_STEP) ?? chrome,
    "--color-octo-well": well,
    "--color-octo-card-head": mixHex(well, card, CARD_HEAD_STEP) ?? card,
    "--color-octo-card": card,
    "--color-octo-card-edge": edgeAlpha === null ? hairlineSoft(t.border, t.panel) : rgba(t.text, edgeAlpha),
    "--lift-card": dark
      ? "0 4px 20px rgba(0, 0, 0, 0.24), 0 1px 3px rgba(0, 0, 0, 0.18)"
      : `0 4px 20px ${rgba(t.text, 0.04)}, 0 1px 3px ${rgba(t.text, 0.03)}`,
  };
}

/** The ladder's grounds the pre-paint script in index.html restores from the
 *  mirror before React mounts, so a light theme's chrome and well never
 *  flash onyx (keys match that script). */
export function ladderMirror(l: SurfaceLadder) {
  return {
    chrome: l["--color-octo-chrome"],
    companion: l["--color-octo-companion"],
    well: l["--color-octo-well"],
    cardHead: l["--color-octo-card-head"],
    card: l["--color-octo-card"],
  };
}

/** @param following - true when `t` was seeded from the OS rather than chosen.
 *  A seeded theme must NOT leave a colour mirror behind: the pre-paint script
 *  trusts the mirror over `matchMedia`, so a stale one would paint last
 *  night's appearance after the desktop changed while the app was closed —
 *  reintroducing the very flash the mirror exists to remove, for exactly the
 *  never-chose population that this path serves. */
function applyThemeToDom(t: ThemeConfig, { following = false } = {}) {
  const root = document.documentElement;

  // Legacy token names — still used by current components.
  root.style.setProperty("--color-octo-bg", t.bg);
  root.style.setProperty("--color-octo-panel", t.panel);
  root.style.setProperty("--color-octo-border", t.border);
  root.style.setProperty("--color-octo-accent", t.accent);
  root.style.setProperty("--color-octo-accent-dim", t.accentDim);
  root.style.setProperty("--color-octo-success", t.success);
  root.style.setProperty("--color-octo-warning", t.warning);
  root.style.setProperty("--color-octo-danger", t.danger);

  // New canonical semantic tokens — used by components from Phase 2 onward.
  // Map ThemeConfig fields to the new names.
  root.style.setProperty("--color-octo-onyx", t.bg);
  root.style.setProperty("--color-octo-panel-2", t.panel2);
  root.style.setProperty("--color-octo-hairline", t.border);
  root.style.setProperty("--color-octo-brass", t.accent);
  root.style.setProperty("--color-octo-brass-hi", t.accentDim);
  root.style.setProperty("--color-octo-ivory", t.text);
  root.style.setProperty("--color-octo-sage", t.textDim);
  root.style.setProperty("--color-octo-mute", t.textMuted);
  root.style.setProperty("--color-octo-verdigris", t.success);
  root.style.setProperty("--color-octo-rouge", t.danger);

  // Interactive boundary — inputs, control edges, the focus ring. Separate
  // from the decorative hairline above because WCAG 1.4.11 applies to
  // controls, not to the lines that merely divide panels (see theme.rs).
  root.style.setProperty("--color-octo-border-strong", t.borderStrong);

  // Native form controls, scrollbars and the caret follow `color-scheme`.
  // It used to be a hardcoded `<meta content="dark">` in index.html, which
  // left vellum with dark scrollbars and a dark-styled caret on cream.
  const dark = isDarkBackground(t.bg);
  root.style.setProperty("color-scheme", dark ? "dark" : "light");

  // A raised card's soft lift: none on a dark ground (it rises by
  // brightening), a soft shadow in the theme's ink on a light one, where
  // `panel` has no headroom to brighten into (design-system §1.1, rule 5).
  root.style.setProperty("--lift-soft", dark ? "0 0 0 0 transparent" : `0 6px 22px -12px ${rgba(t.text, 0.28)}`);

  // Atelier, refined (#1352): the soft hairline, the floating lift, the sheet
  // scrim, the ink button and the terminal's other ground (deriveRefinedTokens).
  for (const [token, value] of Object.entries(deriveRefinedTokens(t))) {
    root.style.setProperty(token, value);
  }

  // The surface ladder (owner, 2026-12-01): chrome, companion, well,
  // card-head and card, the card's quiet edge and its lift.
  const ladder = deriveSurfaceLadder(t);
  for (const [token, value] of Object.entries(ladder)) {
    root.style.setProperty(token, value);
  }

  // State hues have no ThemeConfig field, so they follow the ground instead:
  // the Onyx values were 2.5:1 on cream. The editor inks types and constants
  // with them (lib/syntaxPalette.ts).
  const { stateBlue, statePurple } = stateInks(dark);
  root.style.setProperty("--color-octo-state-blue", stateBlue);
  root.style.setProperty("--color-octo-state-purple", statePurple);
  root.style.setProperty("--color-state-blue", stateBlue);
  root.style.setProperty("--color-state-purple", statePurple);
  root.style.setProperty("--state-blue-dim", rgba(stateBlue, 0.4));
  root.style.setProperty("--state-blue-ghost", rgba(stateBlue, 0.08));
  root.style.setProperty("--state-purple-dim", rgba(statePurple, 0.4));
  root.style.setProperty("--state-purple-ghost", rgba(statePurple, 0.1));

  // xterm.js can't read CSS variables directly, so terminal surfaces
  // (TerminalPane, TerminalView) resolve this token themselves off :root
  // via lib/xtermTheme.ts's getXtermTheme() — see that file for why.
  root.style.setProperty("--color-octo-terminal-bg", t.terminalBg);

  // Accent-derived alpha tokens. These were hardcoded to the brass
  // colorway in styles.css; deriving them from the active accent makes
  // hover/active surfaces follow the theme instead of staying brass
  // regardless. Critical for the light theme — a faint brass tint over
  // a cream bg would look brown-stained instead of subtly highlighted.
  root.style.setProperty("--brass-faint", rgba(t.accent, 0.04));
  root.style.setProperty("--brass-ghost", rgba(t.accent, 0.08));
  root.style.setProperty("--brass-glow", rgba(t.accent, 0.12));
  root.style.setProperty("--brass-dim", rgba(t.accent, 0.4));
  root.style.setProperty("--brass-quiet", rgba(t.accent, 0.22));
  root.style.setProperty("--brass-rule-dim", rgba(t.accent, 0.18));

  // `--brass-line` is the one accent alpha that is not a fixed step: it inks
  // solid connectors and The Octo's back-arm row, and 55% of a light accent
  // over cream leaves the silhouette too thin to read. Light themes take it
  // to 75%. Same class of bug as a hairline logo vanishing on white.
  root.style.setProperty("--brass-line", rgba(t.accent, dark ? 0.55 : 0.75));

  // Status-colour alphas. Previously frozen at the atelier verdigris/rouge —
  // so under vellum a "deleted line" row was tinted with the DARK theme's
  // rouge, at an alpha tuned against near-black.
  root.style.setProperty("--verdigris-ghost", rgba(t.success, 0.08));
  root.style.setProperty("--verdigris-strong", rgba(t.success, WORD_DIFF_ADD_ALPHA));
  root.style.setProperty("--rouge-ghost", rgba(t.danger, 0.08));
  root.style.setProperty("--rouge-strong", rgba(t.danger, WORD_DIFF_DEL_ALPHA));
  root.style.setProperty("--rouge-active-bg", rgba(t.danger, 0.1));
  root.style.setProperty("--rouge-disabled-bg", rgba(t.danger, 0.05));
  root.style.setProperty("--rouge-border", rgba(t.danger, 0.3));
  root.style.setProperty("--warning-ghost", rgba(t.warning, 0.08));
  root.style.setProperty("--warning-border", rgba(t.warning, 0.3));

  // Sticky rail backdrops composite over the canvas, so the scrim has to be
  // the theme's own background, not a fixed near-black.
  root.style.setProperty("--onyx-40", rgba(t.bg, 0.4));

  // A group's chevron and guide in a pale tint (bone, smoke): the tint where
  // it clears 3:1 on the rail's ground, as on onyx, and mixed toward the text
  // just enough to clear it where it doesn't, as on paper. The rail sits on
  // the chrome (`bg`); solving on `panel` was only right while the two were
  // close, and Vellum's white card would leave the marks at 2.6:1 on the rail.
  // Consumed by `groupMarkColor` (RailMissionGroup.tsx).
  for (const name of PALE_TINTS) {
    const accent = TINTS[name].accent;
    root.style.setProperty(`--tint-mark-${name}`, solveMarkInk(accent, t.text, t.bg) ?? accent);
  }

  // Diff row tints. A flat 0.08 was correct only for atelier: the same alpha
  // is a different perceptual step on cream, so the alpha is solved per theme
  // to hold one constant step (see DIFF_TINT_TARGET). Consumed by
  // lib/diffLineStyle.ts, which used to return the literal rgba() values.
  //
  // Solved against `bg`, the theme's ground, which keeps every theme's alphas
  // where they were. Review's rows sit on the card (`panel`), which is lighter
  // than `bg` in every built-in theme; there the same alpha lands a hair above
  // the target (a 1.11–1.14 step), never under it. Solving equalises the two
  // tints as a side effect — a flat 0.08 gave the addition and deletion rows
  // measurably different weights even on atelier, because verdigris and rouge
  // do not share a luminance.
  setSolvedTint(root, "--diff-add-bg", t.success, t.bg, "rgba(143, 201, 168, 0.08)");
  setSolvedTint(root, "--diff-del-bg", t.danger, t.bg, "rgba(209, 139, 139, 0.08)");

  // Find-in-file match tokens. Unlike the alpha steps above these are not a
  // fixed ladder: the wash alpha is solved against this theme's own background
  // so a match is equally present on onyx and on cream (see
  // solveMatchWashAlpha). The match also owns its foreground — a wash costs
  // whatever sits on it ~34% of its contrast, which body text absorbs but dim
  // comments don't. Consumed by components/editor/atelierTheme.ts.
  //
  // These four are the only tokens derived here that end up OPAQUE, so unlike
  // the alpha ladders above they can't lean on `rgba`'s pass-through: a
  // hand-edited ~/.octopush/theme.json with a short hex (`#fff`) would make
  // `--octo-match` a solid slab painted over the code. Fall back to the atelier
  // answer for the whole group instead, so the highlight stays coherent.
  if (isHexColor(t.accent) && isHexColor(t.bg) && isHexColor(t.text)) {
    const washAlpha = solveMatchWashAlpha(t.accent, t.bg);
    root.style.setProperty("--octo-match", rgba(t.accent, washAlpha));
    root.style.setProperty("--octo-match-ring", rgba(t.accent, Math.min(1, washAlpha * 2)));
    root.style.setProperty("--octo-match-ink", t.text);
    root.style.setProperty("--octo-match-current", t.accent);
    root.style.setProperty("--octo-match-current-ink", t.bg);

    // Symbol occurrences ride on the same guard: they mix `text` and `accent`
    // with `rgba`, so a short hex would slip through as an opaque slab exactly
    // the way the match tokens would. The wash is a fixed low alpha rather than
    // a solved one — it must stay BELOW the find-match wash on every theme (it
    // paints unbidden, and it never repaints the foreground it sits under), so
    // pinning it low is the requirement, not a compromise.
    root.style.setProperty("--octo-symbol", rgba(t.text, 0.1));
    root.style.setProperty("--octo-symbol-def", rgba(t.accent, 0.1));
    root.style.setProperty("--octo-symbol-def-ring", rgba(t.accent, 0.5));
    root.style.setProperty("--octo-symbol-link", t.accent);
  } else {
    for (const token of [
      "--octo-match",
      "--octo-match-ring",
      "--octo-match-ink",
      "--octo-match-current",
      "--octo-match-current-ink",
      "--octo-symbol",
      "--octo-symbol-def",
      "--octo-symbol-def-ring",
      "--octo-symbol-link",
    ]) {
      root.style.removeProperty(token);
    }
  }

  // Body bg for first paint before React mounts.
  document.body.style.backgroundColor = t.bg;

  // Mirror for the pre-paint script (see MIRROR_KEY). Best-effort: a failure
  // here costs a one-frame flash on the NEXT launch, never this session, so it
  // must not break theme application.
  try {
    if (following) {
      // Clear rather than skip: an earlier explicit choice may have left a
      // mirror behind, and it would now outrank the OS on next launch.
      window.localStorage.removeItem(MIRROR_KEY);
    } else {
      window.localStorage.setItem(
        MIRROR_KEY,
        JSON.stringify({ bg: t.bg, panel: t.panel, text: t.text, dark, ladder: ladderMirror(ladder) }),
      );
    }
  } catch {
    /* private mode / quota — the app still themes correctly this session */
  }

  // Notify non-CSS surfaces that can't read `var(--…)` directly — the
  // CodeMirror editor and xterm.js terminals, whose theme APIs need
  // concrete colors. EditorPane and TerminalPane/TerminalView listen for
  // this and rebuild their theme from the live tokens (see
  // components/editor/atelierTheme.ts · buildEditorTheme and
  // lib/xtermTheme.ts · getXtermTheme).
  window.dispatchEvent(new CustomEvent("octo:theme"));
}

/** Write one solved diff tint, falling back to the atelier literal when either
 *  colour is unparseable — the same defensive posture as the match group. */
function setSolvedTint(
  root: HTMLElement,
  token: string,
  color: string,
  surface: string,
  fallback: string,
) {
  const alpha = solveTintAlpha(color, surface, DIFF_TINT_TARGET);
  root.style.setProperty(token, alpha === null ? fallback : rgba(color, alpha));
}
