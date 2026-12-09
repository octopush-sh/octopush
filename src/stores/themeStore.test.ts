import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ThemeConfig } from "../lib/types";
import { tokens, vellumInks } from "../lib/tokens";
import themeRs from "../../src-tauri/src/theme.rs?raw";
import { contrastRatio, hexToRgb } from "../lib/contrast";

const { ipcMock } = vi.hoisted(() => ({
  ipcMock: {
    getTheme: vi.fn(),
    setTheme: vi.fn(),
    listThemes: vi.fn(),
    broadcastTheme: vi.fn(() => Promise.resolve()),
  },
}));
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));

/** The two themes themeStore seeds from, mirroring src-tauri/src/theme.rs. */
const ATELIER: ThemeConfig = {
  name: "atelier",
  bg: "#0c0a08",
  panel: "#14110d",
  panel2: "#1a160f",
  border: "#2a2419",
  borderStrong: "#786747",
  accent: "#d4a574",
  accentDim: "#e8c39a",
  success: "#8fc9a8",
  warning: "#dfae4a",
  danger: "#d18b8b",
  text: "#f4ecdb",
  textDim: "#95897a",
  textMuted: "#8c7f6c",
  terminalBg: "#14110d",
};

const VELLUM: ThemeConfig = {
  name: "vellum",
  bg: "#f2efe9",
  panel: "#ffffff",
  panel2: "#eae7e1",
  border: "#e4e1db",
  borderStrong: "#8a7a5f",
  accent: "#91522c",
  accentDim: "#6d3710",
  success: "#246f47",
  warning: "#7f5300",
  danger: "#b33024",
  text: "#2a201a",
  textDim: "#6d5e4b",
  textMuted: "#6f5f4a",
  terminalBg: "#ffffff",
};

const read = (token: string) =>
  document.documentElement.style.getPropertyValue(token).trim();

/** matchMedia is absent in jsdom. Install a controllable stub BEFORE importing
 *  the store, which captures the query at module scope. */
let mediaListeners: Array<(e: { matches: boolean }) => void> = [];
let prefersDark = true;

vi.stubGlobal("matchMedia", (query: string) => ({
  // A getter, not a value: the store resolves the query once at module scope
  // and reads `.matches` later, exactly as a real MediaQueryList behaves.
  get matches() {
    return query.includes("dark") ? prefersDark : !prefersDark;
  },
  media: query,
  addEventListener: (_: string, fn: (e: { matches: boolean }) => void) => {
    mediaListeners.push(fn);
  },
  removeEventListener: () => {},
}));

const { useThemeStore, deriveRefinedTokens, hairlineSoft, HAIRLINE_SOFT_MAX_STEP } = await import("./themeStore");

beforeEach(() => {
  vi.clearAllMocks();
  // NOT reset between tests: the store binds its OS listener exactly once per
  // module lifetime (see `systemListenerBound`), so clearing this would leave
  // later tests with no handle on the one real listener. The handler reads
  // live store state, so it behaves correctly whichever test bound it.
  prefersDark = true;
  localStorage.clear();
  document.documentElement.style.cssText = "";
  useThemeStore.setState({
    theme: null,
    themes: [],
    loading: false,
    followingSystem: false,
  });
  ipcMock.listThemes.mockResolvedValue([ATELIER, VELLUM]);
  ipcMock.setTheme.mockResolvedValue(undefined);
});

afterEach(() => {
  document.documentElement.style.cssText = "";
});

