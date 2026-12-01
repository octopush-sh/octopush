import { describe, it, expect, afterEach, vi } from "vitest";
import {
  getXtermTheme,
  minimumContrastFor,
  otherGroundPalette,
  terminalCellWidth,
  xtermMinimumContrast,
  XTERM_FONT_FAMILY,
} from "./xtermTheme";

describe("xtermTheme", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("style");
  });

  it("exports a mono font stack", () => {
    expect(XTERM_FONT_FAMILY).toContain("JetBrains Mono");
  });

  it("falls back to an installed Nerd Font for prompt glyphs, after the mono faces", () => {
    const faces = XTERM_FONT_FAMILY.split(", ");
    expect(faces[0]).toBe('"JetBrains Mono"');
    expect(faces[faces.length - 1]).toBe("monospace");
    const nerd = faces.indexOf('"Symbols Nerd Font Mono"');
    expect(nerd).toBeGreaterThan(faces.indexOf("Consolas"));
    expect(faces).toContain('"MesloLGS NF"');
  });

  it("falls back to the Onyx & Brass palette when no CSS var is set", () => {
    // jsdom has no stylesheet, so getPropertyValue returns "" → fallbacks.
    const theme = getXtermTheme();
    // Atelier's terminal ground is its card, `panel` (the surface ladder).
    expect(theme.background).toBe("#14110d");
    expect(theme.foreground).toBe("#f4ecdb");
    expect(theme.cursor).toBe("#d4a574");
  });

  it("follows live theme tokens instead of a fixed dark palette", () => {
    // Simulate themeStore.applyThemeToDom having applied "vellum" — a light
    // theme where the fixed dark palette this used to ship would render
    // near-white text on a cream background.
    const root = document.documentElement;
    root.style.setProperty("--color-octo-terminal-bg", "#f0e7d2");
    root.style.setProperty("--color-octo-ivory", "#2a201a");
    root.style.setProperty("--color-octo-sage", "#6b5e4d");
    root.style.setProperty("--color-octo-mute", "#9b8b72");

    const theme = getXtermTheme();
    expect(theme.background).toBe("#f0e7d2");
    expect(theme.foreground).toBe("#2a201a");
    expect(theme.brightWhite).toBe("#2a201a");
    // Foreground must not equal background — the bug this fixes.
    expect(theme.foreground).not.toBe(theme.background);
  });

  it("paints the other ground from the reversed pair: the theme's text as ground, its background as ink", () => {
    // Midnight's pair, as themeStore.deriveRefinedTokens writes it.
    const root = document.documentElement;
    root.style.setProperty("--color-octo-terminal-alt-bg", "#c9d1d9");
    root.style.setProperty("--color-octo-terminal-alt-fg", "#0d1117");
    const theme = getXtermTheme("other");
    const p = otherGroundPalette("#c9d1d9", "#0d1117");
    expect(theme.background).toBe("#c9d1d9");
    expect(theme.foreground).toBe("#0d1117");
    expect(theme.brightWhite).toBe("#0d1117");
    expect(theme.black).toBe("#c9d1d9");
    expect(theme.cursorAccent).toBe("#c9d1d9");
    // Every ANSI slot comes from the solved set, never from the theme's own
    // inks, which fail on this ground.
    expect([theme.red, theme.brightRed]).toEqual([p.red, p.red]);
    expect([theme.green, theme.yellow, theme.blue, theme.magenta, theme.cyan]).toEqual([p.green, p.yellow, p.blue, p.magenta, p.blue]);
    expect([theme.white, theme.brightBlack, theme.cursor]).toEqual([p.dim, p.faint, p.cursor]);
    expect(theme.selectionBackground).toBe(p.selection);
    expect(theme.scrollbarSliderBackground).toBe(p.scrollbar);
    expect(theme.scrollbarSliderActiveBackground).toBe(p.scrollbarActive);
    // The theme's own ground is untouched by the other one.
    expect(getXtermTheme().background).not.toBe("#c9d1d9");
    expect(getXtermTheme("theme")).toEqual(getXtermTheme());
  });

  it("never lets bold change a hue: every bright slot is its colour, but white and black", () => {
    const root = document.documentElement;
    for (const vellum of [false, true]) {
      if (vellum) {
        root.style.setProperty("--color-octo-terminal-bg", "#f2ece0");
        root.style.setProperty("--color-octo-ivory", "#2a201a");
        root.style.setProperty("--color-octo-sage", "#5b4c3d");
        root.style.setProperty("--color-octo-mute", "#6f5f4a");
      }
      for (const ground of ["theme", "other"] as const) {
        const t = getXtermTheme(ground) as Record<string, string>;
        for (const c of ["red", "green", "yellow", "blue", "magenta", "cyan"]) {
          expect(t[`bright${c[0].toUpperCase()}${c.slice(1)}`], `${ground} ${c}`).toBe(t[c]);
        }
        expect(t.brightWhite).toBe(t.foreground);
        expect(t.brightBlack).not.toBe(t.black);
      }
    }
  });

  it("holds the minimum contrast to the ground's own target: AA, or 3:1 under a weak text pair", () => {
    expect(xtermMinimumContrast("theme")).toBe(4.5);
    expect(xtermMinimumContrast("other")).toBe(4.5);
    // Solarized Dark's pair is 4.75:1: its inks were never held to AA.
    expect(minimumContrastFor("#839496", "#002b36")).toBe(3);
    expect(minimumContrastFor("not a colour", "#000000")).toBe(4.5);
  });

  it("falls back to atelier's reversed pair for the other ground before the tokens land", () => {
    const theme = getXtermTheme("other");
    expect(theme.background).toBe("#f4ecdb");
    expect(theme.foreground).toBe("#0c0a08");
  });

  it("keeps a column width only once the terminal font has loaded, never the estimate", () => {
    let advance = 7;
    let loaded = false;
    const ctx = { font: "", measureText: () => ({ width: advance * 10 }) };
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    Object.defineProperty(document, "fonts", { configurable: true, value: { check: () => loaded } });
    try {
      // No canvas: the 0.6em estimate, not kept.
      expect(terminalCellWidth(20)).toBe(12);
      canvas.mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
      // A fallback face is measured, used, but not kept.
      expect(terminalCellWidth(20)).toBe(7);
      advance = 9;
      loaded = true;
      expect(terminalCellWidth(20)).toBe(9);
      // Once loaded, the measurement is kept.
      advance = 11;
      expect(terminalCellWidth(20)).toBe(9);
    } finally {
      canvas.mockRestore();
      delete (document as { fonts?: unknown }).fonts;
    }
  });

  it("tints xterm's own scrollbar from the border tokens", () => {
    const root = document.documentElement;
    root.style.setProperty("--color-octo-border", "#c9ba95");
    root.style.setProperty("--color-octo-border-strong", "#8a7a5c");
    const theme = getXtermTheme();
    expect(theme.scrollbarSliderBackground).toBe("#c9ba95");
    expect(theme.scrollbarSliderHoverBackground).toBe("#8a7a5c");
    expect(theme.scrollbarSliderActiveBackground).toBe("#8a7a5c");
  });
});
