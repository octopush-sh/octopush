import { describe, it, expect } from "vitest";
import {
  budgetClause,
  clockTime,
  filesExist,
  firstBuildOnItsOwn,
  isFirstBuild,
  launchablePipelines,
  proofTitle,
  sandboxClause,
} from "./firstBuild";
import type { BoundaryProofEntry, RunDetail } from "./ipc";

const proof = (proven: boolean): BoundaryProofEntry => ({
  kind: "boundary",
  proven,
  at: "2026-11-29T14:02:11Z",
  profile: "0123456789abcdef",
  probes: [
    { probe: "write_outside", label: "write a file outside the project", outcome: "refused", at: "t" },
    { probe: "connect", label: "connect to the internet", outcome: proven ? "refused" : "allowed", at: "t" },
  ],
});

const detail = (over: Partial<RunDetail>): RunDetail => ({ run: null, stages: [], ...over });

describe("firstBuild (#1318)", () => {
  it("knows a First build, and whether it still runs on its own", () => {
    expect(isFirstBuild(detail({}))).toBe(false);
    expect(isFirstBuild(detail({ firstBuild: true, posture: null }))).toBe(true);
    expect(firstBuildOnItsOwn(detail({ firstBuild: true, posture: null }))).toBe(false);
    expect(firstBuildOnItsOwn(detail({ firstBuild: true, posture: "first_build" }))).toBe(true);
    expect(firstBuildOnItsOwn(detail({ firstBuild: false, posture: "first_build" }))).toBe(false);
    expect(firstBuildOnItsOwn(undefined)).toBe(false);
  });

  it("reads the budget clause as spend of budget", () => {
    expect(budgetClause(0.31, 2)).toBe("$0.31 of $2.00");
    expect(budgetClause(0.31, null)).toBe("$0.31");
  });

  it("says the sandbox was proven, at what time, or that the rest goes step by step", () => {
    expect(sandboxClause(true, proof(true), "en-GB")).toBe(`sandbox proven ${clockTime("2026-11-29T14:02:11Z", "en-GB")}`);
    expect(clockTime("2026-11-29T14:02:11Z", "en-GB")).toMatch(/^\d{2}:\d{2}$/);
    expect(sandboxClause(true, null)).toBeNull();
    expect(sandboxClause(true, proof(false))).toBeNull();
    expect(sandboxClause(false, proof(true))).toBe("step by step");
    expect(clockTime("not a time")).toBe("");
  });

  it("lists each check of the proof in its title", () => {
    expect(proofTitle(proof(true))).toBe("write a file outside the project · refused\nconnect to the internet · refused");
    expect(proofTitle(null)).toBeUndefined();
  });

  it("names the files that exist", () => {
    expect(filesExist(3)).toBe("3 files exist");
    expect(filesExist(1)).toBe("1 file exists");
    expect(filesExist(0)).toBe("no files yet");
    expect(filesExist(null)).toBeNull();
  });

  it("keeps the First build crew out of the launcher and Routines", () => {
    const p = (name: string, isBuiltin: boolean) => ({ pipeline: { name, isBuiltin } });
    const list = [p("Greenfield", true), p("First build", true), p("First build", false)];
    expect(launchablePipelines(list)).toEqual([p("Greenfield", true), p("First build", false)]);
  });
});
