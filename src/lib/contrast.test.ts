import { describe, it, expect } from "vitest";
import {
  hexToRgb,
  rgba,
  luminance,
  contrastRatio,
  composite,
  solveMatchWashAlpha,
  isDarkBackground,
  isHexColor,
  MATCH_WASH_TARGET,
  solveTintAlpha,
  DIFF_TINT_TARGET,
  WORD_DIFF_ADD_ALPHA,
  WORD_DIFF_DEL_ALPHA,
  solveMarkInk,
  mixHex,
  rgbToHex,
} from "./contrast";
import { stateInks, terminalGroundInks, tokens, vellumInks } from "./tokens";
import { SYNTAX_KINDS } from "./syntaxPalette";
import { OTHER_GROUND_INK_TARGET, minimumContrastFor, otherGroundPalette } from "./xtermTheme";
import themeRs from "../../src-tauri/src/theme.rs?raw";

/** Every built-in theme, mirroring src-tauri/src/theme.rs · builtin_themes().
 *  Kept here so the search-match guarantee is asserted against the real
 *  palettes rather than against invented colours. */
const THEMES = [
  { name: "atelier", bg: "#0c0a08", accent: "#d4a574", text: "#f4ecdb", muted: "#8c7f6c" },
  { name: "vellum", bg: "#f2efe9", accent: "#91522c", text: "#2a201a", muted: "#6f5f4a" },
  { name: "mossbank", bg: "#0a120c", accent: "#c89669", text: "#e8e5da", muted: "#7f8f84" },
  { name: "porcelain-indigo", bg: "#0a0e1c", accent: "#d4a5b8", text: "#e8e8ee", muted: "#858a9f" },
  { name: "ember", bg: "#100806", accent: "#d4805c", text: "#f0e0d0", muted: "#937f6c" },
  { name: "dark", bg: "#0a0a0b", accent: "#a78bfa", text: "#e4e4e7", muted: "#7f7f8c" },
  { name: "midnight", bg: "#0d1117", accent: "#58a6ff", text: "#c9d1d9", muted: "#7e8996" },
  { name: "solarized-dark", bg: "#002b36", accent: "#268bd2", text: "#839496", muted: "#586e75" },
];

describe("hexToRgb", () => {
  it("parses with and without the leading hash", () => {
    expect(hexToRgb("#d4a574")).toEqual([212, 165, 116]);
    expect(hexToRgb("d4a574")).toEqual([212, 165, 116]);
  });

  it("expands the 3-digit form, which a hand-written theme.json may well use", () => {
    expect(hexToRgb("#fff")).toEqual([255, 255, 255]);
    expect(hexToRgb("#000")).toEqual([0, 0, 0]);
    expect(hexToRgb("#abc")).toEqual([170, 187, 204]);
    // Must agree with the long form it's shorthand for.
    expect(hexToRgb("#abc")).toEqual(hexToRgb("#aabbcc"));
  });

  it("returns null for malformed input rather than NaN channels", () => {
    for (const bad of ["", "#ffff", "#12345", "#gggggg", "rgb(1,2,3)", "white"]) {
      expect(hexToRgb(bad)).toBeNull();
    }
  });
});

describe("rgba", () => {
  it("expands a hex triplet to an rgba() string", () => {
    expect(rgba("#d4a574", 0.235)).toBe("rgba(212, 165, 116, 0.235)");
  });

  it("passes malformed input through so a bad token degrades to itself", () => {
    expect(rgba("not-a-color", 0.5)).toBe("not-a-color");
  });
});

describe("luminance / contrastRatio", () => {
  it("anchors on the WCAG extremes", () => {
    expect(luminance([0, 0, 0])).toBeCloseTo(0, 5);
    expect(luminance([255, 255, 255])).toBeCloseTo(1, 5);
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 2);
  });

  it("is symmetric and never below 1", () => {
    const a: [number, number, number] = [212, 165, 116];
    const b: [number, number, number] = [12, 10, 8];
    expect(contrastRatio(a, b)).toBeCloseTo(contrastRatio(b, a), 10);
    expect(contrastRatio(a, a)).toBeCloseTo(1, 10);
  });
});

describe("composite", () => {
  it("returns the backdrop at alpha 0 and the source at alpha 1", () => {
    const fg: [number, number, number] = [212, 165, 116];
    const bg: [number, number, number] = [12, 10, 8];
    expect(composite(fg, 0, bg)).toEqual(bg);
    expect(composite(fg, 1, bg)).toEqual(fg);
  });
});

