//! Shared xterm.js appearance for every terminal surface (RUN mode's
//! TerminalPane and TALK's live-process TerminalView). xterm.js needs
//! literal color values — it can't read CSS custom properties — so
//! `getXtermTheme()` resolves the live `--color-octo-*` tokens off
//! `:root` (the same tokens `themeStore.applyThemeToDom` writes on every
//! theme switch) and builds a fresh ITheme. Callers re-invoke it on the
//! `octo:theme` event and assign the result to `terminal.options.theme`.
//!
//! Previously this exported one hardcoded dark palette, so switching to a
//! light theme (vellum) left near-white foreground/ANSI-white text on a
//! cream background — illegible. Deriving every color from the active
//! theme's own tokens keeps foreground/background contrast correct
//! regardless of theme direction.

import type { ITheme } from "@xterm/xterm";
import { contrastRatio, hexToRgb, isDarkBackground, MARK_INK_TARGET, mixHex, solveMarkInk } from "./contrast";
import { terminalGroundInks } from "./tokens";
import type { TerminalGround } from "../stores/terminalPrefsStore";

/** Installed Nerd Font faces, tried only for glyphs the mono faces before them
 *  lack: prompt icons in the Private Use Area (starship's branch icon U+E0A0, powerline
 *  separators) otherwise render as empty boxes. The DOM renderer falls back per
 *  glyph, so letters keep JetBrains Mono's metrics. */
export const NERD_FONT_FALLBACKS = [
  '"Symbols Nerd Font Mono"',
  '"Symbols Nerd Font"',
  '"JetBrainsMono Nerd Font Mono"',
  '"JetBrainsMono Nerd Font"',
  '"JetBrainsMono NF"',
  '"MesloLGS NF"',
  '"MesloLGS Nerd Font Mono"',
  '"FiraCode Nerd Font Mono"',
  '"Hack Nerd Font Mono"',
];

export const XTERM_FONT_FAMILY = [
  '"JetBrains Mono"',
  '"Fira Code"',
  '"SF Mono"',
  "Menlo",
  "Consolas",
  ...NERD_FONT_FALLBACKS,
  "monospace",
].join(", ");

/** The size a terminal opens at (⌘= / ⌘− zoom from there). */
export const XTERM_FONT_SIZE = 13;

const cellWidths = new Map<number, number>();

/** One terminal column's width in pixels at `fontSize`: measured off the font,
 *  or 0.6em (JetBrains Mono's advance) where there is no canvas. A measurement
 *  is kept only once the font has loaded (before that the canvas measures a
 *  fallback face); the estimate is never kept. */
export function terminalCellWidth(fontSize = XTERM_FONT_SIZE): number {
  const known = cellWidths.get(fontSize);
  if (known) return known;
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (ctx) {
      ctx.font = `${fontSize}px ${XTERM_FONT_FAMILY}`;
      const measured = ctx.measureText("W".repeat(10)).width / 10;
      if (measured > 0) {
        if (document.fonts?.check(ctx.font) ?? true) cellWidths.set(fontSize, measured);
        return measured;
      }
    }
  } catch {
    // No canvas (tests): use the estimate.
  }
  return fontSize * 0.6;
}

// Static fallbacks (canonical Onyx & Brass / atelier) — used before the
// theme store has applied its tokens to :root (first paint) and in
// non-DOM test environments. Mirrors components/editor/atelierTheme.ts's
// FALLBACK, which resolves the same class of problem for CodeMirror.
const FALLBACK = {
  // Atelier's terminal sits on its card (`panel`) since the surface ladder;
  // the other ground's ink is still its `bg`.
  terminalBg: "#14110d",
  onyx: "#0c0a08",
  panel2: "#1a160f",
  border: "#2a2419",
  borderStrong: "#786747",
  brass: "#d4a574",
  ivory: "#f4ecdb",
  sage: "#95897a",
  mute: "#8c7f6c",
  verdigris: "#8fc9a8",
  rouge: "#d18b8b",
  warning: "#dfae4a",
  stateBlue: "#7a9cb8",
  statePurple: "#a888b8",
} as const;

/** Read one CSS custom property off :root, falling back when it's empty
 *  (no document, or the token hasn't been written yet). */
