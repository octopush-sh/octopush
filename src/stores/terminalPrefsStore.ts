import { create } from "zustand";
import { persist } from "zustand/middleware";
import { TERMINAL_FACE_KEYS, terminalFaces, type TerminalFaceKey } from "../lib/tokens";

/**
 * How every session's terminal looks, kept on this Mac (`localStorage`, like
 * the editor and Review preferences); nothing is stored on the backend.
 *
 * **The ground** (Atelier, refined, #1352, spec §3.11): `theme` paints a
 * session's terminal on the theme's own `terminal_bg` (the default); `other`
 * paints it on the theme's other ground — its text as the ground and its
 * background as the ink, light under a dark theme and dark under a light one —
 * with an ink set solved for that ground (`lib/xtermTheme.ts` ·
 * `otherGroundPalette`). It changes xterm alone: the Run card's head and a
 * split's pane labels stay on the theme.
 *
 * **The type, the cursor and the density** (terminal polish, follow-up to
 * #1352): Settings › Appearance › Terminal. The font is one of a curated list
 * of monospace faces (`tokens.ts` · `terminalFaces`); the line height is a multiple of
 * the font size, as in CSS, whatever the face's own metrics
 * (`lib/terminalOptions.ts` · `xtermLineHeight`); the density maps to the
 * padding inside the pane (`--terminal-pad-*` in styles.css). Every open
 * terminal takes a change live, in place, and refits.
 *
 * A stored value this build doesn't know (hand-edited, from a future build, or
 * the wrong type) reads as that field's default, field by field: one bad value
 * never costs the others. A store written before these fields existed (only
 * `{ ground }`) reads with the new defaults beside its ground.
 */
export type TerminalGround = "theme" | "other";
export type TerminalCursorStyle = "bar" | "block" | "underline";
export type TerminalDensity = "compact" | "comfortable" | "roomy";

export const TERMINAL_GROUNDS: readonly TerminalGround[] = ["theme", "other"];
export const TERMINAL_CURSOR_STYLES: readonly TerminalCursorStyle[] = ["bar", "block", "underline"];
export const TERMINAL_DENSITIES: readonly TerminalDensity[] = ["compact", "comfortable", "roomy"];

/** The curated faces live in `lib/tokens.ts` (`terminalFaces`: keys and
 *  display names) and their CSS in styles.css (`--font-face-<key>`); the store
 *  keeps the key. */
export { TERMINAL_FACE_KEYS, type TerminalFaceKey };

/** Font size bounds, in CSS pixels, in half-pixel steps. ⌘= / ⌘− still zoom
 *  one pane from 8 to 28; ⌘0 returns it to this size. */
export const TERMINAL_FONT_SIZE_MIN = 10;
export const TERMINAL_FONT_SIZE_MAX = 20;
export const TERMINAL_FONT_SIZE_STEP = 0.5;

/** Line height bounds, as a multiple of the font size. */
export const TERMINAL_LINE_HEIGHT_MIN = 1.2;
export const TERMINAL_LINE_HEIGHT_MAX = 1.8;
export const TERMINAL_LINE_HEIGHT_STEP = 0.05;

export interface TerminalPrefs {
  ground: TerminalGround;
  /** The face's key in `terminalFaces`. */
  font: TerminalFaceKey;
  fontSize: number;
  lineHeight: number;
  cursorStyle: TerminalCursorStyle;
  cursorBlink: boolean;
  density: TerminalDensity;
}

/** The polished look every terminal opens with. */
export const TERMINAL_DEFAULTS: Readonly<TerminalPrefs> = {
  ground: "theme",
  font: "jetbrains-mono",
  fontSize: 13,
  lineHeight: 1.45,
  cursorStyle: "bar",
  cursorBlink: true,
  density: "comfortable",
};

const oneOf =
  <T extends string>(values: readonly T[]) =>
  (v: unknown): v is T =>
    typeof v === "string" && (values as readonly string[]).includes(v);

export const isTerminalGround = oneOf(TERMINAL_GROUNDS);
export const isTerminalCursorStyle = oneOf(TERMINAL_CURSOR_STYLES);
export const isTerminalDensity = oneOf(TERMINAL_DENSITIES);
/** A key of `terminalFaces`, by own property only: `constructor` or
 *  `__proto__` from a hand-edited store never passes. */
