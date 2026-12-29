import { describe, it, expect } from "vitest";
import {
  briefTitle,
  costRow,
  crewNotes,
  diffFileCount,
  keptWhen,
  oneClick,
  opensAs,
  placeRow,
  primaryRecipe,
  templateMissed,
  templatePromise,
  runAtEnd,
  servesWithoutClick,
  windowUrl,
  WINDOW_QUERY,
} from "./resultCard";
import type { Run, RunStage } from "./ipc";
import type { RecipeReport, RunRecipe } from "./runRecipe";

const page: RunRecipe = { kind: "static", label: "Static page: index.html", target: "index.html", cwd: ".", port: "workspace", evidence: [] };
const vite: RunRecipe = { kind: "web-dev", label: "Vite dev server", command: "npm run dev -- --port $OCTOPUSH_PORT", cwd: ".", port: "workspace", evidence: [] };
const cli: RunRecipe = { kind: "cli", label: "Rust CLI: greet", command: "cargo run --quiet -- --help", cwd: ".", evidence: [] };
const unknown: RunRecipe = { kind: "unknown", label: "Nothing Octopush can run yet", cwd: ".", evidence: [] };

const report = (over: Partial<RecipeReport> = {}): RecipeReport => ({
  saved: null,
  suggested: null,
  savedError: null,
  inferred: [],
  ports: { base: 40020, count: 10 },
  preview: null,
  posture: null,
  ...over,
});

const stage = (over: Partial<RunStage>): RunStage => ({
  id: "s", runId: "r1", position: 0, role: "plan", agentModel: "m", substrate: "api",
  checkpoint: false, status: "pending", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
  diffSnapshot: null, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
  ...over,
} as RunStage);

const run = (over: Partial<Run> = {}): Run => ({
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "A landing page for a sample shop\nwith a menu", status: "running",
  costUsd: 0.62, baselineUsd: 1.1, referenceModel: null, linkedIssueKey: null, createdAt: "", finishedAt: null,
  budgetUsd: 2, detached: false, ...over,
});

describe("a template's clause on the receipt (#1320)", () => {
  const t = { id: "rest-api", name: "REST API", endsWith: "a local server you can call" };
  const api: RunRecipe = { kind: "web-dev", label: "REST API", command: "npm run dev", cwd: ".", port: "workspace", evidence: [] };
  it("is the template's own end, kept when the card offers its recipe", () => {
    expect(templatePromise(report({ expected: api, template: t }), api)).toEqual({ name: "REST API", endsWith: "a local server you can call", kind: null, kept: true, why: null });
    // The user chose another recipe here: the card's clause is that one's, not the template's.
    expect(templatePromise(report({ expected: api, template: t, saved: cli }), cli)).toBeNull();
    // A mismatch carries its one line.
    expect(templatePromise(report({ expectedMismatch: "x", template: { ...t, kind: "web-dev" } }), vite)).toEqual({
      name: "REST API", endsWith: "a local server you can call", kind: "web-dev", kept: false, why: "x",
    });
    // No template, or one this build no longer bundles: the card's own words.
    expect(templatePromise(report(), vite)).toBeNull();
    expect(templatePromise(report({ template: { ...t, endsWith: null } }), vite)).toBeNull();
  });
  it("names what was built by its own label, and never calls the promised kind something else", () => {
    // A landing page that became a Vite app: the recipe found, by name.
    expect(templateMissed(vite, "static", "why")).toBe("the crew built something else: Vite dev server");
    // A page, but in docs/; a server, but on Express: the same kind, so the reason, not "a page instead".
    const docs: RunRecipe = { ...page, label: "Static page: docs/index.html", cwd: "docs" };
    const why = "The Landing page template expected a static page, index.html at the workspace root, but there is no index.html.";
    expect(templateMissed(docs, "static", why)).toBe(why);
    const express: RunRecipe = { ...vite, label: "Express server", command: "npm run start" };
    expect(templateMissed(express, "web-dev", null)).toBe("it isn't run the way the template said");
    // Nothing found, or no recipe at all.
    expect(templateMissed(unknown, "static", why)).toBe("Octopush found no way to run what the crew built");
    expect(templateMissed(null, "static", why)).toBe("Octopush found no way to run what the crew built");
    // A template kind the report doesn't carry: the label.
    expect(templateMissed(cli, null, null)).toBe("the crew built something else: Rust CLI: greet");
  });
});

