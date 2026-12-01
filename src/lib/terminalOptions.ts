//! What Settings › Appearance › Terminal turns into for xterm.js: the font
//! stack for a chosen face, the line height in xterm's own unit, the cursor,
//! and which of the curated faces this Mac has. Kept apart from the store
//! (which only validates) and from `xtermTheme.ts` (the colours), and pure
//! wherever it can be, so each rule is tested without a browser.
//!
//! Ligatures are deliberately absent: xterm.js draws them only through
//! `@xterm/addon-ligatures`, which reads the font files from disk with
//! Node-only libraries, so it can't run in the app's webview without a
//! backend font reader. Not worth a dependency for a cosmetic.

import type { ITerminalOptions } from "@xterm/xterm";
import {
  TERMINAL_FONT_NAMES,
  type TerminalDensity,
  type TerminalFontName,
  type TerminalPrefs,
} from "../stores/terminalPrefsStore";
import { XTERM_FONT_FAMILY } from "./xtermTheme";

/** How each curated face is written in a font stack. SF Mono is a system
 *  face WebKit only hands out through `ui-monospace` (its family name works
 *  only where it was installed by hand), so its entry carries both. */
const FACE_CSS: Partial<Record<TerminalFontName, string>> = {
  "SF Mono": '"SF Mono", ui-monospace',
};

/** Faces that are always on a Mac: offered whether or not a probe sees them. */
const ALWAYS_OFFERED: readonly TerminalFontName[] = ["JetBrains Mono", "SF Mono", "Menlo"];

/** The face first, then the default stack (`XTERM_FONT_FAMILY`) as its
 *  fallback, so a face that isn't on this Mac falls back to the same faces the
 *  default does, Nerd Font glyphs included. */
