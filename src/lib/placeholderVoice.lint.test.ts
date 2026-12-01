import { describe, it, expect } from "vitest";

/**
 * Atelier, refined (#1352, CLAUDE.md "Upright serif, sparingly"): a
 * placeholder reads in sans, mute. The one exception is a brief's, which
 * takes the serif of the brief's own text from its field, never from a
 * `placeholder:` variant.
 */
describe("placeholder voice", () => {
  it("no source gives a placeholder the serif on its own", () => {
    const sources = import.meta.glob("../**/*.{ts,tsx}", {
      eager: true,
      query: "?raw",
      import: "default",
    }) as Record<string, string>;
    const offenders: string[] = [];
    for (const [path, src] of Object.entries(sources)) {
      if (/\.test\.tsx?$/.test(path)) continue;
      src.split("\n").forEach((line, i) => {
        if (line.includes("placeholder:font-serif")) offenders.push(`${path}:${i + 1}`);
      });
    }
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(offenders, "placeholders are sans; a brief's reads in its field's serif").toEqual([]);
  });
});
