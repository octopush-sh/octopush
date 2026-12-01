import { describe, it, expect, vi } from "vitest";
import type { ThemeConfig } from "../lib/types";
import themeRs from "../../src-tauri/src/theme.rs?raw";
import indexHtml from "../../index.html?raw";
import { tokens } from "../lib/tokens";
import { composite, contrastRatio, hexToRgb, isDarkBackground, luminance } from "../lib/contrast";

vi.mock("../lib/ipc", () => ({
  ipc: {
    getTheme: vi.fn(),
    setTheme: vi.fn(() => Promise.resolve()),
    listThemes: vi.fn(() => Promise.resolve([])),
    broadcastTheme: vi.fn(() => Promise.resolve()),
  },
}));

const { useThemeStore, deriveSurfaceLadder, ladderMirror, hairlineSoft, CARD_EDGE_STEP } = await import("./themeStore");

/** The surface ladder (owner, 2026-12-01): chrome, the Companion, the well, a
 *  card's head and the card, in all eight built-in themes read from theme.rs. */

function builtinThemes(): ThemeConfig[] {
  const camel = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  return [...themeRs.matchAll(/^\s*name: "([a-z-]+)"\.into\(\),/gm)].map((m) => {
    const start = themeRs.indexOf(`name: "${m[1]}".into(),`);
    const block = themeRs.slice(start, themeRs.indexOf("},", start));
    const t: Record<string, string> = { name: m[1] };
    for (const f of block.matchAll(/^\s*([a-z_0-9]+): "(#[0-9a-fA-F]{6})"\.into\(\),/gm)) t[camel(f[1])] = f[2];
    return t as unknown as ThemeConfig;
  });
}

const THEMES = builtinThemes();
// theme.rs's own exemption: Solarized's text ramp can't clear AA by design.
const NOT_AA_CAPABLE = JSON.parse(
  themeRs.match(/const NOT_AA_CAPABLE: \[&str; \d+\] = (\[[^\]]*\]);/)![1],
) as string[];

const rgb = (hex: string) => hexToRgb(hex)!;
const ratio = (a: string, b: string) => contrastRatio(rgb(a), rgb(b));
/** CIE L* (0–100) from WCAG relative luminance. */
const lstar = (hex: string) => {
  const y = luminance(rgb(hex));
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (y * 24389) / 27;
};
const steps = (t: ThemeConfig) => {
  const l = deriveSurfaceLadder(t);
  return {
    chrome: l["--color-octo-chrome"],
    companion: l["--color-octo-companion"],
    well: l["--color-octo-well"],
    head: l["--color-octo-card-head"],
    card: l["--color-octo-card"],
  };
};

/** The quietest step in the owner's reference (its well to its card head) is
 *  0.74 L*; every neighbouring step of ours is at least that perceptible,
 *  the Companion's two included. */
const MIN_STEP_L = 0.7;
/** And none is loud: the largest, a dark theme's head-to-card, stays under 6
 *  (the reference's own largest, chrome to well, is 3.2 on paper). */
const MAX_STEP_L = 6;

