//! What Settings › Appearance › Terminal turns into for xterm.js: the font
//! stack for a chosen face, the line height in xterm's own unit, the cursor,
//! and which of the curated faces this Mac has. Kept apart from the store
//! (which only validates) and from `xtermTheme.ts` (the colours), and pure
//! wherever it can be, so each rule is tested without a browser.
//!
//! No font name is written here: the faces are `tokens.ts` · `terminalFaces`
//! (keys and display names) and their CSS is styles.css (`--font-face-<key>`),
//! read off `:root` the way `xtermTheme.ts` reads the colours, because xterm
//! needs a literal family string. The stack behind a face is the existing
//! `XTERM_FONT_FAMILY`.
//!
//! Ligatures are deliberately absent: xterm.js draws them only through
//! `@xterm/addon-ligatures`, which reads the font files from disk with
//! Node-only libraries, so it can't run in the app's webview without a
//! backend font reader. Not worth a dependency for a cosmetic.

import type { ITerminalOptions } from "@xterm/xterm";
import type { TerminalDensity, TerminalPrefs } from "../stores/terminalPrefsStore";
import { TERMINAL_FACE_KEYS, terminalFaces, type TerminalFaceKey } from "./tokens";
import { XTERM_FONT_FAMILY } from "./xtermTheme";

/** Offered whatever a probe finds. JetBrains Mono is the default face and
 *  comes with the app (an `@font-face` in styles.css), so it is always there;
 *  SF Mono and Menlo ship with macOS. A face missing here says what it falls
 *  back to. */
const ALWAYS_OFFERED: readonly TerminalFaceKey[] = ["jetbrains-mono", "sf-mono", "menlo"];

/** The generic families at the end of a stack: never a fallback to name. */
const GENERICS = new Set(["monospace", "ui-monospace", "serif", "sans-serif", "system-ui"]);

/** The families of a font-family value, as written: quoted or bare. */
function families(value: string): string[] {
  return value
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
}

const unquote = (family: string) => family.replace(/^["']|["']$/g, "");

/** A face as a font-family value: its `--font-face-<key>` token off `:root`,
 *  or, before the stylesheet is there (tests, the first paint), its name. */
export function faceFamily(key: TerminalFaceKey): string {
  if (typeof document !== "undefined" && document.documentElement) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(`--font-face-${key}`).trim();
    if (v) return v;
  }
  return `"${terminalFaces[key]}"`;
}

/** The face first, then the default stack (`XTERM_FONT_FAMILY`) as its
 *  fallback, so a face that isn't on this Mac falls back to the same faces the
 *  default does, Nerd Font glyphs included. */
export function terminalFontStack(key: TerminalFaceKey): string {
  const lead = faceFamily(key);
  const own = new Set(families(lead).map(unquote));
  const rest = families(XTERM_FONT_FAMILY).filter((f) => !own.has(unquote(f)));
  return [lead, ...rest].join(", ");
}

/** A face's height (ascent + descent) at `fontSize`, as xterm measures it
 *  (`TextMetrics.fontBoundingBox*` of "W"), or null where there is no canvas
 *  to measure on (tests). A measurement is kept only once the face has
 *  loaded (`document.fonts.check`, as `terminalCellWidth` does): before that
 *  the canvas measures a fallback face, and a bundled face may still be on
 *  its way. */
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
    if (document.fonts?.check(ctx.font) ?? true) heights.set(key, h);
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
  prefs: Pick<TerminalPrefs, "font" | "fontSize" | "lineHeight" | "cursorStyle" | "cursorBlink">,
  env: { reducedMotion: boolean; faceHeight?: FaceHeight; fontSize?: number },
): Pick<
  ITerminalOptions,
  "fontFamily" | "fontSize" | "lineHeight" | "cursorStyle" | "cursorBlink" | "cursorWidth" | "cursorInactiveStyle"