describe("what the card offers and what one click may run", () => {
  it("offers the dialog's first choice", () => {
    expect(primaryRecipe(null)).toBeNull();
    expect(primaryRecipe(report({ inferred: [vite, page] }))).toBe(vite);
    expect(primaryRecipe(report({ inferred: [unknown] }))).toBe(unknown);
    expect(primaryRecipe(report({ saved: cli, inferred: [vite] }))).toBe(cli);
  });

  it("offers a template's promised recipe before the inferred ones, never on one click unless it is a page (#1320)", () => {
    const api: RunRecipe = { kind: "web-dev", label: "REST API", command: "npm run dev", cwd: ".", port: "workspace", evidence: [] };
    const r = report({ expected: api, inferred: [vite] });
    expect(primaryRecipe(r)).toBe(api);
    // Not chosen here, so it goes through the dialog, like any recipe.
    expect(oneClick(api, r)).toBeNull();
    // The user's own choice still comes first.
    expect(primaryRecipe(report({ saved: cli, expected: api, inferred: [vite] }))).toBe(cli);
    // A promised static page runs no command: the same one-click terms as any page.
    const landing = { ...page, label: "Landing page" };
    expect(oneClick(landing, report({ expected: landing }))).toBe("automatic");
  });

  it("runs on one click only what is kept, or a static page, never a suggestion", () => {
    const r = report({ inferred: [vite, page] });
    expect(oneClick(vite, r)).toBeNull();
    expect(oneClick(page, r)).toBe("automatic");
    const kept = report({ saved: vite, inferred: [vite] });
    expect(oneClick(vite, kept)).toBe("kept");
    // One that downloads shows its confirm step every time, kept or not (#1314).
    const boot: RunRecipe = { ...vite, label: "Spring Boot (Maven)", command: "./mvnw spring-boot:run", downloads: ["Maven plugins and the project's dependencies"] };
    expect(oneClick(boot, report({ saved: boot, inferred: [boot] }))).toBeNull();
    expect(oneClick({ ...boot, downloads: [] }, report({ saved: { ...boot, downloads: [] } }))).toBe("kept");
    const suggested = report({ suggested: page });
    expect(oneClick(page, suggested)).toBeNull();
    expect(servesWithoutClick(page, suggested)).toBe(false);
    expect(oneClick(unknown, report({ inferred: [unknown] }))).toBeNull();
    expect(oneClick(null, r)).toBeNull();
    // A static page serves without a click; nothing else does.
    expect(servesWithoutClick(page, r)).toBe(true);
    expect(servesWithoutClick(vite, kept)).toBe(false);
  });
});

