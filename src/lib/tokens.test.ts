import { describe, it, expect } from "vitest";
import { tokens, fonts, ease, dur, stateInks, vellumInks, radius, bars, terminalPad, terminalFaces, composerRoom } from "./tokens";
import { SESSION_HEADER_PX } from "./sessionHeader";

describe("design tokens — Onyx & Brass", () => {
  it("exports the canonical color tokens with spec hex values", () => {
    expect(tokens.onyx).toBe("#0c0a08");
    expect(tokens.panel).toBe("#14110d");
    expect(tokens.panel2).toBe("#1a160f");
    expect(tokens.hairline).toBe("#2a2419");
    expect(tokens.brass).toBe("#d4a574");
    expect(tokens.brassHi).toBe("#e8c39a");
    expect(tokens.ivory).toBe("#f4ecdb");
    expect(tokens.sage).toBe("#95897a");
    expect(tokens.mute).toBe("#8c7f6c");
    expect(tokens.verdigris).toBe("#8fc9a8");
    expect(tokens.rouge).toBe("#d18b8b");
    // Warning is amber — deliberately NOT the brass hex.
    expect(tokens.warning).toBe("#dfae4a");
    expect(tokens.warning).not.toBe(tokens.brass);
  });

  it("picks the state hues by ground: Onyx values on dark, Vellum values on light", () => {
    expect(stateInks(true)).toEqual({ stateBlue: "#7a9cb8", statePurple: "#a888b8" });
    expect(stateInks(false)).toEqual({ stateBlue: vellumInks.stateBlue, statePurple: vellumInks.statePurple });
  });

  it("exposes brass alpha utilities", () => {
    expect(tokens.brassDim).toBe("rgba(212, 165, 116, 0.4)");
    expect(tokens.brassGhost).toBe("rgba(212, 165, 116, 0.08)");
  });

  it("declares the three type families", () => {
    expect(fonts.serif).toContain("Spectral");
    expect(fonts.sans).toContain("-apple-system");
    expect(fonts.mono).toContain("JetBrains Mono");
  });

  it("exposes the Atelier easing curve", () => {
    expect(ease.octo).toBe("cubic-bezier(0.2, 0.8, 0.3, 1)");
  });

  it("exposes motion durations in milliseconds", () => {
    expect(dur.quick).toBe(220);
    expect(dur.standard).toBe(280);
    expect(dur.slow).toBe(320);
    expect(dur.reveal).toBe(600);
  });
});

describe("Atelier, refined tokens (#1352) mirror styles.css", () => {
  // Vitest stubs `.css` imports, so the stylesheet is read from disk.
  async function css(): Promise<string> {
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    return fs.readFileSync("src/styles.css", "utf8");
  }
  const declared = (src: string, name: string) => src.match(new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m"))?.[1].trim();

  it("declares the five radii, controls never a pill", async () => {
    const src = await css();
    for (const [key, value] of Object.entries(radius)) {
      expect(declared(src, `--radius-${key}`), key).toBe(value);
    }
    expect(radius.control).toBe("6px");
    expect(Object.values(radius).map((v) => parseInt(v, 10))).toEqual([6, 8, 10, 12, 14]);
  });

  it("declares the Talk composer's room (#1714): one line, then shares of the canvas", async () => {
    const src = await css();
    expect(declared(src, "--composer-min-h")).toBe(composerRoom.minH);
    expect(declared(src, "--composer-auto-share")).toBe(composerRoom.autoShare);
    expect(declared(src, "--composer-max-share")).toBe(composerRoom.maxShare);
    expect(declared(src, "--composer-sheet-share")).toBe(composerRoom.sheetShare);
    // Fitting the draft stops before a chosen height may.
    expect(Number(composerRoom.autoShare)).toBeLessThan(Number(composerRoom.maxShare));
  });

  it("declares the terminal's padding for each density, and the session header's line", async () => {
    const src = await css();
    for (const d of ["compact", "comfortable", "roomy"] as const) {
      expect(declared(src, `--terminal-pad-y-${d}`), d).toBe(terminalPad[d].y);
      expect(declared(src, `--terminal-pad-x-${d}`), d).toBe(terminalPad[d].x);
    }
    expect(declared(src, "--session-header-h")).toBe(terminalPad.sessionHeader);
    expect(parseInt(terminalPad.sessionHeader, 10)).toBe(SESSION_HEADER_PX);
    // Roomier is roomier, on both axes.
    const px = (v: string) => parseInt(v, 10);
    expect(px(terminalPad.compact.y)).toBeLessThan(px(terminalPad.comfortable.y));
    expect(px(terminalPad.comfortable.x)).toBeLessThan(px(terminalPad.roomy.x));
  });

  it("declares each terminal face as a token, first in it the face the setting names", async () => {
    const src = await css();
    for (const [key, name] of Object.entries(terminalFaces)) {
      const value = declared(src, `--font-face-${key}`);
      expect(value, key).toBeDefined();
      expect(value!.split(",")[0].trim().replace(/"/g, ""), key).toBe(name);
    }
    // SF Mono reaches the system face through ui-monospace.
    expect(declared(src, "--font-face-sf-mono")).toBe('"SF Mono", ui-monospace');
  });

  it("writes no font family into the terminal options' code: the faces are tokens", async () => {
    // @ts-expect-error node:fs is untyped in this project
    const fs = await import("node:fs");
    for (const file of ["src/lib/terminalOptions.ts", "src/components/settings/TerminalOptions.tsx"]) {
      const code: string = fs.readFileSync(file, "utf8");
      for (const name of Object.values(terminalFaces)) {
        expect(code.includes(`"${name}"`) || code.includes(`'"${name}"`), `${file}: ${name}`).toBe(false);
      }
      expect(code, file).not.toMatch(/fontFamily:\s*["'`]/);
    }
  });

  it("declares the window bar and the status bar heights", async () => {
    const src = await css();
    expect(declared(src, "--bar-h")).toBe(bars.bar);
    expect(declared(src, "--status-h")).toBe(bars.status);
    expect(declared(src, "--window-controls-w")).toBe(bars.windowControls);
    expect(declared(src, "--bar-left-floor")).toBe(bars.leftFloor);
    expect(declared(src, "--bar-fact-min")).toBe(bars.factMin);
    expect(declared(src, "--bar-project-max")).toBe(bars.projectMax);
  });

  it("mirrors atelier's soft hairline and ink button", async () => {
    const src = await css();
    expect(declared(src, "--color-octo-hairline-soft")).toBe(tokens.hairlineSoft);
    expect(declared(src, "--color-octo-ink-fill")).toBe(tokens.inkFill);
    expect(declared(src, "--color-octo-ink-on")).toBe(tokens.inkOn);
    expect(tokens.inkFill).toBe(tokens.ivory);
    expect(tokens.inkOn).toBe(tokens.onyx);
  });
});
