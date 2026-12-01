import { describe, it, expect } from "vitest";

/**
 * Atelier, refined (#1352, CLAUDE.md "Upright serif, sparingly"): a
 * placeholder reads in sans, mute. A field in another voice says so for its
 * placeholder: a mono field (a key, an amount) adds `placeholder:font-sans`,
 * or its placeholder would read as data. The one serif placeholder is a
 * brief's, which takes the serif of the brief's own text from its field,
 * never from a `placeholder:` variant.
 *
 * The scan reads one line at a time, so it sees a class string written on
 * one line, as this codebase writes them.
 */

/** Mono fields whose placeholder is an example of the data they take, so
 *  mono is its voice: a command, a path. */
const DATA_PLACEHOLDERS: Record<string, string> = {
  "../components/MissionCreator.tsx": "the setup command (`npm install`)",
  "../components/WelcomeScreen.tsx": "a project path (`/path/to/project`)",
  "../components/ReviewCanvas.tsx": "the test command (`npm test`)",
  // The New mission sheet's branch filter, as PR 10 shipped it; its
  // "Filter branches" is a sentence, left for that sheet's own pass.
  "../components/BaseBranchPicker.tsx": "the New mission sheet's branch filter (PR 10)",
};

function sources(): Record<string, string> {
  const all = import.meta.glob("../**/*.{ts,tsx}", {
    eager: true,
    query: "?raw",
    import: "default",
  }) as Record<string, string>;
  return Object.fromEntries(Object.entries(all).filter(([path]) => !/\.test\.tsx?$/.test(path)));
}

describe("placeholder voice", () => {
  const src = sources();

  it("reads every source", () => {
    expect(Object.keys(src).length).toBeGreaterThan(50);
  });

  it("no placeholder takes the serif on its own", () => {
    const offenders: string[] = [];
    for (const [path, text] of Object.entries(src))
      text.split("\n").forEach((line, i) => {
        if (line.includes("placeholder:font-serif")) offenders.push(`${path}:${i + 1}`);
      });
    expect(offenders, "placeholders are sans; a brief's reads in its field's serif").toEqual([]);
  });

  it("a mono field's placeholder is sans, unless it is an example of the data", () => {
    const offenders: string[] = [];
    for (const [path, text] of Object.entries(src)) {
      if (Object.hasOwn(DATA_PLACEHOLDERS, path)) continue;
      text.split("\n").forEach((line, i) => {
        const styled = line.includes("font-mono") && line.includes("placeholder:");
        if ((styled && !line.includes("placeholder:font-sans")) || line.includes("placeholder:font-mono"))
          offenders.push(`${path}:${i + 1}`);
      });
    }
    expect(offenders, "add placeholder:font-sans to the mono field").toEqual([]);
  });

  it("the fields the sweep moved off the serif placeholder read in sans", () => {
    for (const path of [
      "../components/editor/EditorSearch.tsx",
      "../components/connect/ConnectRows.tsx",
      "../components/GenesisPrompt.tsx",
    ]) {
      expect(src[path], path).toContain("placeholder:font-sans");
    }
  });

  it("every exception still has a mono field with a placeholder to excuse", () => {
    for (const path of Object.keys(DATA_PLACEHOLDERS)) {
      expect(src[path], path).toMatch(/font-mono[^\n]*placeholder:|placeholder:[^\n]*font-mono/);
    }
  });
});