describe("the window's URL", () => {
  it("frames only the workspace's loopback preview, asking for the window's policy", () => {
    expect(windowUrl("http://127.0.0.1:40020/", 40020)).toBe(`http://127.0.0.1:40020/?${WINDOW_QUERY}`);
    expect(windowUrl("http://127.0.0.1:40020/site/my%20page.html", 40020)).toBe(`http://127.0.0.1:40020/site/my%20page.html?${WINDOW_QUERY}`);
    // Its own query and fragment are dropped: the window asks for one thing.
    expect(windowUrl("http://127.0.0.1:40020/?x=1#top", 40020)).toBe(`http://127.0.0.1:40020/?${WINDOW_QUERY}`);
    for (const bad of [
      "http://localhost:40020/",
      "https://127.0.0.1:40020/",
      "http://127.0.0.1:40021/",
      "http://127.0.0.1/",
      "http://evil.example:40020/",
      "http://user:pw@127.0.0.1:40020/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect(windowUrl(bad, 40020), bad).toBeNull();
    }
  });
});

describe("a Direct run's end", () => {
  const done = (position: number) => stage({ id: `s${position}`, position, status: "done" });
  it("is the last stage at its gate with every other done, or the run completed", () => {
    expect(runAtEnd(run(), [done(0), done(1), stage({ id: "s2", position: 2, status: "awaiting_checkpoint", startedAt: "t" })])).toBe(true);
    // Held before it started: its own pane says why.
    expect(runAtEnd(run(), [done(0), done(1), stage({ id: "s2", position: 2, status: "awaiting_checkpoint" })])).toBe(false);
    expect(runAtEnd(run({ status: "completed" }), [done(0), done(1), done(2)])).toBe(true);
    // An earlier gate, a running stage, a halt or an aborted run is not the end.
    expect(runAtEnd(run(), [done(0), stage({ id: "s1", position: 1, status: "awaiting_checkpoint" }), stage({ id: "s2", position: 2 })])).toBe(false);
    expect(runAtEnd(run(), [done(0), stage({ id: "s1", position: 1, status: "running" })])).toBe(false);
    expect(runAtEnd(run({ status: "failed" }), [done(0), stage({ id: "s1", position: 1, status: "failed" })])).toBe(false);
    expect(runAtEnd(run({ status: "aborted" }), [done(0), done(1)])).toBe(false);
    expect(runAtEnd(run(), [])).toBe(false);
    expect(runAtEnd(null, [done(0)])).toBe(false);
    // Order is by position, not by the list's order.
    expect(runAtEnd(run(), [stage({ id: "s1", position: 1, status: "awaiting_checkpoint", startedAt: "t" }), done(0)])).toBe(true);
  });

  it("counts the files of the latest stage's worktree diff", () => {
    const diff = "diff --git a/index.html b/index.html\n+x\ndiff --git a/style.css b/style.css\n+y\ndiff --git a/index.html b/index.html\n";
    expect(diffFileCount([stage({ position: 0, diffSnapshot: "diff --git a/a b/a\n" }), stage({ position: 1, diffSnapshot: diff })])).toBe(2);
    expect(diffFileCount([stage({ position: 0 })])).toBeNull();
  });

  it("counts files git quoted: an accent, a screenshot's narrow space", () => {
    const diff =
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"\n+x\n' +
      'diff --git "a/Shot 10.11\\342\\200\\257AM.png" "b/Shot 10.11\\342\\200\\257AM.png"\n' +
      "diff --git a/plain.ts b/plain.ts\n+y\n";
    expect(diffFileCount([stage({ position: 0, diffSnapshot: diff })])).toBe(3);
  });

  it("says what it cost against the budget, and when the total isn't complete", () => {
    const stages = [
      stage({ id: "a", position: 0, status: "done" }),
      stage({ id: "b", position: 1, status: "done", loopTargetPosition: 0, loopIterations: 1 }),
      stage({ id: "c", position: 2, status: "awaiting_checkpoint" }),
    ];
    expect(costRow(run(), stages)).toMatchObject({ value: "$0.62 of $2.00", how: "✓ 3 stages · 1 review loop", tone: "kept" });
    expect(costRow(run({ budgetUsd: null }), stages)).toMatchObject({ value: "$0.62 · no budget was set", tone: "plain" });
    expect(costRow(run({ costUsd: 2.5 }), stages)).toMatchObject({ how: "3 stages · 1 review loop · over the budget", tone: "warning" });
    const unpriced = [...stages, stage({ id: "d", position: 3, unpricedModel: true })];
    expect(costRow(run(), unpriced).tone).toBe("warning");
    expect(costRow(run(), unpriced).how).toContain("the total is incomplete");
  });

  it("says where it ran and the gates it stopped at, or that the place isn't known", () => {
    const gated = [
      stage({ id: "a", position: 0, status: "done", checkpoint: true }),
      stage({ id: "b", position: 1, status: "awaiting_checkpoint", checkpoint: true, refusedCalls: 2 }),
    ];
    expect(placeRow(gated, "sandbox", "worktree")).toMatchObject({
      value: "a sandbox for writes",
      how: "1 of 2 gates approved · the last waits for you · 2 tool calls refused",
      tone: "plain",
    });
    expect(placeRow(gated, null, "readonly").value).toBe("a sandbox for writes");
    expect(placeRow(gated, "none", "worktree").value).toBe("this Mac, without a sandbox");
    expect(placeRow(gated, null, null)).toMatchObject({ value: "not known for this workspace", title: undefined });
    const passed = gated.map((s) => ({ ...s, status: "done" as const, refusedCalls: 0 }));
    expect(placeRow(passed, "sandbox", null)).toMatchObject({ how: "✓ you approved each gate", tone: "kept" });
    expect(placeRow([stage({ status: "done" })], "sandbox", null).how).toBe("no gates: it didn't stop for you");
  });

  it("titles the card with the brief's first line", () => {
    expect(briefTitle("\n  A landing page  \nmore")).toBe("A landing page");
    expect(briefTitle("x".repeat(200))).toHaveLength(120);
  });
});

describe("the crew's own lists", () => {
  it("reads what the README says was verified and what wasn't, verbatim", () => {
    const readme = [
      "# Sample shop",
      "## How to run it",
      "- open index.html",
      "## What I verified",
      "- the page loads and every link resolves",
      "* the menu has three items",
      "## What I could NOT verify",
      "1. the contact form sends nothing yet",
      "2. it was not tested on a phone",
      "## Notes",
      "- unrelated",
    ].join("\n");
    expect(crewNotes(readme)).toEqual({
      checked: ["the page loads and every link resolves", "the menu has three items"],
      notChecked: ["the contact form sends nothing yet", "it was not tested on a phone"],
    });
    expect(crewNotes("## Not verified\n- a\n## Verified\n- b")).toEqual({ checked: ["b"], notChecked: ["a"] });
    expect(crewNotes("no headings\n- a")).toEqual({ checked: [], notChecked: [] });
    const many = `## Verified\n${Array.from({ length: 10 }, (_, i) => `- item ${i} ${"x".repeat(300)}`).join("\n")}`;
    const notes = crewNotes(many);
    expect(notes.checked).toHaveLength(6);
    expect(notes.checked[0]).toHaveLength(200);
  });
});

describe("the Recent list's line", () => {
  it("says when a recipe was kept and what it opens as", () => {
    const now = new Date(2026, 10, 28, 15, 0);
    const at = (d: Date) => Math.floor(d.getTime() / 1000);
    expect(keptWhen(at(new Date(2026, 10, 28, 9, 0)), now)).toBe("kept today");
    expect(keptWhen(at(new Date(2026, 10, 27, 23, 0)), now)).toBe("kept yesterday");
    expect(keptWhen(at(new Date(2026, 10, 25, 12, 0)), now)).toBe("kept 3 days ago");
    expect(keptWhen(at(new Date(2026, 9, 2, 12, 0)), now)).toBe("kept on 2 Oct");
    expect(keptWhen(null, now)).toBe("kept");
    expect(keptWhen(0, now)).toBe("kept");
    expect(opensAs("static")).toBe("a page");
    expect(opensAs("tests")).toBe("its tests");
  });
});
