import { describe, it, expect } from "vitest";
import { errorText, reportTime, statusReport } from "./statusReport";
import { isRoutineError, lastCheckLabel, routineFacts } from "./routineOutcome";
import type { Routine } from "./ipc";

describe("statusReport (#1898)", () => {
  it("is the whole message, then one line per fact it has", () => {
    expect(statusReport(" boom\nline two \n", [["Run", "Fix it\nwith a long brief"], ["Repo", null], ["Stage", "Implement"]])).toBe(
      "boom\nline two\n\nRun: Fix it\nStage: Implement",
    );
    expect(statusReport("boom", [])).toBe("boom");
  });

  it("dates a report in this Mac's time, with its offset", () => {
    expect(reportTime("2026-12-22T13:00:00Z")).toMatch(/^2026-12-2[123] \d\d:\d\d \(UTC[+-]\d\d:\d\d\)$/);
    const at = new Date(2026, 11, 22, 8, 5);
    expect(reportTime(at.getTime())).toContain("2026-12-22 08:05 (UTC");
    for (const none of [null, undefined, "", "not a date"]) expect(reportTime(none)).toBe("");
  });

  it("reads an error whole, without the backend's prefix", () => {
    expect(errorText("other: fatal: no remote\nhint: add one")).toBe("fatal: no remote\nhint: add one");
    expect(errorText(new Error("other: boom"))).toBe("boom");
  });
});

describe("a routine's outcome", () => {
  it("tells an error from a fire that had nothing to do", () => {
    for (const calm of ["dispatched", "condition not met", "workspace busy", "setup still running", "plan limit · resets 14:00", "interrupted: Octopush quit"]) {
      expect(isRoutineError(calm), calm).toBe(false);
    }
    expect(isRoutineError("workspace busy · workspace kept: it has a run")).toBe(false);
    for (const bad of ["condition error: exit 2 · gh: command not found", "setup failed: exit 1", "error: no such workspace", "workspace unavailable", "Monthly quota reached"]) {
      expect(isRoutineError(bad), bad).toBe(true);
    }
  });

  it("keeps when it was on the first line, and what was printed under it", () => {
    const r = { lastCheckedAt: new Date(Date.now() - 5 * 60_000).toISOString(), lastOutcome: "setup failed: exit 1 · b\na\nb" } as Routine;
    expect(lastCheckLabel(r)).toBe("setup failed: exit 1 · b · 5m ago\na\nb");
    expect(lastCheckLabel({ ...r, lastOutcome: null })).toBeNull();
  });

  it("names the routine, its repo and when", () => {
    const facts = routineFacts({ name: "Nightly" }, { name: "sample", path: "/code/sample" }, "2026-12-22T13:00:00Z");
    expect(facts.slice(0, 2)).toEqual([["Routine", "Nightly"], ["Repo", "sample (/code/sample)"]]);
    expect(facts[2][1]).toMatch(/^2026-12-/);
    expect(statusReport("x", routineFacts({ name: "Nightly" }, undefined, null))).toBe("x\n\nRoutine: Nightly");
  });
});