describe("themeStore · stored choice vs system preference", () => {
  it("uses the stored theme and stops following the system", async () => {
    ipcMock.getTheme.mockResolvedValue(VELLUM);
    await useThemeStore.getState().load();

    expect(useThemeStore.getState().theme?.name).toBe("vellum");
    expect(useThemeStore.getState().followingSystem).toBe(false);
  });

  it("paints this release's palette for a stored built-in, and the user's own theme as written", async () => {
    // theme.json holds a whole copy of the palette picked, so a Vellum chosen
    // before the surface ladder (owner, 2026-12-01) still carries the old
    // cream. A built-in is chosen by name: it takes this release's values.
    const before = { ...VELLUM, bg: "#f2ece0", panel: "#faf6ec", panel2: "#ece4d4", terminalBg: "#f2ece0" };
    ipcMock.getTheme.mockResolvedValue(before);
    await useThemeStore.getState().load();
    expect(useThemeStore.getState().theme).toEqual(VELLUM);
    expect(read("--color-octo-bg")).toBe(VELLUM.bg);
    expect(read("--color-octo-card")).toBe("#ffffff");

    // A theme under a name no built-in uses is the user's own.
    const mine: ThemeConfig = { ...VELLUM, name: "my-paper", bg: "#efefef" };
    useThemeStore.setState({ theme: null, followingSystem: false });
    ipcMock.getTheme.mockResolvedValue(mine);
    await useThemeStore.getState().load();
    expect(useThemeStore.getState().theme).toEqual(mine);
    expect(read("--color-octo-bg")).toBe("#efefef");
  });

  it("seeds vellum from prefers-color-scheme when nothing is stored", async () => {
    // The bug: load() defaulted to atelier regardless, so a light-desktop user
    // got onyx until they found the setting.
    prefersDark = false;
    ipcMock.getTheme.mockResolvedValue(null);
    await useThemeStore.getState().load();

    expect(useThemeStore.getState().theme?.name).toBe("vellum");
    expect(useThemeStore.getState().followingSystem).toBe(true);
  });

  it("seeds atelier when the desktop is dark", async () => {
    prefersDark = true;
    ipcMock.getTheme.mockResolvedValue(null);
    await useThemeStore.getState().load();

    expect(useThemeStore.getState().theme?.name).toBe("atelier");
  });

  it("never persists a seeded theme — that would freeze the preference", async () => {
    ipcMock.getTheme.mockResolvedValue(null);
    await useThemeStore.getState().load();

    expect(ipcMock.setTheme).not.toHaveBeenCalled();
  });

  it("repaints when the OS flips, but only while following it", async () => {
    prefersDark = true;
    ipcMock.getTheme.mockResolvedValue(null);
    await useThemeStore.getState().load();
    expect(useThemeStore.getState().theme?.name).toBe("atelier");

    mediaListeners.forEach((fn) => fn({ matches: false }));
    expect(useThemeStore.getState().theme?.name).toBe("vellum");
    expect(read("--color-octo-bg")).toBe(VELLUM.bg);

    // An explicit choice ends the tracking for good.
    await useThemeStore.getState().apply(ATELIER);
    expect(useThemeStore.getState().followingSystem).toBe(false);
    mediaListeners.forEach((fn) => fn({ matches: false }));
    expect(useThemeStore.getState().theme?.name).toBe("atelier");
  });

  it("an explicit choice is persisted", async () => {
    await useThemeStore.getState().apply(VELLUM);
    expect(ipcMock.setTheme).toHaveBeenCalledWith(VELLUM);
  });

  it("tells other windows (Quick View) about an explicit choice", async () => {
    await useThemeStore.getState().apply(VELLUM);
    expect(ipcMock.broadcastTheme).toHaveBeenCalledWith(VELLUM);
  });

  it("adopts a theme chosen elsewhere without persisting or re-broadcasting it", () => {
    useThemeStore.getState().adopt(VELLUM);
    expect(useThemeStore.getState().theme).toEqual(VELLUM);
    expect(ipcMock.setTheme).not.toHaveBeenCalled();
    expect(ipcMock.broadcastTheme).not.toHaveBeenCalled();
  });

  it("does not let an in-flight load overwrite a choice when a theme IS stored", async () => {
    // The returning-user half of the race: `stored` is non-null, so a guard
    // placed after the `if (stored)` branch would never run and last launch's
    // theme would clobber the click — and rewrite the pre-paint mirror with it,
    // carrying the wrong ground into the next launch too.
    let releaseGetTheme!: (v: ThemeConfig) => void;
    ipcMock.getTheme.mockReturnValue(
      new Promise<ThemeConfig>((resolve) => {
        releaseGetTheme = resolve;
      }),
    );

    const loading = useThemeStore.getState().load();
    await useThemeStore.getState().apply(VELLUM); // user picks mid-flight
    releaseGetTheme(ATELIER); // last launch's stored theme finally arrives
    await loading;

    expect(useThemeStore.getState().theme?.name).toBe("vellum");
    expect(useThemeStore.getState().followingSystem).toBe(false);
    expect(read("--color-octo-bg")).toBe(VELLUM.bg);
    expect(JSON.parse(localStorage.getItem("octo:theme")!).bg).toBe(VELLUM.bg);
  });

  it("does not let an in-flight load overwrite a choice made while it ran", async () => {
    // `stored` is a snapshot taken before the click. Seeding from it would
    // repaint over the user's pick AND switch OS-following back on, leaving
    // the listener free to overwrite the choice until restart.
    prefersDark = true;
    let releaseGetTheme!: (v: null) => void;
    ipcMock.getTheme.mockReturnValue(
      new Promise<null>((resolve) => {
        releaseGetTheme = resolve;
      }),
    );

    const loading = useThemeStore.getState().load();
    await useThemeStore.getState().apply(VELLUM); // user picks mid-flight
    releaseGetTheme(null);
    await loading;

    expect(useThemeStore.getState().theme?.name).toBe("vellum");
    expect(useThemeStore.getState().followingSystem).toBe(false);
    // The themes list still lands, so the picker is populated either way.
    expect(useThemeStore.getState().themes).toHaveLength(2);
  });
});

