// The faces the app ships (src/assets/fonts) and their licenses: every
// @font-face in styles.css points at a file that is there, and every bundled
// family has its SIL Open Font License beside it (CLAUDE.md: OFL-1.1 fonts
// come with the license file vendored beside them).
import { describe, it, expect } from "vitest";

// Vitest stubs `.css` imports, so the stylesheet is read from disk.
async function read(path: string): Promise<string> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return fs.readFileSync(path, "utf8");
}
async function exists(path: string): Promise<boolean> {
  // @ts-expect-error node:fs is untyped in this project
  const fs = await import("node:fs");
  return fs.existsSync(path);
}

interface Face {
  family: string;
  url: string;
  weight: string;
  style: string;
  display: string;
}

function faces(css: string): Face[] {
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => {
    const body = m[1];
    const get = (prop: string) => body.match(new RegExp(`${prop}:\\s*([^;]+);`))?.[1].trim() ?? "";
    return {
      family: get("font-family").replace(/["']/g, ""),
      url: body.match(/url\(['"]?([^'")]+)['"]?\)/)?.[1] ?? "",
      weight: get("font-weight"),
      style: get("font-style"),
      display: get("font-display"),
    };
  });
}

describe("bundled fonts", () => {
  it("ships JetBrains Mono at 400, 500 and 700, upright, swapped in", async () => {
    const mono = faces(await read("src/styles.css")).filter((f) => f.family === "JetBrains Mono");
    expect(mono.map((f) => f.weight)).toEqual(["400", "500", "700"]);
    for (const f of mono) {
      expect(f.style, f.weight).toBe("normal");
      expect(f.display, f.weight).toBe("swap");
      expect(f.url, f.weight).toMatch(/^\.\/assets\/fonts\/JetBrainsMono-(Regular|Medium|Bold)\.woff2$/);
    }
  });

  it("points every @font-face at a file that is bundled", async () => {
    const all = faces(await read("src/styles.css"));
    expect(all.length).toBeGreaterThanOrEqual(6);
    for (const f of all) expect(await exists(`src/${f.url.replace(/^\.\//, "")}`), f.url).toBe(true);
  });

  it("keeps the mono token's first face the bundled one", async () => {
    const css = await read("src/styles.css");
    expect(css.match(/--font-mono:\s*([^;]+);/)?.[1].trim().startsWith('"JetBrains Mono"')).toBe(true);
  });

  it("vendors each family's SIL Open Font License 1.1 beside its files", async () => {
    const licenses: Record<string, string> = {
      "JetBrains Mono": "src/assets/fonts/OFL-JetBrainsMono.txt",
      Fraunces: "src/assets/fonts/OFL-Fraunces.txt",
      Spectral: "src/assets/fonts/OFL.txt",
    };
    const families = new Set(faces(await read("src/styles.css")).map((f) => f.family));
    expect([...families].sort()).toEqual(Object.keys(licenses).sort());
    for (const [family, path] of Object.entries(licenses)) {
      const text = await read(path);
      expect(text, family).toContain("SIL OPEN FONT LICENSE Version 1.1");
      expect(text, family).toContain("This Font Software is licensed under the SIL Open Font License, Version 1.1.");
    }
    expect(await read(licenses["JetBrains Mono"])).toContain("The JetBrains Mono Project Authors");
  });
});