export function isTerminalFaceKey(v: unknown): v is TerminalFaceKey {
  return typeof v === "string" && Object.hasOwn(terminalFaces, v);
}

/** A number on the step grid inside the bounds, or null for anything that
 *  isn't a finite number. Rounding to the step also cleans the float drift a
 *  stepper's `value + 0.05` leaves (1.2000000000000002). */
function onGrid(v: unknown, min: number, max: number, step: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const snapped = Math.round(v / step) * step;
  return Number(Math.min(max, Math.max(min, snapped)).toFixed(2));
}

export function normalizeFontSize(v: unknown): number | null {
  return onGrid(v, TERMINAL_FONT_SIZE_MIN, TERMINAL_FONT_SIZE_MAX, TERMINAL_FONT_SIZE_STEP);
}

export function normalizeLineHeight(v: unknown): number | null {
  return onGrid(v, TERMINAL_LINE_HEIGHT_MIN, TERMINAL_LINE_HEIGHT_MAX, TERMINAL_LINE_HEIGHT_STEP);
}

/** Whatever was stored, as prefs this build can apply: each field validated
 *  on its own, a bad one replaced by its default. Pure, for the tests. */
export function readTerminalPrefs(stored: unknown): TerminalPrefs {
  const s = (stored !== null && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
  const d = TERMINAL_DEFAULTS;
  return {
    ground: isTerminalGround(s.ground) ? s.ground : d.ground,
    font: isTerminalFaceKey(s.font) ? s.font : d.font,
    fontSize: normalizeFontSize(s.fontSize) ?? d.fontSize,
    lineHeight: normalizeLineHeight(s.lineHeight) ?? d.lineHeight,
    cursorStyle: isTerminalCursorStyle(s.cursorStyle) ? s.cursorStyle : d.cursorStyle,
    cursorBlink: typeof s.cursorBlink === "boolean" ? s.cursorBlink : d.cursorBlink,
    density: isTerminalDensity(s.density) ? s.density : d.density,
  };
}

/** The prefs alone, without the store's actions: what is persisted. */
export function terminalPrefsOf(s: TerminalPrefs): TerminalPrefs {
  return {
    ground: s.ground,
    font: s.font,
    fontSize: s.fontSize,
    lineHeight: s.lineHeight,
    cursorStyle: s.cursorStyle,
    cursorBlink: s.cursorBlink,
    density: s.density,
  };
}

interface TerminalPrefsState extends TerminalPrefs {
  setGround: (ground: TerminalGround) => void;
  /** Switch to the other ground: the card head's toggle. */
  toggleGround: () => void;
  setFont: (font: TerminalFaceKey) => void;
  setFontSize: (size: number) => void;
  setLineHeight: (lineHeight: number) => void;
  setCursorStyle: (style: TerminalCursorStyle) => void;
  setCursorBlink: (blink: boolean) => void;
  setDensity: (density: TerminalDensity) => void;
}

export const useTerminalPrefs = create<TerminalPrefsState>()(
  persist(
    (set) => ({
      ...TERMINAL_DEFAULTS,
      setGround: (ground) => {
        if (isTerminalGround(ground)) set({ ground });
      },
      toggleGround: () => set((s) => ({ ground: s.ground === "theme" ? "other" : "theme" })),
      setFont: (font) => {
        if (isTerminalFaceKey(font)) set({ font });
      },
      setFontSize: (size) => {
        const fontSize = normalizeFontSize(size);
        if (fontSize !== null) set({ fontSize });
      },
      setLineHeight: (value) => {
        const lineHeight = normalizeLineHeight(value);
        if (lineHeight !== null) set({ lineHeight });
      },
      setCursorStyle: (cursorStyle) => {
        if (isTerminalCursorStyle(cursorStyle)) set({ cursorStyle });
      },
      setCursorBlink: (cursorBlink) => {
        if (typeof cursorBlink === "boolean") set({ cursorBlink });
      },
      setDensity: (density) => {
        if (isTerminalDensity(density)) set({ density });
      },
    }),
    {
      name: "octo-terminal-prefs",
      partialize: (s) => terminalPrefsOf(s),
      // A hand-edited or future-build value reads as its default, never as a
      // value xterm or the stylesheet has nothing for.
      merge: (persisted, current) => ({ ...current, ...readTerminalPrefs(persisted) }),
    },
  ),
);