describe("themeStore · applyThemeToDom", () => {
  it("declares color-scheme so native controls follow the theme", async () => {
    // Previously a hardcoded <meta content="dark"> in index.html, which left
    // vellum with dark scrollbars, form controls and caret on cream.
    await useThemeStore.getState().apply(VELLUM);
    expect(read("color-scheme")).toBe("light");

    await useThemeStore.getState().apply(ATELIER);
    expect(read("color-scheme")).toBe("dark");
  });

  it("publishes the interactive boundary separately from the hairline", async () => {
    await useThemeStore.getState().apply(VELLUM);
    expect(read("--color-octo-hairline")).toBe(VELLUM.border);
    expect(read("--color-octo-border-strong")).toBe(VELLUM.borderStrong);
    expect(read("--color-octo-border-strong")).not.toBe(read("--color-octo-hairline"));
  });

  it("derives status alphas from the active theme, not the atelier palette", async () => {
    // The bug this guards: --verdigris-ghost and friends were frozen at the
    // dark theme's hues, so vellum tinted rows with colours from a theme the
    // user wasn't running.
    await useThemeStore.getState().apply(VELLUM);
    // #246f47 -> 36, 111, 71
    expect(read("--verdigris-ghost")).toBe("rgba(36, 111, 71, 0.08)");
    // #b33024 -> 179, 48, 36
    expect(read("--rouge-border")).toBe("rgba(179, 48, 36, 0.3)");
    // #7f5300 -> 127, 83, 0
    expect(read("--warning-ghost")).toBe("rgba(127, 83, 0, 0.08)");
    // The scrim composites over the canvas, so it must be the theme's own bg.
    expect(read("--onyx-40")).toBe("rgba(242, 239, 233, 0.4)");
  });

  it("gives a group's pale tints an ink that reads on the rail's ground", async () => {
    const { contrastRatio, hexToRgb } = await import("../lib/contrast");
    const { TINTS } = await import("../lib/monogram");
    const on = (ink: string, ground: string) => contrastRatio(hexToRgb(ink)!, hexToRgb(ground)!);
    // On onyx they already read: the tint itself.
    await useThemeStore.getState().apply(ATELIER);
    expect(read("--tint-mark-bone")).toBe(TINTS.bone.accent);
    expect(read("--tint-mark-smoke")).toBe(TINTS.smoke.accent);
    // On paper bone sat near 1.4:1: deepened to clear 3:1, and no further.
    // Solved on the chrome (`bg`), the ground the rail sits on, not on the
    // white card, where it would land at 2.6:1 on the rail.
    expect(on(TINTS.bone.accent, VELLUM.bg)).toBeLessThan(2);
    await useThemeStore.getState().apply(VELLUM);
    for (const name of ["bone", "smoke"] as const) {
      const ink = read(`--tint-mark-${name}`);
      expect(ink).not.toBe(TINTS[name].accent);
      expect(on(ink, VELLUM.bg)).toBeGreaterThanOrEqual(3);
      expect(on(ink, VELLUM.bg)).toBeLessThan(3.5);
    }
  });

  it("switches the state hues (editor types and constants) with the ground", async () => {
    // They have no ThemeConfig field; the Onyx values sat at ~2.5:1 on cream.
    await useThemeStore.getState().apply(VELLUM);
    expect(read("--color-octo-state-blue")).toBe(vellumInks.stateBlue);
    expect(read("--color-octo-state-purple")).toBe(vellumInks.statePurple);
    expect(read("--color-state-blue")).toBe(vellumInks.stateBlue);
    // #2f5a7e -> 47, 90, 126
    expect(read("--state-blue-ghost")).toBe("rgba(47, 90, 126, 0.08)");

    await useThemeStore.getState().apply(ATELIER);
    expect(read("--color-octo-state-blue")).toBe(tokens.stateBlue);
    expect(read("--color-octo-state-purple")).toBe(tokens.statePurple);
    expect(read("--state-purple-dim")).toBe("rgba(168, 136, 184, 0.4)");
  });

  it("thickens --brass-line on light themes so The Octo's back arms survive", async () => {
    await useThemeStore.getState().apply(ATELIER);
    expect(read("--brass-line")).toBe("rgba(212, 165, 116, 0.55)");

    await useThemeStore.getState().apply(VELLUM);
    expect(read("--brass-line")).toBe("rgba(145, 82, 44, 0.75)");
  });

  it("solves the diff tints per theme instead of freezing atelier's alpha", async () => {
    await useThemeStore.getState().apply(ATELIER);
    // Atelier's addition tint is unchanged; its deletion tint gains a step,
    // because rouge and verdigris do not share a luminance and a flat 0.08
    // therefore rendered them at different weights.
    expect(read("--diff-add-bg")).toBe("rgba(143, 201, 168, 0.08)");
    expect(read("--diff-del-bg")).toBe("rgba(209, 139, 139, 0.09)");

    await useThemeStore.getState().apply(VELLUM);
    expect(read("--diff-add-bg")).toBe("rgba(36, 111, 71, 0.08)");
    expect(read("--diff-del-bg")).toBe("rgba(179, 48, 36, 0.075)");
  });

  it("mirrors an explicitly chosen theme to localStorage for the pre-paint script", async () => {
    // index.html reads this synchronously to avoid a dark flash on launch.
    await useThemeStore.getState().apply(VELLUM);
    const mirror = JSON.parse(localStorage.getItem("octo:theme")!);
    expect(mirror).toEqual({
      bg: VELLUM.bg,
      panel: VELLUM.panel,
      text: VELLUM.text,
      dark: false,
      // The ladder's grounds, so the chrome and the well paint before React.
      ladder: { chrome: "#f2efe9", companion: "#f6f4f0", well: "#faf9f6", cardHead: "#fcfbfa", card: "#ffffff" },
    });

    await useThemeStore.getState().apply(ATELIER);
    expect(JSON.parse(localStorage.getItem("octo:theme")!).dark).toBe(true);
  });

  it("clears the mirror while following the OS, so a stale one cannot outrank it", async () => {
    // The mirror outranks matchMedia in the pre-paint script. If a SEEDED
    // theme left one behind, a user who never chose a theme and flips their
    // desktop to light overnight would be painted last night's onyx on the
    // next launch — the exact flash the mirror exists to remove.
    await useThemeStore.getState().apply(ATELIER); // writes a mirror
    expect(localStorage.getItem("octo:theme")).not.toBeNull();

    prefersDark = false;
    ipcMock.getTheme.mockResolvedValue(null);
    useThemeStore.setState({ theme: null, followingSystem: false });
    await useThemeStore.getState().load();

    expect(useThemeStore.getState().followingSystem).toBe(true);
    expect(localStorage.getItem("octo:theme")).toBeNull();
  });

  it("still applies the theme when localStorage is unavailable", async () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    await expect(useThemeStore.getState().apply(VELLUM)).resolves.toBeUndefined();
    expect(read("--color-octo-bg")).toBe(VELLUM.bg);
    spy.mockRestore();
  });

  it("notifies the surfaces that cannot read CSS variables", async () => {
    const onTheme = vi.fn();
    window.addEventListener("octo:theme", onTheme);
    await useThemeStore.getState().apply(VELLUM);
    expect(onTheme).toHaveBeenCalledTimes(1);
    window.removeEventListener("octo:theme", onTheme);
  });
});