> {
  const fontFamily = terminalFontStack(prefs.font);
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

/** The density's name in Settings. The pane carries it as `data-density`,
 *  which picks its padding token (`--terminal-pad-*` in styles.css, mirrored
 *  in `tokens.ts` as `terminalPad`). */
export const DENSITY_LABEL: Record<TerminalDensity, string> = {
  compact: "Compact",
  comfortable: "Comfortable",
  roomy: "Roomy",
};

// ─── Which faces this Mac has ─────────────────────────────────────

/** How a face is looked for: the faces the page declares with `@font-face`
 *  (bundled with the app), and a probe string's width in a CSS font
 *  shorthand, null with no canvas. Injected in tests. */
export interface FaceProbe {
  declared: (family: string) => boolean;
  width: (font: string) => number | null;
}

const PROBE = "mmmmmmmmmmlli1|WQ@#0Oo";

export const pageProbe: FaceProbe = {
  declared: (family) => {
    try {
      const set = typeof document === "undefined" ? undefined : document.fonts;
      if (!set) return false;
      for (const face of set as unknown as Iterable<FontFace>) {
        if (unquote(face.family) === family) return true;
      }
    } catch {
      // No font set to look in.
    }
    return false;
  },
  width: (font) => {
    try {
      const ctx = document.createElement("canvas").getContext("2d");
      if (!ctx) return null;
      ctx.font = font;
      return ctx.measureText(PROBE).width;
    } catch {
      return null;
    }
  },
};

/**
 * Whether a font-family value draws on this Mac: one of its families is
 * declared by the page (a bundled face is always there), or a probe drawn in
 * it, with a generic family behind it, measures differently from the generic
 * family alone. Two proportional generics are used because a monospace face
 * can share a monospace generic's advance exactly; `monospace` is the third,
 * for a face WebKit hands out only through a generic keyword (SF Mono's
 * `ui-monospace`). Null when nothing can be measured.
 */
export function familyAvailable(value: string, probe: FaceProbe = pageProbe): boolean | null {
  if (families(value).some((f) => !GENERICS.has(f) && probe.declared(unquote(f)))) return true;
  let measured = false;
  for (const generic of ["serif", "sans-serif", "monospace"]) {
    const base = probe.width(`48px ${generic}`);
    const withFace = probe.width(`48px ${value}, ${generic}`);
    if (base === null || withFace === null) continue;
    measured = true;
    if (Math.abs(base - withFace) > 0.5) return true;
  }
  return measured ? false : null;
}

/** The face a terminal set to `key` really draws in when `key` isn't here:
 *  the first family after it in its stack that this Mac has, by name. Null
 *  when none is found, the system's monospace face then. */
export function fallbackFor(key: TerminalFaceKey, probe: FaceProbe = pageProbe): string | null {
  const own = new Set(families(faceFamily(key)).map(unquote));
  for (const f of families(XTERM_FONT_FAMILY)) {
    if (GENERICS.has(f) || own.has(unquote(f))) continue;
    if (familyAvailable(f, probe) === true) return unquote(f);
  }
  return null;
}

export interface FontChoice {
  key: TerminalFaceKey;
  name: string;
  /** False: offered anyway (an always-offered face, or the current choice),
   *  and the terminal falls back. Null: this Mac couldn't be asked. */
  installed: boolean | null;
  /** The page declares it: it comes with the app. */
  bundled: boolean;
  /** What a missing face falls back to, by name; null for the system's. */
  fallback: string | null;
}

/** The faces Settings offers: every curated face this Mac has, plus the
 *  always-offered three and the current choice, in the curated order. */
export function fontChoices(current: TerminalFaceKey, probe: FaceProbe = pageProbe): FontChoice[] {
  const out: FontChoice[] = [];
  for (const key of TERMINAL_FACE_KEYS) {
    const value = faceFamily(key);
    const installed = familyAvailable(value, probe);
    if (installed !== true && !ALWAYS_OFFERED.includes(key) && key !== current) continue;
    out.push({
      key,
      name: terminalFaces[key],
      installed,
      bundled: families(value).some((f) => !GENERICS.has(f) && probe.declared(unquote(f))),
      fallback: installed === false ? fallbackFor(key, probe) : null,
    });
  }
  return out;
}

/** A face's line in the font list: only a face that isn't plainly installed
 *  says something, and what it says is true of this Mac. */
export function fontChoiceNote(choice: FontChoice): string | undefined {
  if (choice.bundled) return "Comes with Octopush";
  if (choice.installed !== false) return undefined;
  return `Not found on this Mac: falls back to ${choice.fallback ?? "the system's monospace face"}`;
}
