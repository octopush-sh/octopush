import { describe, it, expect, afterEach, vi } from "vitest";
import {
  CURSOR_BAR_WIDTH,
  FALLBACK_FACE_EM,
  measureFaceHeight,
  faceFamily,
  fallbackFor,
  familyAvailable,
  fontChoiceNote,
  fontChoices,
  terminalFontStack,
  xtermLineHeight,
  xtermPrefOptions,
  type FaceProbe,
} from "./terminalOptions";
import { XTERM_FONT_FAMILY } from "./xtermTheme";
import { TERMINAL_DEFAULTS } from "../stores/terminalPrefsStore";

afterEach(() => document.documentElement.removeAttribute("style"));

describe("terminalFontStack", () => {
  it("puts the chosen face first, before the default stack, once", () => {
    const stack = terminalFontStack("menlo").split(", ");
    expect(stack[0]).toBe('"Menlo"');
    // The default stack names it unquoted: it is still there only once.
    expect(stack.filter((f) => f.replace(/"/g, "") === "Menlo")).toHaveLength(1);
    // The default stack's own faces and Nerd Font fallbacks follow it.
    expect(stack).toContain('"JetBrains Mono"');
    expect(stack).toContain('"Symbols Nerd Font Mono"');
    expect(stack[stack.length - 1]).toBe("monospace");
  });

  it("is the default stack itself for the default face", () => {
    expect(terminalFontStack("jetbrains-mono")).toBe(XTERM_FONT_FAMILY);
  });

  it("reads each face from its stylesheet token, as the colours are read", () => {
    // styles.css's token for SF Mono: WebKit hands the system face out
    // only through ui-monospace.
    document.documentElement.style.setProperty("--font-face-sf-mono", '"SF Mono", ui-monospace');
    expect(faceFamily("sf-mono")).toBe('"SF Mono", ui-monospace');
    const stack = terminalFontStack("sf-mono").split(", ");
    expect(stack.slice(0, 2)).toEqual(['"SF Mono"', "ui-monospace"]);
    expect(stack.filter((f) => f === '"SF Mono"')).toHaveLength(1);
  });

  it("names the face before the stylesheet is there", () => {
    expect(faceFamily("ibm-plex-mono")).toBe('"IBM Plex Mono"');
  });
});

describe("xtermLineHeight: the setting is a multiple of the font size, in every face", () => {
  it("converts to xterm's unit, a multiple of the face's own height", () => {
    // JetBrains Mono's box is 1.32em: 1.45 × 13px rows are 18.85px.
    expect(xtermLineHeight(1.45, 13, 13 * 1.32)).toBeCloseTo(1.45 / 1.32, 3);
    // Menlo's is 1.164em: the same setting asks more of xterm.
    expect(xtermLineHeight(1.45, 13, 13 * 1.164)).toBeCloseTo(1.45 / 1.164, 3);
  });

  it("gives the same row height whatever the face", () => {
    for (const em of [1.164, 1.19, 1.32]) {
      const face = 13 * em;
      expect(face * xtermLineHeight(1.5, 13, face)).toBeCloseTo(19.5, 1);
    }
  });

  it("never asks xterm for rows shorter than the face, which it refuses", () => {
    expect(xtermLineHeight(1.2, 13, 13 * 1.32)).toBe(1);
  });

  it("assumes a 1.2em face where nothing can be measured", () => {
    expect(xtermLineHeight(1.5, 13, null)).toBeCloseTo(1.5 / FALLBACK_FACE_EM, 3);
    expect(xtermLineHeight(1.5, 13, 0)).toBeCloseTo(1.5 / FALLBACK_FACE_EM, 3);
  });
});

describe("measureFaceHeight", () => {
  it("keeps a measurement only once the face has loaded, never one of a fallback", () => {
    let loaded = false;
    let height = 15;
    const ctx = { font: "", measureText: () => ({ width: 7.8, fontBoundingBoxAscent: height, fontBoundingBoxDescent: 0 }) };
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    Object.defineProperty(document, "fonts", { configurable: true, value: { check: () => loaded } });
    try {
      // Still loading: measured, not kept, so the next call measures again.
      expect(measureFaceHeight(13, '"Face Under Test"')).toBe(15);
      height = 17;
      expect(measureFaceHeight(13, '"Face Under Test"')).toBe(17);
      // Loaded: kept, whatever the canvas says next.
      loaded = true;
      expect(measureFaceHeight(13, '"Face Under Test"')).toBe(17);
      height = 99;
      expect(measureFaceHeight(13, '"Face Under Test"')).toBe(17);
    } finally {
      canvas.mockRestore();
      delete (document as unknown as { fonts?: unknown }).fonts;
    }
  });
});

describe("xtermPrefOptions", () => {
  const face = () => 13 * 1.3;

  it("turns the defaults into the polished terminal: the face, a soft bar, a blink", () => {
    const o = xtermPrefOptions(TERMINAL_DEFAULTS, { reducedMotion: false, faceHeight: face });
    expect(o.fontFamily).toBe(XTERM_FONT_FAMILY);
    expect(o.fontSize).toBe(13);
    expect(o.lineHeight).toBeCloseTo(1.45 / 1.3, 3);
    expect(o.cursorStyle).toBe("bar");
    expect(o.cursorWidth).toBe(CURSOR_BAR_WIDTH);
    expect(o.cursorBlink).toBe(true);
    expect(o.cursorInactiveStyle).toBe("outline");
  });

  it("stops the blink under Reduce motion, whatever the setting says", () => {
    expect(xtermPrefOptions(TERMINAL_DEFAULTS, { reducedMotion: true, faceHeight: face }).cursorBlink).toBe(false);
    expect(
      xtermPrefOptions({ ...TERMINAL_DEFAULTS, cursorBlink: false }, { reducedMotion: false, faceHeight: face }).cursorBlink,
    ).toBe(false);
  });

  it("takes a pane's zoom as the size, keeping the line height a multiple of it", () => {
    const o = xtermPrefOptions(TERMINAL_DEFAULTS, { reducedMotion: false, faceHeight: (s) => s * 1.3, fontSize: 18 });
    expect(o.fontSize).toBe(18);
    expect(o.lineHeight).toBeCloseTo(1.45 / 1.3, 3);
  });

  it("passes the chosen cursor shape and face through", () => {
    const o = xtermPrefOptions(
      { ...TERMINAL_DEFAULTS, cursorStyle: "underline", font: "fira-code" },
      { reducedMotion: false, faceHeight: face },
    );
    expect(o.cursorStyle).toBe("underline");
    expect(o.fontFamily?.startsWith('"Fira Code"')).toBe(true);
  });
});

describe("which curated faces this Mac has", () => {
  /** A fake page: the faces it declares with @font-face, and a canvas on
   *  which generic families measure 100 and an installed face changes the
   *  width of whatever it is drawn over. */
  const mac = (installed: string[], declared: string[] = []): FaceProbe => ({
    declared: (family) => declared.includes(family),
    width: (font) => (installed.some((f) => font.includes(`"${f}"`) || new RegExp(`\\b${f}\\b`).test(font)) ? 120 : 100),
  });
  const nothing: FaceProbe = { declared: () => false, width: () => null };

  it("finds a face by its width against the generic families", () => {
    expect(familyAvailable('"Fira Code"', mac(["Fira Code"]))).toBe(true);
    expect(familyAvailable('"Fira Code"', mac([]))).toBe(false);
    expect(familyAvailable("Menlo", mac(["Menlo"]))).toBe(true);
  });

  it("counts a face the page declares (one the app bundles) as always there", () => {
    expect(familyAvailable('"JetBrains Mono"', { declared: (f) => f === "JetBrains Mono", width: () => 100 })).toBe(true);
  });

  it("says it can't tell where nothing can be measured", () => {
    expect(familyAvailable("Hack", nothing)).toBeNull();
  });

  it("names the face a missing one really falls back to: the next one in the stack this Mac has", () => {
    // JetBrains Mono and Fira Code come before Menlo in the stack.
    expect(fallbackFor("iosevka", mac(["Fira Code", "Menlo"]))).toBe("Fira Code");
    expect(fallbackFor("iosevka", mac(["JetBrains Mono", "Menlo"]))).toBe("JetBrains Mono");
    expect(fallbackFor("iosevka", mac(["Menlo"]))).toBe("Menlo");
    // A bundled JetBrains Mono is always the fallback.
    expect(fallbackFor("hack", { declared: (f) => f === "JetBrains Mono", width: () => 100 })).toBe("JetBrains Mono");
    // A missing default falls back past itself.
    expect(fallbackFor("jetbrains-mono", mac(["Fira Code"]))).toBe("Fira Code");
    expect(fallbackFor("iosevka", mac([]))).toBeNull();
  });

  it("offers the faces this Mac has, the always-offered three and the current one, in the curated order", () => {
    const choices = fontChoices("iosevka", mac(["Menlo", "IBM Plex Mono"]));
    expect(choices.map((c) => c.key)).toEqual(["jetbrains-mono", "sf-mono", "menlo", "ibm-plex-mono", "iosevka"]);
    expect(choices.map((c) => c.name)).toEqual(["JetBrains Mono", "SF Mono", "Menlo", "IBM Plex Mono", "Iosevka"]);
    const jb = choices.find((c) => c.key === "jetbrains-mono")!;
    expect(jb).toMatchObject({ installed: false, bundled: false, fallback: "Menlo" });
    expect(choices.find((c) => c.key === "ibm-plex-mono")).toMatchObject({ installed: true, fallback: null });
  });

  it("offers the three always-offered faces even with no canvas to ask", () => {
    expect(fontChoices("jetbrains-mono", nothing).map((c) => c.key)).toEqual(["jetbrains-mono", "sf-mono", "menlo"]);
  });

  it("says only what is true of this Mac about each face", () => {
    const [jb] = fontChoices("jetbrains-mono", mac(["Fira Code", "Menlo"]));
    expect(fontChoiceNote(jb)).toBe("Not found on this Mac: falls back to Fira Code");
    const [bundled] = fontChoices("jetbrains-mono", { declared: (f) => f === "JetBrains Mono", width: () => 100 });
    expect(fontChoiceNote(bundled)).toBe("Comes with Octopush");
    const menlo = fontChoices("jetbrains-mono", mac(["Menlo"])).find((c) => c.key === "menlo")!;
    expect(fontChoiceNote(menlo)).toBeUndefined();
    const lost = fontChoices("hack", mac([])).find((c) => c.key === "hack")!;
    expect(fontChoiceNote(lost)).toBe("Not found on this Mac: falls back to the system's monospace face");
    // Can't tell: says nothing rather than guess.
    expect(fontChoiceNote(fontChoices("jetbrains-mono", nothing)[0])).toBeUndefined();
  });
});