/** Every built-in theme, read from theme.rs itself (the drift gate's shape:
 *  a flat literal list), so the refined tokens are held against the palettes
 *  the app ships rather than a copy that could drift. */
function builtinThemes(): ThemeConfig[] {
  const names = [...themeRs.matchAll(/^\s*name: "([a-z-]+)"\.into\(\),/gm)].map((m) => m[1]);
  const camel = (k: string) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  return names.map((name) => {
    const start = themeRs.indexOf(`name: "${name}".into(),`);
    const block = themeRs.slice(start, themeRs.indexOf("},", start));
    const fields: Record<string, string> = { name };
    for (const m of block.matchAll(/^\s*([a-z_0-9]+): "(#[0-9a-fA-F]{6})"\.into\(\),/gm)) fields[camel(m[1])] = m[2];
    return fields as unknown as ThemeConfig;
  });
}

describe("themeStore · Atelier, refined tokens (#1352, spec §2.2)", () => {
  const themes = builtinThemes();
  const byName = (n: string) => themes.find((t) => t.name === n)!;

  it("reads all eight built-in themes, every one with its 14 colours", () => {
    expect(themes.map((t) => t.name)).toEqual([
      "atelier", "vellum", "mossbank", "porcelain-indigo", "ember", "dark", "midnight", "solarized-dark",
    ]);
    for (const t of themes) expect(Object.keys(t).length, t.name).toBe(15);
  });

  it("derives the spec's soft hairline in every theme", () => {
    // The hairline wherever it is already quiet on panel; half-way to panel
    // where it isn't (Solarized's base tone).
    const want: Record<string, string> = {
      atelier: "#2a2419",
      // Vellum's hairline is quiet since the surface ladder (owner,
      // 2026-12-01): it is its own soft edge, as in the dark themes.
      vellum: "#e4e1db",
      mossbank: "#233028",
      "porcelain-indigo": "#2a3252",
      ember: "#2d1d15",
      dark: "#1f1f25",
      midnight: "#21262d",
      "solarized-dark": "#30525c",
    };
    for (const t of themes) {
      expect(deriveRefinedTokens(t)["--color-octo-hairline-soft"], t.name).toBe(want[t.name]);
    }
  });

  it("never makes the soft hairline louder than the hairline it softens", () => {
    for (const t of themes) {
      const soft = deriveRefinedTokens(t)["--color-octo-hairline-soft"];
      const step = (c: string) => contrastRatio(hexToRgb(c)!, hexToRgb(t.panel)!);
      expect(step(soft), t.name).toBeLessThanOrEqual(step(t.border));
      // A mixed edge still draws a line: it is never the panel itself.
      expect(soft, t.name).not.toBe(t.panel);
      if (soft !== t.border) expect(step(t.border), t.name).toBeGreaterThan(HAIRLINE_SOFT_MAX_STEP);
    }
  });

  it("casts the ink button and the terminal's other ground as text on bg reversed", () => {
    for (const t of themes) {
      const d = deriveRefinedTokens(t);
      expect(d["--color-octo-ink-fill"], t.name).toBe(t.text);
      expect(d["--color-octo-ink-on"], t.name).toBe(t.bg);
      expect(d["--color-octo-terminal-alt-bg"], t.name).toBe(t.text);
      expect(d["--color-octo-terminal-alt-fg"], t.name).toBe(t.bg);
    }
  });

  it("lifts what floats in black on a dark theme and in its own ink on Vellum", () => {
    for (const t of themes) {
      const lift = deriveRefinedTokens(t)["--lift-float"];
      expect(lift, t.name).toBe(
        t.name === "vellum" ? "0 18px 48px -18px rgba(42, 32, 26, 0.35)" : "0 18px 48px -18px rgba(0, 0, 0, 0.6)",
      );
    }
  });

  it("scrims a sheet with the theme's ground on dark, its ink on light", () => {
    expect(deriveRefinedTokens(byName("atelier"))["--scrim"]).toBe("rgba(12, 10, 8, 0.55)");
    expect(deriveRefinedTokens(byName("vellum"))["--scrim"]).toBe("rgba(42, 32, 26, 0.28)");
    expect(deriveRefinedTokens(byName("solarized-dark"))["--scrim"]).toBe("rgba(0, 43, 54, 0.55)");
    expect(deriveRefinedTokens(byName("midnight"))["--scrim"]).toBe("rgba(13, 17, 23, 0.55)");
  });

  it("thickens the scrim for Reduce transparency in the same hue (#1355)", () => {
    expect(deriveRefinedTokens(byName("atelier"))["--scrim-dense"]).toBe("rgba(12, 10, 8, 0.8)");
    expect(deriveRefinedTokens(byName("vellum"))["--scrim-dense"]).toBe("rgba(42, 32, 26, 0.45)");
    expect(deriveRefinedTokens(byName("midnight"))["--scrim-dense"]).toBe("rgba(13, 17, 23, 0.8)");
  });

  it("survives a hand-written theme.json with a short or unreadable colour", () => {
    // `#fff` is valid CSS a user may well write; an unreadable value must not
    // become a broken edge.
    expect(hairlineSoft("#fff", "#faf6ec")).toBe("#fff");
    expect(hairlineSoft("#888", "#fff")).toBe("#c4c4c4");
    expect(hairlineSoft("tomato", "#14110d")).toBe("tomato");
    const odd = { ...ATELIER, border: "not-a-colour" };
    expect(deriveRefinedTokens(odd)["--color-octo-hairline-soft"]).toBe("not-a-colour");
  });

  it("applyThemeToDom writes every refined token", async () => {
    for (const t of [ATELIER, VELLUM]) {
      await useThemeStore.getState().apply(t);
      for (const [token, value] of Object.entries(deriveRefinedTokens(t))) {
        expect(read(token), `${t.name} ${token}`).toBe(value);
      }
    }
  });

  it("styles.css paints atelier's refined tokens before the store runs", async () => {
    // Vitest stubs `.css` imports, so the stylesheet is read from disk. The
    // same lines are held from Rust (styles_css_first_paint_matches_atelier).
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    const css: string = fs.readFileSync("src/styles.css", "utf8");
    const declared = (name: string) => css.match(new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m"))?.[1].trim();
    for (const [token, value] of Object.entries(deriveRefinedTokens(byName("atelier")))) {
      expect(declared(token), token).toBe(value);
    }
  });
});
