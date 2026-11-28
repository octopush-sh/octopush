import { describe, it, expect } from "vitest";
import {
  ctaFor,
  recipeOrigin,
  postureLine,
  recipeChoices,
  recipePort,
  recipePromise,
  sameRecipe,
  shownCommand,
  withPort,
  type RecipeReport,
  type RunRecipe,
} from "./runRecipe";

const vite: RunRecipe = {
  kind: "web-dev",
  label: "Vite dev server",
  command: "npm run dev -- --port $OCTOPUSH_PORT",
  cwd: ".",
  port: "workspace",
  setup: "npm install",
  evidence: ['package.json at the workspace root has a "dev" script: vite'],
};
const page: RunRecipe = { kind: "static", label: "Static page: index.html", target: "index.html", cwd: ".", port: "workspace", evidence: [] };
const tests: RunRecipe = { kind: "tests", label: "Rust tests", command: "cargo test", cwd: "cli", evidence: [] };
const unknown: RunRecipe = { kind: "unknown", label: "Nothing Octopush can run yet", cwd: ".", evidence: ["No HTML page"] };

const report = (over: Partial<RecipeReport> = {}): RecipeReport => ({
  saved: null,
  suggested: null,
  savedError: null,
  inferred: [vite, tests],
  ports: { base: 40020, count: 10 },
  preview: null,
  posture: null,
  ...over,
});

describe("run recipes", () => {
  it("shows the exact line that runs, with the port in place", () => {
    expect(shownCommand(vite, 40020)).toBe("npm install && npm run dev -- --port 40020");
    // A CLI or test run starts from the root, so it says where it goes.
    expect(shownCommand(tests, 40020)).toBe("cd cli && cargo test");
    // A static site runs nothing.
    expect(shownCommand(page, 40020)).toBeNull();
    expect(shownCommand(unknown, null)).toBeNull();
  });

  it("replaces the placeholder as the backend does", () => {
    expect(withPort("a $OCTOPUSH_PORT ${OCTOPUSH_PORT} $OCTOPUSH_PORT_COUNT", 40020)).toBe("a 40020 40020 $OCTOPUSH_PORT_COUNT");
    expect(withPort("vite --port $OCTOPUSH_PORT", null)).toBe("vite --port $OCTOPUSH_PORT");
    expect(recipePort(vite, { base: 40020, count: 10 })).toBe(40020);
    expect(recipePort({ ...vite, port: 8080 }, { base: 40020, count: 10 })).toBe(8080);
    expect(recipePort(vite, null)).toBeNull();
  });

  it("offers the saved recipe first, never twice, and unknown only alone", () => {
    expect(recipeChoices(report())).toEqual([vite, tests]);
    const saved = { ...tests, evidence: ["Saved in .octopush/run.json"] };
    expect(recipeChoices(report({ saved }))).toEqual([saved, vite]);
    expect(sameRecipe(saved, tests)).toBe(true);
    expect(sameRecipe(vite, { ...vite, setup: undefined })).toBe(false);
    expect(recipeChoices(report({ inferred: [unknown] }))).toEqual([unknown]);
    expect(recipeChoices(report({ inferred: [unknown], saved }))).toEqual([saved]);
  });

  it("puts the repo's own run.json last and names it, never as saved", () => {
    const suggested = { ...tests, command: "cargo test --all", evidence: ["Suggested by the repo's .octopush/run.json"] };
    const r = report({ suggested });
    expect(recipeChoices(r)).toEqual([vite, tests, suggested]);
    expect(recipeOrigin(suggested, r)).toBe("suggested");
    expect(recipeOrigin(vite, r)).toBeNull();
    // Alone, it is what the dialog shows, and still says whose it is.
    const alone = report({ inferred: [unknown], suggested });
    expect(recipeChoices(alone)).toEqual([suggested]);
    expect(recipeOrigin(recipeChoices(alone)[0], alone)).toBe("suggested");
    // One that runs what an inferred recipe runs isn't offered twice.
    expect(recipeChoices(report({ suggested: { ...vite, evidence: [] } }))).toEqual([vite, tests]);
    const saved = { ...vite, evidence: ["You chose it in Octopush"] };
    expect(recipeOrigin(saved, report({ saved }))).toBe("saved");
  });

  it("names each kind's action as a phrase and says what it will do", () => {
    expect(ctaFor("static")).toBe("Serve it and open it");
    expect(ctaFor("web-dev")).toBe("Start it and open it");
    expect(ctaFor("cli")).toBe("Run it");
    expect(ctaFor("tests")).toBe("Run the tests");
    expect(recipePromise(page, 40020)).toContain("read-only on 127.0.0.1:40020");
    expect(recipePromise(vite, 40020)).toContain("port 40020 as OCTOPUSH_PORT and PORT");
    expect(recipePromise(unknown, null)).toBe("Octopush can't tell how to run this workspace yet.");
    expect(postureLine({ mode: "Ask first", sandboxed: true, shipsNothing: true })).toBe("Ask first · sandboxed · ships nothing");
    expect(postureLine(null)).toBeNull();
  });
});