describe("the surface ladder (owner, 2026-12-01)", () => {
  it("reads all eight built-in themes", () => {
    expect(THEMES.map((t) => t.name)).toEqual([
      "atelier", "vellum", "mossbank", "porcelain-indigo", "ember", "dark", "midnight", "solarized-dark",
    ]);
  });

  it("pins every theme's steps, so the formula only changes on purpose", () => {
    // The table in design-system.md §1.3 and the spec's §2.4.
    const want: Record<string, [string, string, string, string, string]> = {
      //                  chrome     companion  well       card-head  card
      atelier: ["#0c0a08", "#080706", "#040303", "#0a0907", "#14110d"],
      vellum: ["#f2efe9", "#f6f4f0", "#faf9f6", "#fcfbfa", "#ffffff"],
      mossbank: ["#0a120c", "#060e08", "#020904", "#08100a", "#121b14"],
      "porcelain-indigo": ["#0a0e1c", "#060912", "#020408", "#080c18", "#121830"],
      ember: ["#100806", "#0b0504", "#060202", "#0e0705", "#1a0e0a"],
      dark: ["#0a0a0b", "#070707", "#040403", "#090909", "#101013"],
      midnight: ["#0d1117", "#090c12", "#04070c", "#0b0f15", "#161b22"],
      "solarized-dark": ["#002b36", "#002630", "#00202a", "#032934", "#073642"],
    };
    for (const t of THEMES) {
      const s = steps(t);
      expect([s.chrome, s.companion, s.well, s.head, s.card], t.name).toEqual(want[t.name]);
    }
  });

  it("anchors on the palette: the chrome is bg and the card is panel", () => {
    for (const t of THEMES) {
      const s = steps(t);
      expect(s.chrome, t.name).toBe(t.bg);
      expect(s.card, t.name).toBe(t.panel);
    }
  });

  it("keeps the five grounds distinct, each neighbour a quiet but perceptible ΔL*", () => {
    for (const t of THEMES) {
      const s = steps(t);
      expect(new Set([s.chrome, s.well, s.head, s.card]).size, t.name).toBe(4);
      expect(new Set([s.chrome, s.companion, s.well]).size, t.name).toBe(3);
      // The Companion sits between the chrome and the well, so its two steps
      // are neighbours too: at a half step on onyx it was one sRGB code off
      // the chrome, and the rail, the canvas and the Companion read as one.
      for (const [a, b] of [
        ["chrome", "companion"],
        ["companion", "well"],
        ["chrome", "well"],
        ["well", "head"],
        ["head", "card"],
      ] as const) {
        const d = Math.abs(lstar(s[b]) - lstar(s[a]));
        expect(d, `${t.name} ${a} → ${b}`).toBeGreaterThanOrEqual(MIN_STEP_L);
        expect(d, `${t.name} ${a} → ${b}`).toBeLessThanOrEqual(MAX_STEP_L);
      }
    }
  });

  it("orders them: well < card-head < card everywhere; the chrome under the well on paper, over it in the dark", () => {
    for (const t of THEMES) {
      const s = steps(t);
      const L = (k: keyof typeof s) => lstar(s[k]);
      expect(L("well"), t.name).toBeLessThan(L("head"));
      expect(L("head"), t.name).toBeLessThan(L("card"));
      if (isDarkBackground(t.bg)) {
        // The card is raised; the well a step deeper than the chrome.
        expect(L("well"), t.name).toBeLessThan(L("chrome"));
        expect(L("chrome"), t.name).toBeLessThan(L("card"));
      } else {
        // The card is the lightest thing on the screen.
        expect(L("chrome"), t.name).toBeLessThan(L("well"));
        expect(s.card, t.name).toBe("#ffffff");
      }
      // The Companion sits a hair from the chrome toward the well.
      const [lo, hi] = [Math.min(L("chrome"), L("well")), Math.max(L("chrome"), L("well"))];
      expect(L("companion"), t.name).toBeGreaterThan(lo);
      expect(L("companion"), t.name).toBeLessThan(hi);
    }
  });

  it("keeps every text ink AA on every step in every AA-capable theme", () => {
    for (const t of THEMES) {
      if (NOT_AA_CAPABLE.includes(t.name)) continue;
      const inks: Record<string, string> = {
        text: t.text,
        textDim: t.textDim,
        textMuted: t.textMuted,
        accent: t.accent,
      };
      // Vellum is held for every ink it paints with, as theme.rs holds it.
      if (t.name === "vellum") Object.assign(inks, { accentDim: t.accentDim, success: t.success, warning: t.warning, danger: t.danger });
      for (const [step, ground] of Object.entries(steps(t))) {
        for (const [label, ink] of Object.entries(inks)) {
          expect(ratio(ink, ground), `${t.name} ${label} on ${step}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("keeps Solarized's text where theme.rs keeps it: AA on the terminal, as before on the card", () => {
    const sol = THEMES.find((t) => t.name === "solarized-dark")!;
    // Its card is base02, where its body text has always read at 4.11:1; its
    // terminal stays on base03, the one ground that text clears AA on.
    expect(ratio(sol.text, steps(sol).card)).toBeCloseTo(4.11, 2);
    expect(sol.terminalBg).toBe(sol.bg);
    expect(ratio(sol.text, sol.terminalBg)).toBeGreaterThanOrEqual(4.5);
  });

  it("puts the terminal on the card in every theme but Solarized Dark", () => {
    for (const t of THEMES) {
      if (t.name === "solarized-dark") continue;
      expect(t.terminalBg, t.name).toBe(steps(t).card);
    }
  });

  it("draws a card's edge as one quiet step on the card, never louder than the soft hairline", () => {
    for (const t of THEMES) {
      const edge = deriveSurfaceLadder(t)["--color-octo-card-edge"];
      const m = edge.match(/^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/);
      expect(m, `${t.name} ${edge}`).not.toBeNull();
      expect([+m![1], +m![2], +m![3]], t.name).toEqual(rgb(t.text));
      const onCard = composite(rgb(t.text), +m![4], rgb(t.panel));
      const step = contrastRatio(onCard, rgb(t.panel));
      expect(step, t.name).toBeGreaterThanOrEqual(CARD_EDGE_STEP);
      expect(step, t.name).toBeLessThan(CARD_EDGE_STEP + 0.03);
      // Within the solver's grain (alpha moves in 0.005 steps): midnight's
      // soft hairline is already a 1.142 step, and its edge lands at 1.151.
      expect(step, t.name).toBeLessThanOrEqual(ratio(hairlineSoft(t.border, t.panel), t.panel) + 0.015);
    }
    // Vellum's is the reference's own: the ink at 7%.
    expect(deriveSurfaceLadder(THEMES[1])["--color-octo-card-edge"]).toBe("rgba(42, 32, 26, 0.07)");
  });

  it("lifts a card in the theme's own ink on paper and in black in the dark", () => {
    for (const t of THEMES) {
      const lift = deriveSurfaceLadder(t)["--lift-card"];
      expect(lift, t.name).toBe(
        t.name === "vellum"
          ? "0 4px 20px rgba(42, 32, 26, 0.04), 0 1px 3px rgba(42, 32, 26, 0.03)"
          : "0 4px 20px rgba(0, 0, 0, 0.24), 0 1px 3px rgba(0, 0, 0, 0.18)",
      );
    }
  });

  it("flattens to the two grounds it was given when a hand-written colour can't be read", () => {
    const odd = { ...THEMES[0], panel: "not-a-colour" };
    const l = deriveSurfaceLadder(odd);
    expect(l["--color-octo-well"]).toBe(odd.bg);
    expect(l["--color-octo-card"]).toBe("not-a-colour");
    expect(l["--color-octo-card-head"]).toBe("not-a-colour");
    // Short hex is valid CSS a user may write: it still derives.
    const short = deriveSurfaceLadder({ ...THEMES[1], bg: "#eee", panel: "#fff" });
    expect(short["--color-octo-well"]).toBe("#f8f8f8");
  });
});

describe("the ladder's copies outside the store", () => {
  const atelier = THEMES[0];
  const vellum = THEMES[1];

  it("applyThemeToDom writes every step", async () => {
    for (const t of [atelier, vellum]) {
      await useThemeStore.getState().apply(t);
      for (const [token, value] of Object.entries(deriveSurfaceLadder(t))) {
        expect(document.documentElement.style.getPropertyValue(token).trim(), `${t.name} ${token}`).toBe(value);
      }
    }
  });

  it("styles.css paints atelier's ladder before the store runs", async () => {
    // Vitest stubs `.css` imports, so the stylesheet is read from disk.
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    const css: string = fs.readFileSync("src/styles.css", "utf8");
    const declared = (name: string) => css.match(new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m"))?.[1].trim();
    for (const [token, value] of Object.entries(deriveSurfaceLadder(atelier))) {
      expect(declared(token), token).toBe(value);
    }
    expect(declared("--color-octo-terminal-bg")).toBe(atelier.terminalBg);
  });

  it("tokens.ts mirrors atelier's ladder", () => {
    const l = deriveSurfaceLadder(atelier);
    expect({
      chrome: tokens.chrome,
      companion: tokens.companion,
      well: tokens.well,
      cardHead: tokens.cardHead,
      card: tokens.card,
      cardEdge: tokens.cardEdge,
    }).toEqual({ ...ladderMirror(l), cardEdge: l["--color-octo-card-edge"] });
  });

  describe("the pre-paint script", () => {
    // The inline script itself, run as the window would run it before React.
    const script = indexHtml.match(/<script>\s*([\s\S]*?)<\/script>/)![1];
    const ground = () => {
      const st = document.documentElement.style;
      const v = (n: string) => st.getPropertyValue(`--color-octo-${n}`).trim();
      return { chrome: v("chrome"), companion: v("companion"), well: v("well"), cardHead: v("card-head"), card: v("card") };
    };
    const run = (mirror: unknown, prefersDark = false) => {
      document.documentElement.style.cssText = "";
      localStorage.clear();
      if (mirror !== undefined) localStorage.setItem("octo:theme", JSON.stringify(mirror));
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("dark") ? prefersDark : !prefersDark }));
      new Function(script)();
      vi.unstubAllGlobals();
      return ground();
    };

    it("paints the mirror's ladder when it has one", () => {
      const t = { bg: vellum.bg, panel: vellum.panel, text: vellum.text, dark: false, ladder: ladderMirror(deriveSurfaceLadder(vellum)) };
      expect(run(t)).toEqual(ladderMirror(deriveSurfaceLadder(vellum)));
    });

    it("falls back to the two grounds an older mirror has, never to onyx", () => {
      // A mirror written before the ladder: bg, panel, text and dark only.
      const old = { bg: "#f2ece0", panel: "#faf6ec", text: "#2a201a", dark: false };
      expect(run(old)).toEqual({ chrome: old.bg, companion: old.bg, well: old.bg, cardHead: old.panel, card: old.panel });
      // A ladder missing a key is treated the same way.
      const partial = { ...old, ladder: { chrome: "#f2efe9", well: "#faf9f6" } };
      expect(run(partial)).toEqual({ chrome: old.bg, companion: old.bg, well: old.bg, cardHead: old.panel, card: old.panel });
    });

    it("paints atelier's or Vellum's own ladder with no mirror, as the OS asks", () => {
      expect(run(undefined, false)).toEqual(ladderMirror(deriveSurfaceLadder(vellum)));
      expect(run(undefined, true)).toEqual(ladderMirror(deriveSurfaceLadder(atelier)));
    });
  });

  it("index.html's pre-paint ladders match the derivation for atelier and vellum", () => {
    for (const [constName, t] of [
      ["ATELIER_LADDER", atelier],
      ["VELLUM_LADDER", vellum],
    ] as const) {
      const m = indexHtml.match(new RegExp(`var ${constName} = \\{([^}]*)\\}`));
      expect(m, constName).not.toBeNull();
      const declared = Object.fromEntries([...m![1].matchAll(/(\w+):\s*"(#[0-9a-fA-F]{6})"/g)].map((x) => [x[1], x[2]]));
      expect(declared, constName).toEqual(ladderMirror(deriveSurfaceLadder(t)));
    }
  });
});
