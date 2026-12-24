import { describe, it, expect } from "vitest";

/**
 * Every folder in `~/.octopush` the app offers as a place for a project is one
 * the backend counts as ordinary work (`secret_places::HOME_OPEN`, #1830,
 * #1948): the rest of it holds settings and API keys, so a workspace put
 * anywhere else there would ask before nearly every command. The backend's own
 * places are walked in `secret_places.rs`.
 */
const sources = import.meta.glob("../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const backend = import.meta.glob("../../src-tauri/src/secret_places.rs", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("where the app puts a project in ~/.octopush", () => {
  it("is a folder the credentials check leaves open", () => {
    const rust = Object.values(backend)[0];
    const list = /pub const HOME_OPEN: &\[OpenPlace\] = &\[([\s\S]*?)\n\];/.exec(rust)![1];
    const open = [...list.matchAll(/rel: "([^"]+)"/g)].map((m) => m[1]);
    expect(open).toContain(".octopush/projects");
    const offered = Object.entries(sources)
      .filter(([file]) => !/\.test\.tsx?$/.test(file))
      .flatMap(([file, text]) => [...text.matchAll(/useState(?:<[^>]*>)?\(\s*["'`]~\/(\.octopush[^"'`]*)["'`]/g)].map((m) => ({ file, place: m[1] })));
    // New and cloned projects.
    expect(offered.length).toBeGreaterThanOrEqual(2);
    for (const { file, place } of offered) expect(open, `${file} puts a project in ~/${place}`).toContain(place);
  });
});
