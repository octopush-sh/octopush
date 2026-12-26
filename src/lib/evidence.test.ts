import { describe, expect, it } from "vitest";
import cases from "../../src-tauri/tests/fixtures/evidence/cases.json";
import { evidenceItems, fmtRan, runContradiction, unbackedPrefill } from "./evidence";
import type { CheckClass, ClaimState, RunStage, StageCheck, StageEvidence } from "./ipc";

const ran = (over: Partial<StageCheck> = {}): StageCheck => ({
  class: "test",
  command: "npm test",
  result: "passed",
  ms: 41_000,
  beforeEdit: false,
  ...over,
});

const claim = (cls: CheckClass, state: ClaimState) => ({ class: cls, state });

describe("the shared cases (src-tauri/tests/fixtures/evidence/cases.json)", () => {
  // The Rust side checks that each journal gives this evidence.
  it.each(cases.handOffs.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const items = evidenceItems(c.evidence as StageEvidence);
    expect(items.map((i) => i.text)).toEqual(c.line);
    expect(items.filter((i) => i.contradicted).map((i) => i.key)).toEqual(c.contradicted);
  });

  it("cover every class, result and claim state both sides know", () => {
    const evidence = cases.handOffs.map((c) => c.evidence as StageEvidence);
    const checks = evidence.flatMap((e) => e.checks);
    const claims = evidence.flatMap((e) => e.unbacked);
    const all = <T extends string>(seen: T[], known: Record<T, true>) => expect(new Set(seen)).toEqual(new Set(Object.keys(known)));
    all<CheckClass>([...checks.map((c) => c.class), ...claims.map((c) => c.class)], { test: true, build: true, lint: true, types: true });
    all<StageCheck["result"]>(checks.map((c) => c.result), {
      passed: true, failed: true, timed_out: true, backgrounded: true, refused: true, unknown: true,
    });
    all<ClaimState>(claims.map((c) => c.state), { not_run: true, stale: true, last_failed: true, unknown: true });
  });
});

describe("evidence line", () => {
  it("keeps the time apart from the words", () => {
    const [item] = evidenceItems({ checks: [ran({ beforeEdit: true })], unbacked: [] });
    expect([item.said, item.time, item.after]).toEqual(["tests ✓", "41s", "before the last edit"]);
  });

  it("names the command in the tooltip, and says what the journal can't tell", () => {
    const title = (checks: StageCheck[], state?: ClaimState) =>
      evidenceItems({ checks, unbacked: state ? [claim("test", state)] : [] })[0].title;
    expect(title([ran()])).toBe("Last run: npm test");
    expect(title([ran({ result: "refused" })])).toBe("Refused before it ran: npm test");
    expect(title([ran({ result: "unknown" })])).toContain("Last run: npm test. Its journal can't prove");
    expect(title([ran({ beforeEdit: true })], "stale")).toContain("a file changed after the last run. Last run: npm test");
    expect(title([ran({ result: "failed" })], "last_failed")).toContain("but the last run didn't. Last run: npm test");
  });

  it("says why a result is unknown, when the journal can say", () => {
    const title = (over: Partial<StageCheck>, state?: ClaimState) =>
      evidenceItems({ checks: [ran({ result: "unknown", ...over })], unbacked: state ? [claim("test", state)] : [] })[0].title;
    expect(title({ why: "piped" })).toBe("Last run: npm test. It was piped, so the command's exit status isn't the check's own.");
    expect(title({ why: "background" })).toBe("Last run: npm test. It ran in the background, so its result never came back.");
    expect(title({ why: "unread" })).toBe("Last run: npm test. Its result couldn't be read.");
    expect(title({})).toBe("Last run: npm test. Its journal can't prove how that went for the final code.");
    expect(title({ result: "backgrounded" })).toBe("Last run: npm test. It ran in the background, so its result never came back.");
    // The claim's tooltip carries it too.
    expect(title({ why: "piped" }, "unknown")).toBe(
      "The hand-off says the tests passed. Last run: npm test. It was piped, so the command's exit status isn't the check's own.",
    );
    // The line itself stays as it was.
    expect(evidenceItems({ checks: [ran({ result: "unknown", why: "piped" })], unbacked: [] })[0].text).toBe("tests — result unknown");
  });

  it("reads the reason the shared cases give a piped check", () => {
    const why = cases.handOffs.flatMap((c) => (c.evidence as StageEvidence).checks).filter((c) => c.why);
    expect(why.map((c) => [c.result, c.why])).toEqual([["unknown", "piped"]]);
  });

  it("says no command ran only when that is so", () => {
    const none = "The stage ran no command for the tests.";
    const title = (checks: StageCheck[], state: ClaimState) => evidenceItems({ checks, unbacked: [claim("test", state)] })[0].title;
    expect(title([], "not_run")).toContain(none);
    expect(title([], "unknown")).not.toContain(none);
    expect(title([], "unknown")).toContain("may have included the tests");
    expect(title([ran({ result: "unknown" })], "unknown")).not.toContain(none);
    expect(title([ran({ result: "refused" })], "not_run")).toContain("Refused before it ran: npm test");
  });

  it("has nothing to say without evidence", () => {
    expect(evidenceItems(null)).toEqual([]);
    expect(evidenceItems({ checks: [], unbacked: [] })).toEqual([]);
  });

  it("rounds a duration and hides one under a second", () => {
    expect(fmtRan(null)).toBe("");
    expect(fmtRan(400)).toBe("");
    expect(fmtRan(41_200)).toBe("41s");
    expect(fmtRan(60_000)).toBe("1m");
    expect(fmtRan(125_000)).toBe("2m 5s");
  });
});

describe("unbackedPrefill", () => {
  it("asks for the checks the journal contradicts", () => {
    expect(unbackedPrefill({ checks: [], unbacked: [claim("test", "not_run")] })).toBe("Run the tests and show the result.");
    expect(unbackedPrefill({ checks: [], unbacked: [claim("types", "stale"), claim("test", "last_failed")] })).toBe(
      "Run the tests and the type checks, and show the results.",
    );
    expect(unbackedPrefill({ checks: [ran()], unbacked: [] })).toBe("");
    expect(unbackedPrefill(null)).toBe("");
  });

  it("asks for nothing when the result is only unknown", () => {
    expect(unbackedPrefill({ checks: [], unbacked: [claim("test", "unknown")] })).toBe("");
  });
});

describe("runContradiction", () => {
  const stage = (customName: string, evidence: StageEvidence | null) => ({ role: "implement", customName, evidence }) as unknown as RunStage;

  it("names the first stage whose claim is contradicted, never one that is unknown", () => {
    const backed = stage("Build it", { checks: [ran()], unbacked: [] });
    const unknown = stage("Check it", { checks: [], unbacked: [claim("test", "unknown")] });
    const wrong = stage("Fix it", { checks: [], unbacked: [claim("lint", "unknown"), claim("test", "not_run")] });
    expect(runContradiction([stage("Plan", null), backed, unknown])).toBeNull();
    expect(runContradiction([backed, unknown, wrong])).toBe("Fix it: tests claimed, not run");
  });
});