describe("solveMatchWashAlpha", () => {
  it("clears the contrast target on every built-in theme", () => {
    for (const t of THEMES) {
      const alpha = solveMatchWashAlpha(t.accent, t.bg);
      const wash = composite(hexToRgb(t.accent)!, alpha, hexToRgb(t.bg)!);
      expect(
        contrastRatio(wash, hexToRgb(t.bg)!),
        `${t.name} wash must be visible against its own background`,
      ).toBeGreaterThanOrEqual(MATCH_WASH_TARGET);
    }
  });

  it("is the SMALLEST alpha that clears it, so the wash costs the text as little as possible", () => {
    for (const t of THEMES) {
      const alpha = solveMatchWashAlpha(t.accent, t.bg);
      const weaker = composite(hexToRgb(t.accent)!, alpha - 0.005, hexToRgb(t.bg)!);
      expect(
        contrastRatio(weaker, hexToRgb(t.bg)!),
        `${t.name} should not be able to use a weaker wash`,
      ).toBeLessThan(MATCH_WASH_TARGET);
    }
  });

  it("adapts per theme — this is the bug a single hardcoded alpha caused", () => {
    // The old highlight used one fixed value for every palette. Atelier's
    // near-black onyx needs far less accent than vellum's cream to register.
    const atelier = solveMatchWashAlpha("#d4a574", "#0c0a08");
    const vellum = solveMatchWashAlpha("#91522c", "#f2efe9");
    expect(atelier).toBeCloseTo(0.235, 3);
    expect(vellum).toBeCloseTo(0.29, 3);
    expect(vellum).toBeGreaterThan(atelier);
  });

  it("keeps body text comfortably legible on top of the wash", () => {
    // A wash compresses whatever sits on it. Body text must still clear AA,
    // except on solarized-dark whose own text is only 4.75:1 to begin with.
    for (const t of THEMES) {
      const alpha = solveMatchWashAlpha(t.accent, t.bg);
      const wash = composite(hexToRgb(t.accent)!, alpha, hexToRgb(t.bg)!);
      const onWash = contrastRatio(hexToRgb(t.text)!, wash);
      const onPlain = contrastRatio(hexToRgb(t.text)!, hexToRgb(t.bg)!);
      // Never lose more than 40% of the theme's own baseline.
      expect(onWash / onPlain, `${t.name} text retention`).toBeGreaterThan(0.6);
      if (t.name !== "solarized-dark") {
        expect(onWash, `${t.name} text on wash`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("shows why the ink is forced: dim tokens would fail AA on the wash", () => {
    // Justifies --octo-match-ink. Comments are deliberately low-contrast, so a
    // match landing in one would end up harder to read than before searching.
    //
    // The floor here is AA (4.5), not an absolute number: vellum's corrected
    // text_muted is legible enough (5.23:1) that it survives the wash at
    // 3.48:1 — still a failure, but nowhere near the sub-3 the dark palettes
    // land at. What holds across every theme is that the wash pushes a comment
    // *under* AA, which is the whole argument for repainting the foreground.
    for (const t of THEMES) {
      const alpha = solveMatchWashAlpha(t.accent, t.bg);
      const wash = composite(hexToRgb(t.accent)!, alpha, hexToRgb(t.bg)!);
      expect(
        contrastRatio(hexToRgb(t.muted)!, wash),
        `${t.name} comment colour is expected to fail AA on the wash`,
      ).toBeLessThan(4.5);
    }
  });

  it("costs whatever sits on it a consistent ~34% of its contrast", () => {
    // The figure quoted throughout contrast.ts and themeStore.ts. It falls out
    // of solving for a fixed step rather than a fixed alpha, so it holds
    // regardless of how light or dark the palette is — which is precisely why
    // MATCH_WASH_TARGET can be one number for all themes.
    for (const t of THEMES) {
      const alpha = solveMatchWashAlpha(t.accent, t.bg);
      const wash = composite(hexToRgb(t.accent)!, alpha, hexToRgb(t.bg)!);
      const retention =
        contrastRatio(hexToRgb(t.muted)!, wash) / contrastRatio(hexToRgb(t.muted)!, hexToRgb(t.bg)!);
      expect(retention, `${t.name} wash cost`).toBeGreaterThan(0.63);
      expect(retention, `${t.name} wash cost`).toBeLessThan(0.69);
    }
  });

  it("falls back to the atelier alpha for unparseable colours", () => {
    expect(solveMatchWashAlpha("nope", "#0c0a08")).toBeCloseTo(0.235, 3);
    expect(solveMatchWashAlpha("#d4a574", "nope")).toBeCloseTo(0.235, 3);
  });

  it("caps out when the accent is indistinguishable from the background", () => {
    expect(solveMatchWashAlpha("#0c0a08", "#0c0a08")).toBeCloseTo(0.6, 3);
  });
});

describe("current-match ink", () => {
  it("stays legible on the solid accent fill in every theme", () => {
    // The current match is the theme background inked onto the solid accent.
    for (const t of THEMES) {
      const r = contrastRatio(hexToRgb(t.bg)!, hexToRgb(t.accent)!);
      // solarized-dark's accent is only 4.08:1 against its own background, so
      // it inherits its palette's ceiling; everything else clears AA.
      const floor = t.name === "solarized-dark" ? 4 : 4.5;
      expect(r, `${t.name} current-match ink`).toBeGreaterThanOrEqual(floor);
    }
  });
});

describe("isDarkBackground", () => {
  it("classifies vellum as light and every other built-in as dark", () => {
    for (const t of THEMES) {
      expect(isDarkBackground(t.bg), t.name).toBe(t.name !== "vellum");
    }
  });

  it("calls mid-greys light, where a luminance midpoint would not", () => {
    // Luminance isn't perceptually linear: `luminance < 0.5` only flips around
    // #bcbcbc, so it labels these greys dark and would put a white caret on
    // them. Deciding by which extreme they contrast with better is correct.
    for (const grey of ["#808080", "#999999", "#b0b0b0", "#cccccc"]) {
      expect(isDarkBackground(grey), grey).toBe(false);
    }
    for (const grey of ["#000000", "#333333", "#555555"]) {
      expect(isDarkBackground(grey), grey).toBe(true);
    }
  });

  it("classifies a short-hex white background as light", () => {
    // The theme.json scenario: `"bg": "#fff"` is valid CSS, so the editor really
    // is white and must not get CodeMirror's dark defaults.
    expect(isDarkBackground("#fff")).toBe(false);
    expect(isDarkBackground("#000")).toBe(true);
  });

  it("assumes dark when the colour can't be parsed", () => {
    // Only reachable for a genuinely unusable value (a named colour, say), where
    // there is nothing to measure — dark is the safer guess for a code editor.
    expect(isDarkBackground("")).toBe(true);
    expect(isDarkBackground("white")).toBe(true);
  });
});

describe("solveMarkInk", () => {
  it("keeps a colour that already clears the target, as #rrggbb", () => {
    expect(solveMarkInk("#d8c9a8", "#f4ecdb", "#14110d")).toBe("#d8c9a8");
    expect(solveMarkInk("#abc", "#fff", "#000")).toBe("#aabbcc");
  });

  it("mixes a pale colour toward the text until it clears 3:1 on a light ground", () => {
    const ink = solveMarkInk("#a8a8a8", "#2a201a", "#faf6ec")!;
    expect(contrastRatio(hexToRgb(ink)!, hexToRgb("#faf6ec")!)).toBeGreaterThanOrEqual(3);
    // Still a mix, not the text itself.
    expect(ink).not.toBe("#2a201a");
  });

  it("is null for an unparseable colour", () => {
    expect(solveMarkInk("var(--x)", "#000", "#fff")).toBeNull();
  });
});

describe("isHexColor", () => {
  it("accepts the 3- and 6-digit forms only", () => {
    expect(isHexColor("#d4a574")).toBe(true);
    expect(isHexColor("d4a574")).toBe(true);
    expect(isHexColor("#fff")).toBe(true);
    // The shapes that would otherwise slip through `rgba`'s pass-through and
    // become an OPAQUE match wash painted over the code.
    for (const bad of ["#ffff", "red", "rgb(1,2,3)", "", "#gggggg"]) {
      expect(isHexColor(bad), bad).toBe(false);
    }
  });
});

describe("solveTintAlpha", () => {
  it("returns the smallest alpha clearing the target, and null for junk input", () => {
    const bg = "#0c0a08";
    const alpha = solveTintAlpha("#8fc9a8", bg, DIFF_TINT_TARGET);
    expect(alpha).not.toBeNull();
    const tint = composite(hexToRgb("#8fc9a8")!, alpha!, hexToRgb(bg)!);
    expect(contrastRatio(tint, hexToRgb(bg)!)).toBeGreaterThanOrEqual(DIFF_TINT_TARGET);

    const weaker = composite(hexToRgb("#8fc9a8")!, alpha! - 0.005, hexToRgb(bg)!);
    expect(contrastRatio(weaker, hexToRgb(bg)!)).toBeLessThan(DIFF_TINT_TARGET);

    // Callers derive an rgba() from the result, so an unparseable colour must
    // report failure rather than yield rgba(NaN, …).
    expect(solveTintAlpha("not-a-color", bg, DIFF_TINT_TARGET)).toBeNull();
    expect(solveTintAlpha("#8fc9a8", "chartreuse", DIFF_TINT_TARGET)).toBeNull();
  });

  it("holds one perceptual step for diff rows across every theme", () => {
    // The bug this replaces: diffLineStyle.ts returned a flat 8% verdigris and
    // 8% rouge, tuned against atelier's onyx, for EVERY theme.
    for (const t of THEMES) {
      const alpha = solveTintAlpha(t.accent, t.bg, DIFF_TINT_TARGET);
      const tint = composite(hexToRgb(t.accent)!, alpha!, hexToRgb(t.bg)!);
      expect(
        contrastRatio(tint, hexToRgb(t.bg)!),
        `${t.name} diff tint must register against its own background`,
      ).toBeGreaterThanOrEqual(DIFF_TINT_TARGET);
    }
  });

  it("needs a different alpha on cream than on onyx — the reason it is solved", () => {
    // Atelier's addition tint is unchanged at 8%; vellum's deletion tint lands
    // lower, because a dark red over cream reaches the same step sooner.
    expect(solveTintAlpha("#8fc9a8", "#0c0a08", DIFF_TINT_TARGET)).toBeCloseTo(0.08, 3);
    expect(solveTintAlpha("#b33024", "#f2efe9", DIFF_TINT_TARGET)).toBeCloseTo(0.075, 3);
  });

  it("sits far below the search-match target, since a diff row is a field not a hit", () => {
    expect(DIFF_TINT_TARGET).toBeLessThan(MATCH_WASH_TARGET);
  });
});

describe("the ink button and the terminal's other ground (Atelier, refined, #1352)", () => {
  // Both are the theme's text on its background, reversed: the label of the
  // everyday primary is `bg` on a `text` ground (themeStore.deriveRefinedTokens),
  // and so is the other ground's ink. Held to AA in every theme, Solarized
  // included (4.75:1): this pair is its strongest, unlike its muted inks.
  it("clears 4.5:1 in all eight built-in themes", () => {
    for (const t of THEMES) {
      const ratio = contrastRatio(hexToRgb(t.bg)!, hexToRgb(t.text)!);
      expect(ratio, `${t.name} ink button`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("is the strongest pair the theme has, so the button reads before its neighbours", () => {
    for (const t of THEMES) {
      const ink = contrastRatio(hexToRgb(t.bg)!, hexToRgb(t.text)!);
      const brass = contrastRatio(hexToRgb(t.bg)!, hexToRgb(t.accent)!);
      expect(ink, t.name).toBeGreaterThan(brass);
    }
  });
});

describe("mixHex", () => {
  it("walks from one colour to the other", () => {
    expect(mixHex("#000000", "#ffffff", 0)).toBe("#000000");
    expect(mixHex("#000000", "#ffffff", 1)).toBe("#ffffff");
    expect(mixHex("#c9ba95", "#faf6ec", 0.5)).toBe("#e2d8c1");
    expect(mixHex("#fff", "#000", 0.5)).toBe("#808080");
  });

  it("refuses what it can't read instead of writing a broken colour", () => {
    expect(mixHex("tomato", "#000000", 0.5)).toBeNull();
    expect(rgbToHex([300, -4, 15.6])).toBe("#ff0010");
  });
});

describe("atelier syntax inks", () => {
  it("clear AA on every Onyx surface", () => {
    const surfaces = [tokens.onyx, tokens.panel, tokens.panel2];
    for (const [label, ink] of Object.entries({
      stateBlue: tokens.stateBlue,
      statePurple: tokens.statePurple,
      verdigris: tokens.verdigris,
      warning: tokens.warning,
    })) {
      const worst = Math.min(...surfaces.map((s) => contrastRatio(hexToRgb(ink)!, hexToRgb(s)!)));
      expect(worst, `atelier ${label} (${ink})`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// The Vellum palette the app renders with (mirrors theme.rs's palette;
// see the "vellum, the light theme" gate below).
const VELLUM = {
  bg: "#f2efe9",
  panel: "#ffffff",
  panel2: "#eae7e1",
  borderStrong: "#8a7a5f",
  inks: {
    text: "#2a201a",
    textDim: "#6d5e4b",
    textMuted: "#6f5f4a",
    accent: "#91522c",
    accentDim: "#6d3710",
    success: "#246f47",
    warning: "#7f5300",
    danger: "#b33024",
  },
};

describe("word-diff spans", () => {
  // A changed word sits on its fill (WORD_DIFF_*_ALPHA), over the row's tint
  // (solved to DIFF_TINT_TARGET), over the ground — the stack themeStore and
  // styles.css build.
  const GROUNDS = [
    { name: "atelier", bg: tokens.onyx, add: tokens.verdigris, del: tokens.rouge, text: tokens.ivory },
    { name: "vellum", bg: VELLUM.bg, add: vellumInks.verdigris, del: VELLUM.inks.danger, text: VELLUM.inks.text },
  ];
  const fillOf = (bg: string, ink: string, alpha: number) => {
    const row = composite(hexToRgb(ink)!, solveTintAlpha(ink, bg, DIFF_TINT_TARGET)!, hexToRgb(bg)!);
    return composite(hexToRgb(ink)!, alpha, row);
  };

  it("keep their text ink at AA on the added and the deleted fill, in both themes", () => {
    for (const g of GROUNDS) {
      const add = fillOf(g.bg, g.add, WORD_DIFF_ADD_ALPHA);
      const del = fillOf(g.bg, g.del, WORD_DIFF_DEL_ALPHA);
      expect(contrastRatio(hexToRgb(g.text)!, add), `${g.name} text on .wd-add`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hexToRgb(g.text)!, del), `${g.name} text on .wd-del`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("shows why they own their ink: a string (tok-str, verdigris) on Vellum's added fill fails AA", () => {
    const add = fillOf(VELLUM.bg, vellumInks.verdigris, WORD_DIFF_ADD_ALPHA);
    expect(contrastRatio(hexToRgb(vellumInks.verdigris)!, add)).toBeLessThan(4.5);
  });

  it("styles.css paints .wd-add and .wd-del in the text ink, after the .tok-* rules", async () => {
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    const css: string = fs.readFileSync("src/styles.css", "utf8");
    for (const cls of ["wd-add", "wd-del"]) {
      const rule = css.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`));
      expect(rule?.[1], `.${cls}`).toMatch(/(^|;)\s*color:\s*var\(--color-octo-ivory\)/);
      // Same specificity as `.tok-str`, so it only wins by coming later.
      expect(css.indexOf(`.${cls} {`)).toBeGreaterThan(css.lastIndexOf(".tok-"));
    }
  });
});

describe("vellum, the light theme", () => {
  // The frontend mirror of theme.rs's `vellum_clears_wcag_aa_on_every_surface`.
  // Kept on both sides on purpose: the Rust gate guards the palette source, and
  // this one guards the values the app actually renders with.

  const worst = (ink: string) =>
    Math.min(
      ...[VELLUM.bg, VELLUM.panel, VELLUM.panel2].map((s) =>
        contrastRatio(hexToRgb(ink)!, hexToRgb(s)!),
      ),
    );

  it("clears AA for every ink on its worst surface", () => {
    // panel_2 is the hover/popover ground. Checking only `bg` is exactly the
    // trap that produced the original palette, where text_muted read 2.70:1 on
    // the canvas and 2.39:1 on hover.
    for (const [label, ink] of Object.entries(VELLUM.inks)) {
      expect(worst(ink), `vellum ${label} (${ink})`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("clears AA for every syntax ink the editor uses", () => {
    // Types, constants, functions and annotations are inked with these
    // (lib/syntaxPalette.ts). Checked on every surface, not just the editor
    // ground: the same tokens paint the Review diff and the rest of the app.
    for (const [label, ink] of Object.entries(vellumInks)) {
      expect(worst(ink), `vellum ${label} (${ink})`).toBeGreaterThanOrEqual(4.5);
    }
    // verdigris and warning are ThemeConfig inks; the mirror must not drift
    // from the palette this table is checked against.
    expect(vellumInks.verdigris).toBe(VELLUM.inks.success);
    expect(vellumInks.warning).toBe(VELLUM.inks.warning);
  });

  it("gives keywords, types, functions, constants and annotations five different inks", () => {
    const kinds = ["keyword", "type", "function", "constant", "meta"] as const;
    const vellumHex: Record<string, string> = { ...vellumInks, brass: VELLUM.inks.accent };
    const inks = kinds.map((k) => vellumHex[SYNTAX_KINDS[k].ink]);
    expect(new Set(inks).size).toBe(kinds.length);
  });

  it("clears 3:1 for interactive boundaries (WCAG 1.4.11)", () => {
    expect(worst(VELLUM.borderStrong)).toBeGreaterThanOrEqual(3);
    // The focus ring reuses the accent, so it inherits the AA guarantee above.
    expect(worst(VELLUM.inks.accent)).toBeGreaterThanOrEqual(3);
  });

  it("is a light theme by the same test CodeMirror uses", () => {
    expect(isDarkBackground(VELLUM.bg)).toBe(false);
    expect(isDarkBackground(VELLUM.panel2)).toBe(false);
  });

  it("avoids the #000-on-#fff halation extreme", () => {
    const ink = contrastRatio(hexToRgb(VELLUM.inks.text)!, hexToRgb(VELLUM.bg)!);
    expect(ink).toBeGreaterThanOrEqual(10);
    expect(ink).toBeLessThanOrEqual(16);
    // The card is paper-white since the surface ladder (owner, 2026-12-01),
    // so the guard is on the ink: off-black even on the lightest surface.
    const onCard = contrastRatio(hexToRgb(VELLUM.inks.text)!, hexToRgb(VELLUM.panel)!);
    expect(onCard).toBeLessThanOrEqual(16);
  });

  it("inverts accent_dim: on cream, emphasis is DARKER than the accent", () => {
    // On onyx, accent_dim is the brighter sibling. Carrying that direction into
    // a light theme is what left the shipped #b07952 at 2.65:1.
    expect(worst(VELLUM.inks.accentDim)).toBeGreaterThan(worst(VELLUM.inks.accent));
    expect(luminance(hexToRgb(VELLUM.inks.accentDim)!)).toBeLessThan(
      luminance(hexToRgb(VELLUM.inks.accent)!),
    );
  });
});

describe("the terminal's ANSI inks on both grounds (Atelier, refined, #1352, spec §3.11)", () => {
  // Every built-in theme, read from theme.rs itself, all fifteen fields.
  const camel = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  const themes = [...themeRs.matchAll(/^\s*name: "([a-z-]+)"\.into\(\),/gm)].map((m) => {
    const start = themeRs.indexOf(`name: "${m[1]}".into(),`);
    const block = themeRs.slice(start, themeRs.indexOf("},", start));
    const t: Record<string, string> = { name: m[1] };
    for (const f of block.matchAll(/^\s*([a-z_0-9]+): "(#[0-9a-fA-F]{6})"\.into\(\),/gm)) t[camel(f[1])] = f[2];
    return t;
  });
  // theme.rs's own exemption: Solarized's palette can't clear AA by design.
  // Read from theme.rs, so the exemption here is never wider than there.
  const NOT_AA_CAPABLE = JSON.parse(
    themeRs.match(/const NOT_AA_CAPABLE: \[&str; \d+\] = (\[[^\]]*\]);/)![1],
  ) as string[];
  const ratio = (a: string, b: string) => contrastRatio(hexToRgb(a)!, hexToRgb(b)!);
  const ANSI = ["red", "green", "yellow", "blue", "magenta", "dim", "faint"] as const;

  it("reads all eight built-in themes", () => {
    expect(themes.map((t) => t.name)).toEqual([
      "atelier", "vellum", "mossbank", "porcelain-indigo", "ember", "dark", "midnight", "solarized-dark",
    ]);
  });

  /** What getXtermTheme("theme") paints: the theme's own inks on
   *  terminal_bg, the state hues for its side (themeStore.stateInks), the
   *  accent as the cursor and panel_2 under a selection. */
  const themeGround = (t: Record<string, string>) => {
    const st = stateInks(isDarkBackground(t.terminalBg));
    return {
      ansi: {
        foreground: t.text, red: t.danger, green: t.success, yellow: t.warning,
        blue: st.stateBlue, magenta: st.statePurple, white: t.textDim, brightBlack: t.textMuted,
      },
      cursor: t.accent,
      selection: t.panel2,
    };
  };

  it("exempts exactly the themes theme.rs exempts: Solarized Dark", () => {
    expect(NOT_AA_CAPABLE).toEqual(["solarized-dark"]);
  });

  it("on the theme's own ground: every ANSI ink and the text on a selection clear 4.5:1, the cursor 3:1", () => {
    for (const t of themes) {
      if (NOT_AA_CAPABLE.includes(t.name)) continue;
      const g = themeGround(t);
      for (const [k, ink] of Object.entries(g.ansi)) {
        expect(ratio(ink, t.terminalBg), `${t.name} ${k} on its own ground`).toBeGreaterThanOrEqual(4.5);
      }
      expect(ratio(g.cursor, t.terminalBg), `${t.name} cursor on its own ground`).toBeGreaterThanOrEqual(3);
      expect(ratio(t.text, g.selection), `${t.name} text on a selection`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("on its own ground Solarized keeps its own inks, under AA as theme.rs allows: its text_muted is 2.79:1", () => {
    // The theme ground paints the theme as it is; nothing is solved there.
    // What Solarized does hold: its text pair, and 3:1 for the cursor and
    // the text on a selection.
    const sol = themes.find((t) => t.name === "solarized-dark")!;
    const g = themeGround(sol);
    expect(ratio(sol.text, sol.terminalBg)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(g.cursor, sol.terminalBg)).toBeGreaterThanOrEqual(3);
    expect(ratio(sol.text, g.selection)).toBeGreaterThanOrEqual(3);
    const lowest = Math.min(...Object.values(g.ansi).map((ink) => ratio(ink, sol.terminalBg)));
    expect(lowest).toBe(ratio(sol.textMuted, sol.terminalBg));
    expect(lowest).toBeCloseTo(2.79, 2);
  });

  it("on the other ground: every ANSI ink and the text on a selection clear the target (4.5:1, Solarized 3:1), the cursor 3:1", () => {
    for (const t of themes) {
      const p = otherGroundPalette(t.text, t.bg);
      expect(p.background, t.name).toBe(t.text);
      expect(p.foreground, t.name).toBe(t.bg);
      // The text pair is the theme's strongest, Solarized's included (4.75:1).
      expect(ratio(p.foreground, p.background), `${t.name} foreground`).toBeGreaterThanOrEqual(4.5);
      expect(p.target, t.name).toBe(NOT_AA_CAPABLE.includes(t.name) ? 3 : OTHER_GROUND_INK_TARGET);
      for (const k of ANSI) {
        expect(ratio(p[k], p.background), `${t.name} ${k} on the other ground`).toBeGreaterThanOrEqual(p.target);
      }
      expect(ratio(p.cursor, p.background), `${t.name} cursor`).toBeGreaterThanOrEqual(3);
      // The selection is a wash of the ink over the ground; the text on it
      // clears the same target as the ANSI inks.
      expect(ratio(p.foreground, p.selection), `${t.name} text on a selection`).toBeGreaterThanOrEqual(p.target);
    }
  });

  it("starts from the opposite ground's solved set, and moves an ink only as far as it must", () => {
    const byName = (n: string) => themes.find((t) => t.name === n)!;
    // Atelier's ivory is close to Vellum's own ground: Vellum's inks already
    // clear AA there, so they are used as they are.
    const atelier = byName("atelier");
    const onIvory = otherGroundPalette(atelier.text, atelier.bg);
    for (const k of ANSI) expect(onIvory[k], k).toBe(terminalGroundInks.light[k]);
    // Vellum's other ground is dark: the Onyx set, lifted where it must be.
    const vellum = byName("vellum");
    const onUmber = otherGroundPalette(vellum.text, vellum.bg);
    expect(onUmber.red).toBe(terminalGroundInks.dark.red);
    expect(ratio(terminalGroundInks.dark.faint, vellum.text)).toBeLessThan(4.5);
    expect(onUmber.faint).not.toBe(terminalGroundInks.dark.faint);
    // Midnight's grey text is darker: an ink that fails there is darkened,
    // but no further than the step that clears AA; one that clears it stays.
    const midnight = byName("midnight");
    const onGrey = otherGroundPalette(midnight.text, midnight.bg);
    let moved = 0;
    for (const k of ANSI) {
      const base = terminalGroundInks.light[k];
      if (ratio(base, midnight.text) >= 4.5) {
        expect(onGrey[k], k).toBe(base);
      } else {
        moved++;
        expect(onGrey[k], k).not.toBe(base);
        expect(ratio(onGrey[k], midnight.text), k).toBeLessThan(5.2);
      }
    }
    expect(moved).toBeGreaterThanOrEqual(4);
  });

  it("keeps the five hues apart on the other ground in every theme", () => {
    for (const t of themes) {
      const p = otherGroundPalette(t.text, t.bg);
      const hues = [p.red, p.green, p.yellow, p.blue, p.magenta];
      expect(new Set(hues).size, t.name).toBe(5);
      // None collapses into the ink itself.
      for (const h of hues) expect(h, t.name).not.toBe(p.foreground);
    }
  });

  it("xterm's minimum contrast leaves our own inks alone, and lifts only what a program brings", () => {
    // minimumContrastRatio (terminal polish) is the contrast every ink of
    // ours already clears on its ground: xterm never recolours them.
    for (const t of themes) {
      const min = minimumContrastFor(t.text, t.terminalBg);
      expect(min, t.name).toBe(NOT_AA_CAPABLE.includes(t.name) ? 3 : 4.5);
      for (const [k, ink] of Object.entries(themeGround(t).ansi)) {
        // Solarized's text_muted (2.79:1) is the one exception: xterm lifts
        // it to 3:1, a step toward legibility in a theme exempt from AA.
        if (NOT_AA_CAPABLE.includes(t.name) && ink === t.textMuted) continue;
        expect(ratio(ink, t.terminalBg), `${t.name} ${k}`).toBeGreaterThanOrEqual(min);
      }
      // On the other ground it is the target the ink set was solved to.
      const p = otherGroundPalette(t.text, t.bg);
      expect(minimumContrastFor(p.foreground, p.background), t.name).toBe(p.target);
      for (const k of ANSI) expect(ratio(p[k], p.background), `${t.name} ${k}`).toBeGreaterThanOrEqual(p.target);
    }
  });

  it("bold brightens only toward contrast, on both grounds, in every theme", () => {
    // drawBoldTextInBrightColors is on: bold ANSI 0–7 draws in 8–15. In our
    // palette a bright slot is its colour except white and black, so bold
    // moves only those two, and only toward more contrast.
    for (const t of themes) {
      const g = themeGround(t);
      // Theme ground: white is text_dim, bright white the text; black the
      // ground itself, bright black text_muted.
      expect(ratio(t.text, t.terminalBg), t.name).toBeGreaterThan(ratio(g.ansi.white, t.terminalBg));
      expect(ratio(t.textMuted, t.terminalBg), t.name).toBeGreaterThan(1);
      const p = otherGroundPalette(t.text, t.bg);
      expect(ratio(p.foreground, p.background), t.name).toBeGreaterThan(ratio(p.dim, p.background));
      expect(ratio(p.faint, p.background), t.name).toBeGreaterThan(1);
    }
  });

  it("solves Solarized, the one theme exempt from AA, to 3:1 so its hues survive", () => {
    const sol = themes.find((t) => t.name === "solarized-dark")!;
    const p = otherGroundPalette(sol.text, sol.bg);
    expect(p.target).toBe(3);
    // At 4.5:1 every hue would have to sit within a step of the ink.
    for (const k of ANSI) expect(ratio(p[k], p.background), k).toBeLessThan(ratio(p.foreground, p.background));
  });
});

describe("the composer popovers' active-row edge (#1352)", () => {
  // Each built-in theme's accent and panel (src-tauri/src/theme.rs): the
  // edge is drawn in the accent on the panel ground, with no fill under it.
  const PANELS: Record<string, string> = {
    atelier: "#14110d",
    vellum: "#ffffff",
    mossbank: "#121b14",
    "porcelain-indigo": "#121830",
    ember: "#1a0e0a",
    dark: "#101013",
    midnight: "#161b22",
    "solarized-dark": "#073642",
  };
  it("keeps 3:1 against the panel in every built-in theme", () => {
    for (const t of THEMES) {
      expect(contrastRatio(hexToRgb(t.accent)!, hexToRgb(PANELS[t.name])!), t.name).toBeGreaterThanOrEqual(3);
    }
  });
});