export function terminalFontStack(font: TerminalFontName): string {
  const lead = FACE_CSS[font] ?? `"${font}"`;
  const rest = XTERM_FONT_FAMILY.split(", ").filter((f) => f.replace(/"/g, "") !== font);
  return [lead, ...rest].join(", ");
}

/** A face's height (ascent + descent) at `fontSize`, as xterm measures it
 *  (`TextMetrics.fontBoundingBox*` of "W"), or null where there is no canvas
 *  to measure on (tests). */
export type FaceHeight = (fontSize: number, fontFamily: string) => number | null;

const heights = new Map<string, number>();

export const measureFaceHeight: FaceHeight = (fontSize, fontFamily) => {
  const key = `${fontSize}|${fontFamily}`;
  const known = heights.get(key);
  if (known) return known;
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return null;
    ctx.font = `${fontSize}px ${fontFamily}`;
    const m = ctx.measureText("W");
    const h = (m.fontBoundingBoxAscent ?? 0) + (m.fontBoundingBoxDescent ?? 0);
    if (!(h > 0)) return null;
    heights.set(key, h);
    return h;
  } catch {
    return null;
  }
};

/** Where a face can't be measured, its height is taken as this many ems: the
 *  common box of the curated faces (Menlo 1.16, SF Mono 1.19, JetBrains
 *  Mono 1.32). */
export const FALLBACK_FACE_EM = 1.2;

/**
 * xterm's `lineHeight` for a line height given as a multiple of the font
 * size. xterm multiplies the face's own height (ascent + descent), which
 * differs by face: the same 1.3 gives JetBrains Mono rows 1.7× the size and
 * Menlo 1.5×. Converting here makes the setting mean what it says, the same
 * in every face. xterm refuses anything under 1 (its rows can't be shorter
 * than the face), so a tall face at a tight setting stays at its own height.
 */
export function xtermLineHeight(lineHeight: number, fontSize: number, faceHeight: number | null): number {
  const face = faceHeight && faceHeight > 0 ? faceHeight : fontSize * FALLBACK_FACE_EM;
  return Math.max(1, Number(((lineHeight * fontSize) / face).toFixed(3)));
}

/** The bar cursor's width, in CSS pixels. */
export const CURSOR_BAR_WIDTH = 2;

/** The xterm options Settings › Appearance › Terminal decides, at
 *  `fontSize` (a pane's zoom, else the setting). The blink stops under
 *  Reduce motion, whatever the setting says. */
export function xtermPrefOptions(
  prefs: Pick<TerminalPrefs, "fontFamily" | "fontSize" | "lineHeight" | "cursorStyle" | "cursorBlink">,
  env: { reducedMotion: boolean; faceHeight?: FaceHeight; fontSize?: number },
): Pick<
  ITerminalOptions,
  "fontFamily" | "fontSize" | "lineHeight" | "cursorStyle" | "cursorBlink" | "cursorWidth" | "cursorInactiveStyle"
> {
  const fontFamily = terminalFontStack(prefs.fontFamily);
  const fontSize = env.fontSize ?? prefs.fontSize;
  const face = (env.faceHeight ?? measureFaceHeight)(fontSize, fontFamily);
  return {
    fontFamily,
    fontSize,
    lineHeight: xtermLineHeight(prefs.lineHeight, fontSize, face),
    cursorStyle: prefs.cursorStyle,
    cursorBlink: prefs.cursorBlink && !env.reducedMotion,
    cursorWidth: CURSOR_BAR_WIDTH,
    // An unfocused pane shows a hollow cell, whatever the focused shape: the
    // pane with the keyboard is the one with the solid cursor.
    cursorInactiveStyle: "outline",
  };
}

/** One row's height in CSS pixels at these prefs: what the session header's
 *  room rule counts in. Matches what xterm draws to within its rounding. */
export function rowHeight(prefs: Pick<TerminalPrefs, "fontSize" | "lineHeight">): number {
  return prefs.fontSize * prefs.lineHeight;
}

/** The density's name in Settings. The pane carries it as `data-density`,
 *  which picks its padding token (`--terminal-pad-*` in styles.css, mirrored
 *  in `tokens.ts` as `terminalPad`). */
export const DENSITY_LABEL: Record<TerminalDensity, string> = {
  compact: "Compact",
  comfortable: "Comfortable",
  roomy: "Roomy",
};

// ─── Which faces this Mac has ─────────────────────────────────────

/** Width of a probe string in `font` (a CSS font shorthand), or null with no
 *  canvas. Injected in tests. */
export type TextWidth = (font: string) => number | null;

const PROBE = "mmmmmmmmmmlli1|WQ@#0Oo";

export const canvasTextWidth: TextWidth = (font) => {
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return null;
    ctx.font = font;
    return ctx.measureText(PROBE).width;
  } catch {
    return null;
  }
};

/**
 * Whether `font` is installed: a probe drawn in the face, with a generic
 * family behind it, measures differently from the generic family alone. Two
 * proportional generics are used because a monospace face can share a
 * monospace generic's advance exactly. A face WebKit exposes only through a
 * generic keyword (SF Mono's `ui-monospace`) is checked against `monospace`
 * too. Null when nothing can be measured.
 */
export function faceInstalled(font: TerminalFontName, width: TextWidth = canvasTextWidth): boolean | null {
  const lead = FACE_CSS[font] ?? `"${font}"`;
  let measured = false;
  for (const generic of ["serif", "sans-serif", "monospace"]) {
    const base = width(`48px ${generic}`);
    const withFace = width(`48px ${lead}, ${generic}`);
    if (base === null || withFace === null) continue;
    measured = true;
    if (Math.abs(base - withFace) > 0.5) return true;
  }
  return measured ? false : null;
}

export interface FontChoice {
  font: TerminalFontName;
  /** False: offered anyway (an always-offered face, or the current choice),
   *  and the terminal falls back. Null: this Mac couldn't be asked. */
  installed: boolean | null;
}

/** The faces Settings offers: every curated face this Mac has, plus the
 *  always-offered three and the current choice, in the curated order. */
export function fontChoices(current: TerminalFontName, width: TextWidth = canvasTextWidth): FontChoice[] {
  const out: FontChoice[] = [];
  for (const font of TERMINAL_FONT_NAMES) {
    const installed = faceInstalled(font, width);
    if (installed === true || ALWAYS_OFFERED.includes(font) || font === current) out.push({ font, installed });
  }
  return out;
}