function readVar(name: string, fallback: string): string {
  if (typeof document === "undefined" || !document.documentElement) return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** AA for text (WCAG 1.4.3): what every ANSI ink on the other ground clears. */
export const OTHER_GROUND_INK_TARGET = 4.5;

/** The other ground's ink set: the ANSI colours, cursor, selection and
 *  scrollbar xterm takes on the theme's other ground. */
export interface OtherGroundPalette {
  background: string;
  foreground: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  /** ANSI white: the dim text ink. */
  dim: string;
  /** ANSI bright black: the faint text ink. */
  faint: string;
  cursor: string;
  selection: string;
  scrollbar: string;
  scrollbarActive: string;
  /** The contrast every ANSI ink was solved to on this ground. */
  target: number;
}

/**
 * The ink set for the terminal's other ground (spec §3.11): `ground` is the
 * theme's text, `ink` its background. Each colour starts from the opposite
 * ground's solved set (`terminalGroundInks`: Vellum's on a light ground, the
 * Onyx set on a dark one) and is moved toward `ink` only as far as it takes
 * to clear AA (4.5:1) on this theme's ground — which a theme's own inks never
 * do there. A theme whose own text pair is under 7:1 (Solarized Dark, the one
 * theme already exempt from AA) can't hold distinct hues at 4.5:1, so its
 * inks are solved to 3:1 instead and keep their hue. The text on the
 * selection wash clears the same target (contrast.test.ts). The cursor, a
 * control rather than text, is solved to 3:1 (WCAG 1.4.11). Pure, so it is
 * tested across all eight themes.
 */
export function otherGroundPalette(ground: string, ink: string): OtherGroundPalette {
  const light = !isDarkBackground(ground);
  const base = light ? terminalGroundInks.light : terminalGroundInks.dark;
  const g = hexToRgb(ground);
  const i = hexToRgb(ink);
  const pairRatio = g && i ? contrastRatio(g, i) : 21;
  const target = pairRatio >= 7 ? OTHER_GROUND_INK_TARGET : MARK_INK_TARGET;
  const solve = (color: string, to = target) => solveMarkInk(color, ink, ground, to) ?? color;
  return {
    background: ground,
    foreground: ink,
    red: solve(base.red),
    green: solve(base.green),
    yellow: solve(base.yellow),
    blue: solve(base.blue),
    magenta: solve(base.magenta),
    dim: solve(base.dim),
    faint: solve(base.faint),
    cursor: solve(base.cursor, MARK_INK_TARGET),
    // Washes of the ink over the ground, as the theme ground's panel_2 and
    // border tokens are washes of its text over its background.
    selection: mixHex(ground, ink, 0.18) ?? ground,
    scrollbar: mixHex(ground, ink, 0.22) ?? ground,
    scrollbarActive: mixHex(ground, ink, 0.42) ?? ink,
    target,
  };
}

/**
 * xterm's `minimumContrastRatio` for a ground: the contrast every ANSI ink of
 * ours already clears there (4.5:1, or 3:1 where the text pair itself is under
 * 7:1, Solarized Dark's case, the same rule as `otherGroundPalette`). In the
 * seven AA-capable themes our own inks therefore pass through untouched
 * (Solarized's `text_muted`, 2.79:1, is lifted to 3:1); what xterm lifts is
 * what a program brings of its own — truecolor and 256-colour inks picked for
 * another ground, and ANSI black, which is the ground itself here. Dim text
 * (SGR 2) gets half of it from xterm, so it stays quieter than the text
 * around it. `contrast.test.ts` holds both halves.
 */
export function minimumContrastFor(foreground: string, background: string): number {
  const f = hexToRgb(foreground);
  const b = hexToRgb(background);
  const pair = f && b ? contrastRatio(f, b) : 21;
  return pair >= 7 ? OTHER_GROUND_INK_TARGET : MARK_INK_TARGET;
}

/** The live `minimumContrastRatio` for the ground the terminals are on. */
export function xtermMinimumContrast(ground: TerminalGround = "theme"): number {
  const t = getXtermTheme(ground);
  return minimumContrastFor(t.foreground ?? FALLBACK.ivory, t.background ?? FALLBACK.terminalBg);
}

/** Build the live xterm.js theme from the active Octopush theme tokens, on
 *  the theme's own terminal ground (the default) or on its other ground.
 *  Call again — and reassign `terminal.options.theme` — whenever the
 *  `octo:theme` event fires or the terminal ground changes. */
export function getXtermTheme(ground: TerminalGround = "theme"): ITheme {
  if (ground === "other") return otherGroundTheme();
  const terminalBg = readVar("--color-octo-terminal-bg", FALLBACK.terminalBg);
  const text = readVar("--color-octo-ivory", FALLBACK.ivory);
  const textDim = readVar("--color-octo-sage", FALLBACK.sage);
  const textMuted = readVar("--color-octo-mute", FALLBACK.mute);
  const accent = readVar("--color-octo-brass", FALLBACK.brass);
  const success = readVar("--color-octo-verdigris", FALLBACK.verdigris);
  const danger = readVar("--color-octo-rouge", FALLBACK.rouge);
  const warning = readVar("--color-octo-warning", FALLBACK.warning);
  const panel2 = readVar("--color-octo-panel-2", FALLBACK.panel2);
  const border = readVar("--color-octo-border", FALLBACK.border);
  const borderStrong = readVar("--color-octo-border-strong", FALLBACK.borderStrong);
  // Blue/purple have no per-theme token — Onyx & Brass's semantic palette
  // only covers accent/success/warning/danger. Reuse the static state-blue /
  // state-purple tokens that already stand in for "info" hues elsewhere
  // (Direct's API/CLI substrate pills, issue-type chips) — they're
  // constant across themes but still sourced from the design system, not
  // invented here. Cyan reuses state-blue: there's no dedicated cyan
  // token and it's rare enough in terminal output not to warrant one.
  const stateBlue = readVar("--color-octo-state-blue", FALLBACK.stateBlue);
  const statePurple = readVar("--color-octo-state-purple", FALLBACK.statePurple);

  return {
    background: terminalBg,
    foreground: text,
    cursor: accent,
    cursorAccent: terminalBg,
    selectionBackground: panel2,
    // xterm 6 draws its own scrollbar (VS Code's scrollable element) instead of
    // the native one styles.css used to tint; without these it would be the
    // foreground at 20% alpha. Same resting thumb as before — the border token.
    scrollbarSliderBackground: border,
    scrollbarSliderHoverBackground: borderStrong,
    scrollbarSliderActiveBackground: borderStrong,
    black: terminalBg,
    red: danger,
    green: success,
    yellow: warning,
    blue: stateBlue,
    magenta: statePurple,
    cyan: stateBlue,
    white: textDim,
    brightBlack: textMuted,
    brightRed: danger,
    brightGreen: success,
    brightYellow: warning,
    brightBlue: stateBlue,
    brightMagenta: statePurple,
    brightCyan: stateBlue,
    brightWhite: text,
  };
}

/** The other ground from the live tokens: `--color-octo-terminal-alt-bg` (the
 *  theme's text) as the ground, `-alt-fg` (its background) as the ink. */
function otherGroundTheme(): ITheme {
  const ground = readVar("--color-octo-terminal-alt-bg", FALLBACK.ivory);
  const ink = readVar("--color-octo-terminal-alt-fg", FALLBACK.onyx);
  const p = otherGroundPalette(ground, ink);
  return {
    background: p.background,
    foreground: p.foreground,
    cursor: p.cursor,
    cursorAccent: p.background,
    selectionBackground: p.selection,
    scrollbarSliderBackground: p.scrollbar,
    scrollbarSliderHoverBackground: p.scrollbarActive,
    scrollbarSliderActiveBackground: p.scrollbarActive,
    black: p.background,
    red: p.red,
    green: p.green,
    yellow: p.yellow,
    blue: p.blue,
    magenta: p.magenta,
    cyan: p.blue,
    white: p.dim,
    brightBlack: p.faint,
    brightRed: p.red,
    brightGreen: p.green,
    brightYellow: p.yellow,
    brightBlue: p.blue,
    brightMagenta: p.magenta,
    brightCyan: p.blue,
    brightWhite: p.foreground,
  };
}
