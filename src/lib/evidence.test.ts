import { describe, expect, it } from "vitest";
import { evidenceItems, fmtRan, runContradiction, unbackedPrefill } from "./evidence";
import type { RunStage, StageEvidence } from "./ipc";

const ran = (over: Partial<StageEvidence["checks"][number]> = {}) => ({
  class: "test" as const,
  command: "npm test",
  result: "passed" as const,
  ms: 41_000,
  beforeEdit: false,
  ...over,
});

describe("evidence line", () => {
  it("says what ran, how it went and how long", () => {
    const ev: StageEvidence = {
      checks: [ran(), ran({ class: "build", command: "npm run build", ms: null }), ran({ class: "install", command: "npm ci" })],
      unbacked: [{ class: "lint", state: "not_run" }],
    };
    const items = evidenceItems(ev);
    expect(items.map((i) => i.text)).toEqual(["tests ✓ 41s", "build ✓", "lint — claimed, not run"]);
    expect(items.map((i) => i.contradicted)).toEqual([false, false, true]);
    expect(items[0].title).toBe("Last run: npm test");
  });

  it("names a failed, timed-out, backgrounded or stale run", () => {
    expect(evidenceItems({ checks: [ran({ result: "failed", ms: 125_000 })], unbacked: [] })[0].text).toBe("tests ✕ 2m 5s");
    expect(evidenceItems({ checks: [ran({ result: "timed_out" })], unbacked: [] })[0].text).toBe("tests timed out");
    expect(evidenceItems({ checks: [ran({ result: "backgrounded" })], unbacked: [] })[0].text).toBe("tests in background");
    expect(evidenceItems({ checks: [ran({ beforeEdit: true })], unbacked: [] })[0].text).toBe("tests ✓ 41s before the last edit");
  });

  it("says a refused command never ran, not that it failed", () => {
    const [item] = evidenceItems({ checks: [ran({ result: "refused" })], unbacked: [] });
    expect(item.text).toBe("tests refused");
    expect(item.title).toBe("Refused before it ran: npm test");
    const [claimed] = evidenceItems({ checks: [ran({ result: "refused" })], unbacked: [{ class: "test", state: "not_run" }] });
    expect(claimed.text).toBe("tests — claimed, not run");
    expect(claimed.title).toContain("Refused before it ran: npm test");
  });

  it("puts a contradicted claim in place of the run it contradicts", () => {
    const ev: StageEvidence = { checks: [ran({ result: "failed" })], unbacked: [{ class: "test", state: "last_failed" }] };
    const [item] = evidenceItems(ev);
    expect(item.text).toBe("tests — claimed, but last run failed");
    expect(item.title).toContain("npm test");
  });

  it("has nothing to say without evidence", () => {
    expect(evidenceItems(null)).toEqual([]);
    expect(evidenceItems({ checks: [ran({ class: "install" })], unbacked: [] })).toEqual([]);
  });

  it("rounds a duration and hides one under a second", () => {
    expect(fmtRan(null)).toBe("");
    expect(fmtRan(400)).toBe("");
    expect(fmtRan(60_000)).toBe(" 1m");
  });
});

describe("unbackedPrefill", () => {
  it("asks for the checks the hand-off only claims", () => {
    expect(unbackedPrefill({ checks: [], unbacked: [{ class: "test", state: "not_run" }] })).toBe(
      "Run the tests and show the result.",
    );
    expect(
      unbackedPrefill({ checks: [], unbacked: [{ class: "build", state: "last_failed" }, { class: "test", state: "not_run" }] }),
    ).toBe("Run the tests and the build, and show the results.");
    expect(unbackedPrefill({ checks: [ran()], unbacked: [] })).toBe("");
    expect(unbackedPrefill(null)).toBe("");
  });
});

describe("runContradiction", () => {
  it("names the first stage whose claim isn't backed", () => {
    const stage = (customName: string, evidence: StageEvidence | null) =>
      ({ role: "implement", customName, evidence }) as unknown as RunStage;
    expect(runContradiction([stage("Plan", null), stage("Build it", { checks: [ran()], unbacked: [] })])).toBeNull();
    expect(
      runContradiction([stage("Build it", { checks: [], unbacked: [{ class: "test", state: "not_run" }] })]),
    ).toBe("Build it: tests claimed, not run");
  });
});
