import { describe, it, expect } from "vitest";
import {
  CURSOR_BAR_WIDTH,
  FALLBACK_FACE_EM,
  faceInstalled,
  fontChoices,
  rowHeight,
  terminalFontStack,
  xtermLineHeight,
  xtermPrefOptions,
  type TextWidth,
} from "./terminalOptions";
import { XTERM_FONT_FAMILY } from "./xtermTheme";
import { TERMINAL_DEFAULTS } from "../stores/terminalPrefsStore";

describe("terminalFontStack", () => {
  it("puts the chosen face first, before the default stack, once", () => {
    const stack = terminalFontStack("Menlo").split(", ");
    expect(stack[0]).toBe('"Menlo"');
    // The default stack names it unquoted: it is still there only once.
    expect(stack.filter((f) => f.replace(/"/g, "") === "Menlo")).toHaveLength(1);
    // The default stack's own faces and Nerd Font fallbacks follow it.
    expect(stack).toContain('"JetBrains Mono"');
    expect(stack).toContain('"Symbols Nerd Font Mono"');
    expect(stack[stack.length - 1]).toBe("monospace");
  });

  it("is the default stack itself for the default face", () => {
    expect(terminalFontStack("JetBrains Mono")).toBe(XTERM_FONT_FAMILY);
  });

  it("reaches SF Mono through ui-monospace, where WebKit hands out the system face", () => {
    const stack = terminalFontStack("SF Mono").split(", ");
    expect(stack.slice(0, 2)).toEqual(['"SF Mono"', "ui-monospace"]);
    expect(stack.filter((f) => f === '"SF Mono"')).toHaveLength(1);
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

  it("counts a row as the font size times the line height", () => {
    expect(rowHeight({ fontSize: 13, lineHeight: 1.5 })).toBe(19.5);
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
      { ...TERMINAL_DEFAULTS, cursorStyle: "underline", fontFamily: "Fira Code" },
      { reducedMotion: false, faceHeight: face },
    );
    expect(o.cursorStyle).toBe("underline");
    expect(o.fontFamily?.startsWith('"Fira Code"')).toBe(true);
  });
});

describe("which curated faces this Mac has", () => {
  /** A fake canvas: generic families measure 100; an installed face
   *  changes the width of whatever it is drawn over. */
  const machine =
    (installed: string[]): TextWidth =>
    (font) => {
      const hit = installed.some((f) => font.includes(`"${f}"`) || (f === "SF Mono" && font.includes("ui-monospace")));
      return hit ? 120 : 100;
    };

  it("finds a face by its width against the generic families", () => {
    expect(faceInstalled("Fira Code", machine(["Fira Code"]))).toBe(true);
    expect(faceInstalled("Fira Code", machine([]))).toBe(false);
    expect(faceInstalled("SF Mono", machine(["SF Mono"]))).toBe(true);
  });

  it("says it can't tell where nothing can be measured", () => {
    expect(faceInstalled("Hack", () => null)).toBeNull();
  });

  it("offers the faces this Mac has, the always-offered three and the current one, in the curated order", () => {
    const choices = fontChoices("Iosevka", machine(["Menlo", "IBM Plex Mono"]));
    expect(choices.map((c) => c.font)).toEqual(["JetBrains Mono", "SF Mono", "Menlo", "IBM Plex Mono", "Iosevka"]);
    expect(choices.find((c) => c.font === "JetBrains Mono")?.installed).toBe(false);
    expect(choices.find((c) => c.font === "IBM Plex Mono")?.installed).toBe(true);
    expect(choices.find((c) => c.font === "Iosevka")?.installed).toBe(false);
  });

  it("offers the three always-offered faces even with no canvas to ask", () => {
    expect(fontChoices("JetBrains Mono", () => null).map((c) => c.font)).toEqual(["JetBrains Mono", "SF Mono", "Menlo"]);
  });
});
