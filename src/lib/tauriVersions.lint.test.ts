import { describe, it, expect } from "vitest";

/**
 * `tauri build` stops when an `@tauri-apps` package and its Rust crate differ
 * in major or minor version, and CI never runs it, so a dependency update that
 * moves only one of the two would break the next release and nothing before it
 * (#1493). This reads both lockfiles and says so on the update itself.
 */
const npmLock = import.meta.glob("../../package-lock.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const cargoLock = import.meta.glob("../../src-tauri/Cargo.lock", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const line = (version: string) => version.split(".").slice(0, 2).join(".");

/** The npm packages with a crate beside them: `api` is `tauri`, and `plugin-x`
 *  is `tauri-plugin-x`. The CLI has none: it checks the others. */
function pairs(npm: string, cargo: string) {
  const crates = new Map([...cargo.matchAll(/^name = "([^"]+)"\r?\nversion = "([^"]+)"$/gm)].map((m) => [m[1], m[2]]));
  const packages = (JSON.parse(npm) as { packages: Record<string, { version?: string }> }).packages;
  return Object.entries(packages).flatMap(([path, { version }]) => {
    const name = /^node_modules\/@tauri-apps\/(api|plugin-[a-z0-9-]+)$/.exec(path)?.[1];
    if (!name || !version) return [];
    const crate = name === "api" ? "tauri" : `tauri-${name}`;
    return [{ npm: `@tauri-apps/${name}`, npmVersion: version, crate, crateVersion: crates.get(crate) }];
  });
}

const apart = (npm: string, cargo: string) =>
  pairs(npm, cargo)
    .filter((p) => !p.crateVersion || line(p.npmVersion) !== line(p.crateVersion))
    .map((p) => `${p.npm} ${p.npmVersion} and the crate ${p.crate} ${p.crateVersion ?? "(missing)"} must move in one PR`);

describe("Tauri's npm packages and crates", () => {
  it("are on the same major and minor version", () => {
    const [npm, cargo] = [Object.values(npmLock)[0], Object.values(cargoLock)[0]];
    const found = pairs(npm, cargo).map((p) => p.npm);
    expect(found).toContain("@tauri-apps/api");
    expect(found).toContain("@tauri-apps/plugin-dialog");
    expect(apart(npm, cargo)).toEqual([]);
  });

  it("are told apart by major and minor only, and a missing crate counts", () => {
    const npm = (api: string, dialog: string) =>
      JSON.stringify({
        packages: {
          "node_modules/@tauri-apps/api": { version: api },
          "node_modules/@tauri-apps/cli": { version: "9.9.9" },
          "node_modules/@tauri-apps/plugin-dialog": { version: dialog },
        },
      });
    const cargo = '[[package]]\nname = "tauri"\nversion = "2.13.1"\n\n[[package]]\nname = "tauri-plugin-dialog"\nversion = "2.9.0"\n';
    expect(apart(npm("2.13.0", "2.9.4"), cargo)).toEqual([]);
    expect(apart(npm("2.14.0", "2.9.0"), cargo)).toEqual(["@tauri-apps/api 2.14.0 and the crate tauri 2.13.1 must move in one PR"]);
    expect(apart(npm("2.13.0", "3.9.0"), cargo)).toEqual([
      "@tauri-apps/plugin-dialog 3.9.0 and the crate tauri-plugin-dialog 2.9.0 must move in one PR",
    ]);
    expect(apart(npm("2.13.0", "2.9.0"), cargo.replace("tauri-plugin-dialog", "other"))).toEqual([
      "@tauri-apps/plugin-dialog 2.9.0 and the crate tauri-plugin-dialog (missing) must move in one PR",
    ]);
  });
});
