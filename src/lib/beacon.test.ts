import { describe, it, expect } from "vitest";
import { nearestVisibleAncestor, beaconAnchor, fleetBeacon } from "./beacon";

const running = { status: "running" } as any;

describe("beaconAnchor — exactly one brass beacon", () => {
  it("a pending decision outranks the running stage", () => {
    expect(
      beaconAnchor({ run: running, blockedStage: { id: "g" } as any, runningStage: { id: "s" } as any, launcherReady: true }),
    ).toEqual({ kind: "decision" });
  });

  it("a draft run's launch CTA is the decision", () => {
    expect(
      beaconAnchor({ run: { status: "draft" } as any, blockedStage: null, runningStage: null, launcherReady: false }),
    ).toEqual({ kind: "decision" });
  });

  it("with no decision pending, the running stage carries the beacon", () => {
    expect(
      beaconAnchor({ run: running, blockedStage: null, runningStage: { id: "s2" } as any, launcherReady: false }),
    ).toEqual({ kind: "stage", stageId: "s2" });
  });

  it("a terminal run is calm even with a failed stage row", () => {
    expect(
      beaconAnchor({ run: { status: "failed" } as any, blockedStage: { id: "x" } as any, runningStage: null, launcherReady: false }),
    ).toBeNull();
  });

  it("no run: the launcher CTA pulses only when ready", () => {
    expect(beaconAnchor({ run: null, blockedStage: null, runningStage: null, launcherReady: true })).toEqual({ kind: "launcher" });
    expect(beaconAnchor({ run: null, blockedStage: null, runningStage: null, launcherReady: false })).toBeNull();
  });

  it("a paused run with a blocked stage still surfaces the decision", () => {
    expect(
      beaconAnchor({ run: { status: "paused" } as any, blockedStage: { id: "g" } as any, runningStage: null, launcherReady: false }),
    ).toEqual({ kind: "decision" });
  });

  it("a paused run with a running stage and no block keeps the stage beacon", () => {
    expect(
      beaconAnchor({ run: { status: "paused" } as any, blockedStage: null, runningStage: { id: "s3" } as any, launcherReady: false }),
    ).toEqual({ kind: "stage", stageId: "s3" });
  });

  it("a run waiting for its Claude plan to reset never takes the beacon", () => {
    const run = { status: "paused" } as any;
    const blocked = { id: "halted", error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" };
    expect(beaconAnchor({ run, blockedStage: blocked, runningStage: null, launcherReady: false, planWaiting: true })).toBeNull();
    // Once the director must resume it (cap reached, budget spent, resume off), it is a decision again.
    expect(beaconAnchor({ run, blockedStage: blocked, runningStage: null, launcherReady: false, planWaiting: false })).toEqual({ kind: "decision" });
  });

  it("a sibling's real halt or gate beside a plan wait still takes the beacon", () => {
    const run = { status: "paused" } as any;
    const halt = { id: "halted", error: "the build broke" };
    const gate = { id: "gate", error: null };
    expect(beaconAnchor({ run, blockedStage: halt, runningStage: null, launcherReady: false, planWaiting: true })).toEqual({ kind: "decision" });
    expect(beaconAnchor({ run, blockedStage: gate, runningStage: null, launcherReady: false, planWaiting: true })).toEqual({ kind: "decision" });
  });
});

describe("nearestVisibleAncestor", () => {
  const project = (folded: boolean) => ({ id: "project", folded });
  const group = (folded: boolean) => ({ id: "group", folded });

  it("is null when nothing is folded: the owner carries its own signal", () => {
    expect(nearestVisibleAncestor([project(false), group(false)])).toBeNull();
    expect(nearestVisibleAncestor([])).toBeNull();
  });

  it("is the folded group inside an open project", () => {
    expect(nearestVisibleAncestor([project(false), group(true)])?.id).toBe("group");
  });

  it("is the outermost folded container, the only one still on screen", () => {
    expect(nearestVisibleAncestor([project(true), group(true)])?.id).toBe("project");
    expect(nearestVisibleAncestor([project(true), group(false)])?.id).toBe("project");
  });
});

describe("fleetBeacon — the fleet scope's one beacon (#1686)", () => {
  it("a needs-you card outranks a hand-off waiting to begin", () => {
    expect(fleetBeacon(2, 3)).toBe("needs-you");
  });

  it("with nobody needing you, the oldest hand-off holds it", () => {
    expect(fleetBeacon(0, 1)).toBe("waiting");
  });

  it("an empty floor is calm", () => {
    expect(fleetBeacon(0, 0)).toBeNull();
  });
});
