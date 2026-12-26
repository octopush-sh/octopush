import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const { pushToastMock } = vi.hoisted(() => ({ pushToastMock: vi.fn() }));
vi.mock("../components/Toasts", () => ({ pushToast: pushToastMock }));

vi.mock("../lib/ipc", async () => {
  const actual = await vi.importActual<any>("../lib/ipc");
  return {
    ...actual,
    ipc: {
      listRuns: vi.fn(),
      getRun: vi.fn(),
      createRun: vi.fn(),
      startRun: vi.fn(),
      resolveCheckpoint: vi.fn(),
      abortRun: vi.fn(),
      stopStage: vi.fn(),
      updateRunStage: vi.fn(),
      rerunFromStage: vi.fn(),
      listRunsSettledSince: vi.fn(),
    },
  };
});

import { ipc, type Run, type RunStage } from "../lib/ipc";
import { useRunsStore, EMPTY_RUNS, prefilledTask, forgetPendingDecisions } from "./runsStore";
import { useGateCommentsStore } from "./gateCommentsStore";
import { gateKey } from "../lib/gateComments";
import { listen } from "@tauri-apps/api/event";

// The store subscribes at import; `beforeEach` clears the mock's calls.
const onRunError = (listen as any).mock.calls.find((c: any[]) => c[0] === "run://error")[1] as (ev: {
  payload: { runId: string; error: string };
}) => void;

const RUN: Run = {
  id: "r1", workspaceId: "w1", pipelineId: "p1", task: "t", status: "running",
  costUsd: 0.05, baselineUsd: 0.2, referenceModel: "m", linkedIssueKey: null,
  createdAt: "t", finishedAt: null, budgetUsd: null,
  detached: false,
};
const STAGE: RunStage = {
  id: "st1", runId: "r1", position: 0, role: "plan", agentModel: "m", substrate: "api",
  checkpoint: false, status: "running", inputTokens: 0, outputTokens: 0, costUsd: 0,
  artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
  diffSnapshot: null, parents: [], tools: null, customName: null, instructions: null,
  sessionId: null, baselineCommit: null, escalated: false,
};

describe("runsStore", () => {
  beforeEach(() => {
    useRunsStore.setState({
      runsByWs: {}, loadedByWs: {}, activeRunIdByWs: {}, detailByRun: {}, selectedStageByRun: {},
      selectedRunIdByWs: {}, liveByStage: {}, settledAt: {}, statusSince: {},
      awayRunIds: [], awayStatus: "idle",
    });
    vi.clearAllMocks();
    forgetPendingDecisions();
    useRunsStore.setState({ runErrors: {}, approvingGates: {} });
  });

  it("resolve toasts a refusal calmly and still refreshes the run", async () => {
    (ipc.resolveCheckpoint as any).mockRejectedValue("This stage was already decided — refresh to see what's waiting.");
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [STAGE] });
    await expect(
      useRunsStore.getState().resolve("r1", "st-stale", "approve"),
    ).resolves.toBe(false);
    expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("r1", "st-stale", "approve", undefined);
    expect(pushToastMock).toHaveBeenCalledTimes(1);
    expect(pushToastMock.mock.calls[0][0]).toMatchObject({ level: "info" });
    expect(pushToastMock.mock.calls[0][0].body).toContain("already decided");
    expect(ipc.getRun).toHaveBeenCalledWith("r1");
  });

  it("resolve sends the named stage and its options to the backend", async () => {
    (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [STAGE] });
    await expect(
      useRunsStore.getState().resolve("r1", "st2", "reject", { feedback: "tighten it", maxTurnsOverride: 40 }),
    ).resolves.toBe(true);
    expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("r1", "st2", "reject", { feedback: "tighten it", maxTurnsOverride: 40 });
  });

  describe("approveWithComments (#957)", () => {
    const gate: RunStage = { ...STAGE, id: "plan", status: "awaiting_checkpoint", finishedAt: "f1" };
    const impl: RunStage = { ...STAGE, id: "impl", position: 1, role: "implement", status: "pending", instructions: "Keep it small." };
    const comments = [{ id: "c1", quote: "Step 2", note: "Behind a flag.", at: 0, len: 6 }];
    const seed = () => {
      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [gate, impl] } } as any });
      useGateCommentsStore.setState({ byGate: { [gateKey(gate)]: comments } });
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [gate, impl] });
    };

    it("appends the comments to the next stage's instructions, approves, then clears them", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      // The comments are still there while the approve is in flight.
      let duringApprove: unknown;
      (ipc.resolveCheckpoint as any).mockImplementation(async () => {
        duringApprove = useGateCommentsStore.getState().byGate[gateKey(gate)];
        // Applied: the refresh that follows shows the gate decided.
        (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, status: "done" }, impl] });
      });
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      const [, stageId, patch] = (ipc.updateRunStage as any).mock.calls[0];
      expect(stageId).toBe("impl");
      expect(patch.instructions).toMatch(/^Keep it small\.\n\n\[Director's comments from the gate of stage 1, for this pass only\]\nThe director approved Plan with these comments/);
      expect(patch.instructions).toContain('1. On "Step 2":\n   Behind a flag.');
      expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("r1", "plan", "approve", undefined);
      expect(duringApprove).toEqual(comments);
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toBeUndefined();
    });

    it("approves nothing and keeps the comments when the next stage refuses them", async () => {
      seed();
      (ipc.updateRunStage as any).mockRejectedValue("implement has already started");
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect(ipc.resolveCheckpoint).not.toHaveBeenCalled();
      expect(pushToastMock.mock.calls[0][0].title).toBe("Not approved yet");
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
    });

    it("a second call while the first is in flight does nothing: one approve, the guidance stays", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      // The first approve goes through; any later one would be refused as already decided.
      let release!: () => void;
      (ipc.resolveCheckpoint as any)
        .mockImplementationOnce(() => new Promise<void>((r) => { release = r; }))
        .mockRejectedValue("This stage was already decided — refresh to see what's waiting.");
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, status: "done" }, impl] });
      const first = useRunsStore.getState().approveWithComments("r1", "plan", comments);
      const second = useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect(useRunsStore.getState().approvingGates["r1:plan"]).toBe(true);
      await second;
      await vi.waitFor(() => expect(ipc.resolveCheckpoint).toHaveBeenCalledTimes(1));
      release();
      await first;
      expect(ipc.resolveCheckpoint).toHaveBeenCalledTimes(1);
      // Written once, never taken back: the next stage runs with the comments.
      expect((ipc.updateRunStage as any).mock.calls).toHaveLength(1);
      expect((ipc.updateRunStage as any).mock.calls[0][2].instructions).toContain("Behind a flag.");
      expect(pushToastMock).not.toHaveBeenCalled();
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toBeUndefined();
      expect(useRunsStore.getState().approvingGates["r1:plan"]).toBeUndefined();
    });

    it("a refusal that says the gate was already decided leaves the guidance in place", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      (ipc.resolveCheckpoint as any).mockRejectedValue("This stage was already decided — refresh to see what's waiting.");
      // After the refresh the gate is no longer waiting: it was approved elsewhere.
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, status: "done" }, impl] });
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect((ipc.updateRunStage as any).mock.calls).toHaveLength(1);
      expect(pushToastMock.mock.calls.map((c: any[]) => c[0].title)).toEqual(["Nothing changed"]);
    });

    it("the same when the gate parked again on a new attempt", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      (ipc.resolveCheckpoint as any).mockRejectedValue("refused");
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, finishedAt: "f2" }, impl] });
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect((ipc.updateRunStage as any).mock.calls).toHaveLength(1);
    });

    it("a stage refusing the edit because the gate was already decided is not \"Not approved yet\"", async () => {
      seed();
      (ipc.updateRunStage as any).mockRejectedValue("implement has already started");
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, status: "done" }, { ...impl, status: "running", startedAt: "t" }] });
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect(ipc.resolveCheckpoint).not.toHaveBeenCalled();
      expect(pushToastMock.mock.calls.map((c: any[]) => c[0].title)).toEqual(["Nothing changed"]);
    });

    it("takes the guidance back out and keeps the comments when the approve is refused and the gate still waits", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      (ipc.resolveCheckpoint as any).mockRejectedValue("This stage was already decided — refresh to see what's waiting.");
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      const calls = (ipc.updateRunStage as any).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][2].instructions).toContain("Behind a flag.");
      // Back to the stage's own instructions.
      expect(calls[1]).toEqual(["r1", "impl", { instructions: "Keep it small." }]);
      expect(pushToastMock.mock.calls[0][0].title).toBe("Nothing changed");
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
    });

    it("a stage that had no instructions gets none back when the approve is refused", async () => {
      seed();
      const bare = { ...impl, instructions: null };
      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [gate, bare] } } as any });
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      (ipc.resolveCheckpoint as any).mockRejectedValue("refused");
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect((ipc.updateRunStage as any).mock.calls[1]).toEqual(["r1", "impl", { instructions: null }]);
    });

    it("a second pass replaces the first pass's guidance; an approve without comments takes it out", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      const first = (ipc.updateRunStage as any).mock.calls[0][2].instructions as string;

      // The plan ran again (a new attempt) and the next stage is pending once more, still holding the old guidance.
      const again = { ...gate, finishedAt: "f2" };
      const carried = { ...impl, instructions: first };
      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [again, carried] } } as any });
      await useRunsStore.getState().approveWithComments("r1", "plan", [{ id: "c2", quote: "Step 5", note: "Skip it.", at: 3, len: 6 }]);
      const second = (ipc.updateRunStage as any).mock.calls[1][2].instructions as string;
      expect(second).toContain("Skip it.");
      expect(second).not.toContain("Behind a flag.");
      expect(second.match(/for this pass only/g)).toHaveLength(1);

      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [again, { ...impl, instructions: second }] } } as any });
      await useRunsStore.getState().approveWithComments("r1", "plan", []);
      expect((ipc.updateRunStage as any).mock.calls[2]).toEqual(["r1", "impl", { instructions: "Keep it small." }]);
      expect(ipc.resolveCheckpoint).toHaveBeenCalledTimes(3);
    });

    it("an approve without comments or stale guidance edits no stage", async () => {
      seed();
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      await useRunsStore.getState().approveWithComments("r1", "plan", []);
      expect(ipc.updateRunStage).not.toHaveBeenCalled();
      expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("r1", "plan", "approve", undefined);
    });

    it("with no stage left to take them, an approve that went through sets the comments aside", async () => {
      seed();
      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [gate] } } as any });
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [gate] });
      (ipc.resolveCheckpoint as any).mockRejectedValueOnce("refused");
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, status: "done" }] });
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect(ipc.updateRunStage).not.toHaveBeenCalled();
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toBeUndefined();
    });

    // Without detached runs the backend accepts the decision, applies it in
    // the background and reports a refusal as `run://error`.
    it("resolveGate keeps the comments when the run refuses the decision after accepting it", async () => {
      seed();
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      await useRunsStore.getState().resolveGate("r1", "plan", "send_back", { feedback: "fb" });
      // Accepted, not yet applied: the gate still waits, so nothing is cleared yet.
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
      useRunsStore.getState().noteRunError("r1", "run is already executing");
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
      expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({
        title: "Nothing changed",
        body: "run is already executing. Your comments are still on the gate.",
      }));
      // Settled: the stage moving later (another decision) is not this one's doing.
      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [{ ...gate, status: "pending", finishedAt: null }, impl] } } as any });
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
    });

    it("resolveGate clears them once the stage moved, and an older error is not taken for a refusal", async () => {
      seed();
      useRunsStore.getState().noteRunError("r1", "old");
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      await useRunsStore.getState().resolveGate("r1", "plan", "reject", { feedback: "fb" });
      useRunsStore.setState({ selectedStageByRun: {} });
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
      useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [{ ...gate, status: "pending", finishedAt: null }, impl] } } as any });
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toBeUndefined();
      expect(pushToastMock).not.toHaveBeenCalled();
    });

    it("an approve the run refuses after accepting it takes the guidance back and keeps the comments", async () => {
      seed();
      (ipc.updateRunStage as any).mockResolvedValue(undefined);
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      await useRunsStore.getState().approveWithComments("r1", "plan", comments);
      expect((ipc.updateRunStage as any).mock.calls).toHaveLength(1);
      useRunsStore.getState().noteRunError("r1", "run is already executing");
      await vi.waitFor(() => expect((ipc.updateRunStage as any).mock.calls).toHaveLength(2));
      expect((ipc.updateRunStage as any).mock.calls[1]).toEqual(["r1", "impl", { instructions: "Keep it small." }]);
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);
    });

    it("resolveGate clears the gate's comments only when the reject or send-back went through", async () => {
      seed();
      (ipc.resolveCheckpoint as any).mockRejectedValueOnce("run is already executing");
      await useRunsStore.getState().resolveGate("r1", "plan", "send_back", { feedback: "fb" });
      expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("r1", "plan", "send_back", { feedback: "fb" });
      expect(pushToastMock.mock.calls[0][0].title).toBe("Nothing changed");
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toEqual(comments);

      // The refresh after a decision shows the stage's next attempt: the key read before it is the one cleared.
      (ipc.resolveCheckpoint as any).mockResolvedValue(undefined);
      (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...gate, status: "pending", finishedAt: null }, impl] });
      await useRunsStore.getState().resolveGate("r1", "plan", "reject", { feedback: "fb" });
      expect(useGateCommentsStore.getState().byGate[gateKey(gate)]).toBeUndefined();
    });
  });

  it("appendEntry accumulates structured entries per stage and caps the buffer", () => {
    const s = useRunsStore.getState();
    s.appendEntry("st1", { kind: "text", text: "first" });
    s.appendEntry("st1", { kind: "tool", tool: "Edit", hint: "src/x.rs" });
    const e = useRunsStore.getState().getLiveEntries("st1");
    expect(e).toEqual([
      { kind: "text", text: "first" },
      { kind: "tool", tool: "Edit", hint: "src/x.rs" },
    ]);
    // a different stage keeps its own buffer
    s.appendEntry("st2", { kind: "notice", text: "other" });
    expect(useRunsStore.getState().getLiveEntries("st2")).toHaveLength(1);
    // bounded to the most recent 200
    for (let i = 0; i < 250; i++) useRunsStore.getState().appendEntry("st1", { kind: "text", text: `L${i}` });
    const capped = useRunsStore.getState().getLiveEntries("st1");
    expect(capped.length).toBe(200);
    expect(capped[capped.length - 1]).toEqual({ kind: "text", text: "L249" });
  });

  it("clearLog drops a stage's buffer so a re-run starts fresh", () => {
    const s = useRunsStore.getState();
    s.appendEntry("st1", { kind: "text", text: "old" });
    s.clearLog("st1");
    expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([]);
  });

  it("hydrateLog fills an empty stage buffer from the persisted log", () => {
    useRunsStore.getState().hydrateLog("st1", [
      { kind: "text", text: "restored" },
      { kind: "tool", tool: "Edit", hint: "src/x.rs" },
    ]);
    expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([
      { kind: "text", text: "restored" },
      { kind: "tool", tool: "Edit", hint: "src/x.rs" },
    ]);
  });

  it("hydrateLog never clobbers a non-empty (live) buffer", () => {
    useRunsStore.getState().appendEntry("st1", { kind: "text", text: "live" });
    useRunsStore.getState().hydrateLog("st1", [{ kind: "text", text: "stale" }]);
    expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([
      { kind: "text", text: "live" },
    ]);
  });

  it("getRuns returns the stable empty default for an unknown workspace", () => {
    expect(useRunsStore.getState().getRuns("nope")).toBe(EMPTY_RUNS);
  });

  it("loadRuns populates runs and picks the active (non-terminal) run", async () => {
    (ipc.listRuns as any).mockResolvedValue([RUN]);
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [STAGE] });
    await useRunsStore.getState().loadRuns("w1");
    expect(useRunsStore.getState().getRuns("w1")).toHaveLength(1);
    expect(useRunsStore.getState().getActiveRunId("w1")).toBe("r1");
    expect(useRunsStore.getState().getDetail("r1")?.stages).toHaveLength(1);
  });

  it("loadRuns is safe to call repeatedly and picks up a run staged externally (e.g. via octopush-mcp)", async () => {
    (ipc.listRuns as any).mockResolvedValue([RUN]);
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [STAGE] });
    await useRunsStore.getState().loadRuns("w1");
    expect(useRunsStore.getState().getRuns("w1")).toHaveLength(1);

    // A focus-driven refresh must not disturb any live log buffer already
    // streaming for this workspace's stages.
    useRunsStore.getState().appendEntry("st1", { kind: "text", text: "live" });

    const DRAFT: Run = { ...RUN, id: "r2", status: "draft" };
    (ipc.listRuns as any).mockResolvedValue([RUN, DRAFT]);
    await useRunsStore.getState().loadRuns("w1");

    expect(useRunsStore.getState().getRuns("w1").map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(useRunsStore.getState().getLiveEntries("st1")).toEqual([{ kind: "text", text: "live" }]);
  });

  it("applyStageUpdate replaces the run row in detail and runs list", () => {
    useRunsStore.setState({
      runsByWs: { w1: [RUN] },
      activeRunIdByWs: { w1: "r1" },
      detailByRun: { r1: { run: RUN, stages: [STAGE] } },
      selectedStageByRun: {},
    });
    const updated: Run = { ...RUN, status: "paused" as const, costUsd: 0.09 };
    useRunsStore.getState().applyStageUpdate("r1", updated);
    expect(useRunsStore.getState().getDetail("r1")?.run?.status).toBe("paused");
    expect(useRunsStore.getState().getRuns("w1")[0].costUsd).toBe(0.09);
  });

  it("applyCost updates the active run's cost/baseline", () => {
    useRunsStore.setState({
      runsByWs: { w1: [RUN] }, activeRunIdByWs: { w1: "r1" },
      detailByRun: { r1: { run: RUN, stages: [STAGE] } }, selectedStageByRun: {},
    });
    useRunsStore.getState().applyCost("r1", 0.12, 0.4);
    const d = useRunsStore.getState().getDetail("r1");
    expect(d?.run?.costUsd).toBe(0.12);
    expect(d?.run?.baselineUsd).toBe(0.4);
  });

  it("applyCost without a detail entry still updates the run row in runsByWs", () => {
    useRunsStore.setState({
      runsByWs: { w1: [RUN] }, activeRunIdByWs: { w1: "r1" },
      detailByRun: {}, selectedStageByRun: {}, // run listed but never opened
    });
    useRunsStore.getState().applyCost("r1", 0.12, 0.4);
    const row = useRunsStore.getState().getRuns("w1")[0];
    expect(row.costUsd).toBe(0.12);
    expect(row.baselineUsd).toBe(0.4);
    // No phantom detail entry was invented.
    expect(useRunsStore.getState().getDetail("r1")).toBeUndefined();
  });

  it("applyCost for an unknown run is a no-op", () => {
    useRunsStore.setState({ runsByWs: { w1: [RUN] }, detailByRun: {} });
    useRunsStore.getState().applyCost("ghost", 9, 9);
    expect(useRunsStore.getState().getRuns("w1")[0].costUsd).toBe(0.05);
  });

  it("applyContext keeps the newest reading, which a later get_run refresh can't undo (#895)", () => {
    useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [STAGE] } }, liveContextByStage: {} });
    useRunsStore.getState().applyContext("r1", STAGE.id, 142_000, 200_000);
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]).toEqual({ contextTokens: 142_000, contextWindow: 200_000 });
    const before = useRunsStore.getState().liveContextByStage;
    useRunsStore.getState().applyContext("r1", STAGE.id, 142_000, 200_000);
    expect(useRunsStore.getState().liveContextByStage).toBe(before); // unchanged: no re-render
    // A refresh landing late with the row's older value leaves the live reading alone.
    useRunsStore.setState({
      detailByRun: { r1: { run: RUN, stages: [{ ...STAGE, contextTokens: 100_000, contextWindow: 200_000 }] } },
    });
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]?.contextTokens).toBe(142_000);
    // A cleared reading (a stage start) is kept as cleared.
    useRunsStore.getState().applyContext("r1", STAGE.id, null, null);
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]).toEqual({ contextTokens: null, contextWindow: null });
  });

  it("applyContext keeps where Claude Code will compact the stage, and a change to it (#1422)", () => {
    useRunsStore.setState({ liveContextByStage: {} });
    const apply = (certain: boolean | null, at: number | null = 400_000) =>
      useRunsStore.getState().applyContext("r1", STAGE.id, 250_000, 1_000_000, { compactAt: at, compactCertain: certain });
    apply(false);
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]).toEqual({
      contextTokens: 250_000,
      contextWindow: 1_000_000,
      compactAt: 400_000,
      compactCertain: false,
    });
    const before = useRunsStore.getState().liveContextByStage;
    apply(false);
    expect(useRunsStore.getState().liveContextByStage).toBe(before);
    apply(true);
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]?.compactCertain).toBe(true);
    // A reading without a point (it compacts at the window's end) drops it.
    apply(null, null);
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]).toEqual({ contextTokens: 250_000, contextWindow: 1_000_000 });
    expect(useRunsStore.getState().liveContextByStage[STAGE.id]).not.toHaveProperty("compactAt");
  });

  it("loadRuns marks the workspace as loaded", async () => {
    (ipc.listRuns as any).mockResolvedValue([]);
    expect((useRunsStore.getState() as any).loadedByWs["w1"]).toBeUndefined();
    await useRunsStore.getState().loadRuns("w1");
    expect((useRunsStore.getState() as any).loadedByWs["w1"]).toBe(true);
  });

  it("refreshDetail also syncs the run into runsByWs", async () => {
    const updated = { ...RUN, status: "completed", costUsd: 0.3 };
    (ipc.getRun as any).mockResolvedValue({ run: updated, stages: [STAGE] });
    // Seed an existing list entry with the old run.
    useRunsStore.setState({
      runsByWs: { w1: [RUN] }, activeRunIdByWs: { w1: "r1" },
      detailByRun: {}, selectedStageByRun: {},
    });
    await useRunsStore.getState().refreshDetail("r1");
    expect(useRunsStore.getState().getDetail("r1")?.run?.status).toBe("completed");
    // The list entry must be updated too (not stale).
    expect(useRunsStore.getState().getRuns("w1")[0].status).toBe("completed");
    expect(useRunsStore.getState().getRuns("w1")).toHaveLength(1);
  });

  it("getViewedRunId defaults to the active run, honors an explicit selection, and null = launcher", () => {
    useRunsStore.setState({ activeRunIdByWs: { w1: "rActive" }, selectedRunIdByWs: {} });
    expect(useRunsStore.getState().getViewedRunId("w1")).toBe("rActive"); // default → active
    useRunsStore.getState().selectRun("w1", "rOther");
    expect(useRunsStore.getState().getViewedRunId("w1")).toBe("rOther");  // explicit run
    useRunsStore.getState().selectRun("w1", null);
    expect(useRunsStore.getState().getViewedRunId("w1")).toBe(null);      // launcher
  });

  it("hasExecutingRun is true only when a run in the workspace is running or paused", () => {
    const mk = (id: string, status: import("../lib/ipc").RunStatus) => ({ id, workspaceId: "w1", pipelineId: "p", task: "t",
      status, costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null, createdAt: "t", finishedAt: null, budgetUsd: null, detached: false });
    useRunsStore.setState({ runsByWs: { w1: [mk("r1", "completed")] } });
    expect(useRunsStore.getState().hasExecutingRun("w1")).toBe(false); // terminal → false
    useRunsStore.setState({ runsByWs: { w1: [mk("r1", "draft")] } });
    expect(useRunsStore.getState().hasExecutingRun("w1")).toBe(false); // draft does NOT count
    useRunsStore.setState({ runsByWs: { w1: [mk("r1", "paused")] } });
    expect(useRunsStore.getState().hasExecutingRun("w1")).toBe(true);  // paused counts
    useRunsStore.setState({ runsByWs: { w1: [mk("r1", "running")] } });
    expect(useRunsStore.getState().hasExecutingRun("w1")).toBe(true);
  });

  it("begin auto-selects the newly created run for viewing", async () => {
    (ipc.createRun as any).mockResolvedValue("rNew");
    (ipc.startRun as any).mockResolvedValue(undefined);
    (ipc.listRuns as any).mockResolvedValue([
      { id: "rNew", workspaceId: "w1", pipelineId: "p", task: "t", status: "running",
        costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null, createdAt: "t", finishedAt: null, budgetUsd: null, detached: false },
    ]);
    await useRunsStore.getState().begin("w1", "p", "t", []);
    expect(useRunsStore.getState().getViewedRunId("w1")).toBe("rNew");
  });

  it("begin threads budgetUsd through to startRun", async () => {
    (ipc.createRun as any).mockResolvedValue("rNew");
    (ipc.startRun as any).mockResolvedValue(undefined);
    (ipc.listRuns as any).mockResolvedValue([]);
    await useRunsStore.getState().begin("w1", "p", "t", [], undefined, 2.5);
    expect(ipc.startRun).toHaveBeenCalledWith("rNew", 2.5);
  });

  it("begin passes a null budget when none is given", async () => {
    (ipc.createRun as any).mockResolvedValue("rNew");
    (ipc.startRun as any).mockResolvedValue(undefined);
    (ipc.listRuns as any).mockResolvedValue([]);
    await useRunsStore.getState().begin("w1", "p", "t", []);
    expect(ipc.startRun).toHaveBeenCalledWith("rNew", null);
  });

  it("begin hands startRun what the launcher said won't run (#1822)", async () => {
    (ipc.createRun as any).mockResolvedValue("rNew");
    (ipc.startRun as any).mockResolvedValue(undefined);
    (ipc.listRuns as any).mockResolvedValue([]);
    await useRunsStore.getState().begin("w1", "p", "t", [], undefined, null, [], { hooks: true, skillShells: false });
    expect(ipc.startRun).toHaveBeenCalledWith("rNew", null, { hooks: true, skillShells: false });
  });

  it("launcherPrefill is consumed exactly once (R3)", () => {
    const prefill = { task: "again", pipelineId: "p1", overrides: [[0, "m"]] as [number, string][] };
    useRunsStore.getState().setLauncherPrefill(prefill);
    expect(useRunsStore.getState().launcherPrefill).toEqual(prefill);
    expect(useRunsStore.getState().consumeLauncherPrefill()).toEqual(prefill);
    expect(useRunsStore.getState().launcherPrefill).toBeNull();
    expect(useRunsStore.getState().consumeLauncherPrefill()).toBeNull();
  });

  it("prefilledTask replaces by default and appends below typed text with `append`", () => {
    expect(prefilledTask("typed", { task: "again" })).toBe("again");
    expect(prefilledTask("", { task: "brief", append: true })).toBe("brief");
    expect(prefilledTask("  \n", { task: "brief", append: true })).toBe("brief");
    expect(prefilledTask("my notes\n", { task: "brief", append: true })).toBe("my notes\n\nbrief");
    // The same brief twice is added once.
    expect(prefilledTask("my notes\n\nbrief", { task: "brief", append: true })).toBe("my notes\n\nbrief");
  });

  it("stopStage fires the stop_stage IPC for the run (R2)", async () => {
    (ipc.stopStage as any).mockResolvedValue(undefined);
    await useRunsStore.getState().stopStage("r1");
    expect(ipc.stopStage).toHaveBeenCalledWith("r1");
  });

  it("begin aborts the draft and does not select it when startRun is rejected", async () => {
    (ipc.createRun as any).mockResolvedValue("rDraft");
    (ipc.startRun as any).mockRejectedValue(new Error("another run is already in progress"));
    (ipc.abortRun as any) = (ipc.abortRun as any) ?? vi.fn();
    (ipc.abortRun as any).mockResolvedValue(undefined);
    await useRunsStore.getState().begin("w1", "p", "t", []).catch(() => {});
    expect(ipc.abortRun).toHaveBeenCalledWith("rDraft");
    // no explicit selection of the dead draft
    expect("w1" in (useRunsStore.getState() as any).selectedRunIdByWs).toBe(false);
  });

  it("beginFirstBuild asks for the posture, starts on the promised budget and shows the run (#1318)", async () => {
    (ipc.createRun as any).mockResolvedValue("rFirst");
    (ipc.startRun as any).mockResolvedValue(undefined);
    (ipc.listRuns as any).mockResolvedValue([]);
    const began = await useRunsStore.getState().beginFirstBuild("w1", "fb", "a page", [[0, "m"]], [[0, "api"]], 2);
    expect(began).toEqual({ started: true, runId: "rFirst" });
    expect(ipc.createRun).toHaveBeenCalledWith("w1", "fb", "a page", undefined, undefined, [[0, "m"]], [[0, "api"]], "first_build");
    expect(ipc.startRun).toHaveBeenCalledWith("rFirst", 2);
    expect(useRunsStore.getState().getViewedRunId("w1")).toBe("rFirst");
  });

  it("beginFirstBuild says why the posture was refused, and starts nothing", async () => {
    (ipc.createRun as any).mockRejectedValue("other: A first build runs only on a new project, and this one already has another run.");
    const began = await useRunsStore.getState().beginFirstBuild("w1", "fb", "t", [], undefined, 2);
    expect(began).toEqual({ started: false, reason: "A first build runs only on a new project, and this one already has another run." });
    expect(ipc.startRun).not.toHaveBeenCalled();
  });

  it("beginFirstBuild drops a run whose start was refused", async () => {
    (ipc.createRun as any).mockResolvedValue("rFirst");
    (ipc.startRun as any).mockRejectedValue(new Error("A first build needs a budget."));
    (ipc.abortRun as any).mockResolvedValue(undefined);
    const began = await useRunsStore.getState().beginFirstBuild("w1", "fb", "t", [], undefined, 2);
    expect(began).toEqual({ started: false, reason: "A first build needs a budget." });
    expect(ipc.abortRun).toHaveBeenCalledWith("rFirst");
    expect("w1" in (useRunsStore.getState() as any).selectedRunIdByWs).toBe(false);
  });

  it("updateStage patches the stage optimistically before the IPC call resolves", async () => {
    useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [STAGE] } } });
    let resolveIpc: () => void = () => {};
    (ipc.updateRunStage as any).mockImplementation(
      () => new Promise<void>((resolve) => { resolveIpc = resolve; }),
    );
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [{ ...STAGE, checkpoint: true }] });

    const pending = useRunsStore.getState().updateStage("r1", "st1", { checkpoint: true });
    // The optimistic patch lands synchronously, ahead of the IPC round trip.
    expect(useRunsStore.getState().getDetail("r1")?.stages[0].checkpoint).toBe(true);

    resolveIpc();
    await pending;
    expect(ipc.updateRunStage).toHaveBeenCalledWith("r1", "st1", { checkpoint: true });
    expect(useRunsStore.getState().getDetail("r1")?.stages[0].checkpoint).toBe(true);
  });

  it("updateStage reverts the optimistic patch when the backend rejects the edit", async () => {
    useRunsStore.setState({ detailByRun: { r1: { run: RUN, stages: [STAGE] } } }); // STAGE.checkpoint === false
    (ipc.updateRunStage as any).mockRejectedValue(new Error("stage already started"));
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [STAGE] }); // truth: unchanged

    await expect(
      useRunsStore.getState().updateStage("r1", "st1", { checkpoint: true }),
    ).rejects.toThrow("stage already started");

    // refreshDetail ran in `finally` and snapped the optimistic flip back to truth.
    expect(useRunsStore.getState().getDetail("r1")?.stages[0].checkpoint).toBe(false);
  });

  it("rerunFromStage calls the IPC then refreshes detail", async () => {
    useRunsStore.setState({
      runsByWs: { w1: [RUN] }, detailByRun: { r1: { run: RUN, stages: [STAGE] } },
    });
    (ipc.rerunFromStage as any).mockResolvedValue(undefined);
    (ipc.getRun as any).mockResolvedValue({ run: { ...RUN, status: "running" }, stages: [STAGE] });

    await useRunsStore.getState().rerunFromStage("r1", "st1");
    expect(ipc.rerunFromStage).toHaveBeenCalledWith("r1", "st1", undefined);
    expect(useRunsStore.getState().getDetail("r1")?.run?.status).toBe("running");
  });

  it("rerunFromStage forwards the director's patch to the IPC", async () => {
    useRunsStore.setState({
      runsByWs: { w1: [RUN] }, detailByRun: { r1: { run: RUN, stages: [STAGE] } },
    });
    (ipc.rerunFromStage as any).mockResolvedValue(undefined);
    (ipc.getRun as any).mockResolvedValue({ run: { ...RUN, status: "running" }, stages: [STAGE] });

    await useRunsStore.getState().rerunFromStage("r1", "st1", {
      instructions: "tightened brief", agentModel: "claude-sonnet-5", checkpoint: true,
    });
    expect(ipc.rerunFromStage).toHaveBeenCalledWith("r1", "st1", {
      instructions: "tightened brief", agentModel: "claude-sonnet-5", checkpoint: true,
    });
  });

  it("rerunFromStage still refreshes detail (and rethrows) when the backend rejects", async () => {
    useRunsStore.setState({ detailByRun: {} });
    (ipc.rerunFromStage as any).mockRejectedValue(new Error("this run is executing"));
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [STAGE] });

    await expect(
      useRunsStore.getState().rerunFromStage("r1", "st1"),
    ).rejects.toThrow("this run is executing");
    expect(ipc.getRun).toHaveBeenCalledWith("r1");
  });

  // ── Staged (draft) runs — e.g. authored by octopush-mcp ──

  it("start launches a staged draft and refreshes its detail", async () => {
    (ipc.startRun as any).mockResolvedValue(undefined);
    (ipc.getRun as any).mockResolvedValue({ run: { ...RUN, status: "running" }, stages: [] });
    await useRunsStore.getState().start("r1");
    expect(ipc.startRun).toHaveBeenCalledWith("r1", null);
    expect(ipc.getRun).toHaveBeenCalledWith("r1");
  });

  it("start over the quota gate shows the upgrade sheet and LEAVES the draft intact", async () => {
    // Unlike begin() (which aborts its own just-created orphan), a staged
    // draft is prior user data — a refused start must never destroy it.
    const { useUpgradeStore } = await import("./upgradeStore");
    useUpgradeStore.setState({ info: null });
    (ipc.startRun as any).mockRejectedValue(
      JSON.stringify({ kind: "UpgradeRequired", feature: "direct.unlimited", used: 25, limit: 25 }),
    );

    await useRunsStore.getState().start("r1");

    expect(useUpgradeStore.getState().info?.feature).toBe("direct.unlimited");
    expect(ipc.abortRun).not.toHaveBeenCalled();
  });

  it("start surfaces a non-upgrade failure as a toast (the CTA must never look dead)", async () => {
    (ipc.startRun as any).mockRejectedValue(new Error("engine on fire"));
    await expect(useRunsStore.getState().start("r1")).resolves.toBeUndefined();
    expect(pushToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Couldn't start the run" }),
    );
  });

  it("start guards against a double-click double-start", async () => {
    let release!: () => void;
    (ipc.startRun as any).mockImplementation(
      () => new Promise<void>((res) => { release = res; }),
    );
    (ipc.getRun as any).mockResolvedValue({ run: { ...RUN, status: "running" }, stages: [] });
    const first = useRunsStore.getState().start("r1");
    const second = useRunsStore.getState().start("r1"); // while the first is in flight
    release();
    await Promise.all([first, second]);
    expect(ipc.startRun).toHaveBeenCalledTimes(1);
  });

  // ── Background (focus) refresh: sticky active, never clobber the canvas ──

  it("background loadRuns keeps the current active run in place", async () => {
    useRunsStore.setState({
      runsByWs: { w1: [RUN] }, // r1 running
      activeRunIdByWs: { w1: "r1" },
    });
    // An MCP-staged draft appears, newer than the running run.
    const draft: Run = { ...RUN, id: "rDraft", status: "draft" };
    (ipc.listRuns as any).mockResolvedValue([draft, RUN]);
    (ipc.getRun as any).mockResolvedValue({ run: RUN, stages: [] });
    await useRunsStore.getState().loadRuns("w1", { background: true });
    expect(useRunsStore.getState().getActiveRunId("w1")).toBe("r1");
    // …but the draft IS in the list (Companion RUNS shows it).
    expect(useRunsStore.getState().getRuns("w1").some((r) => r.id === "rDraft")).toBe(true);
  });

  it("background loadRuns never lets a staged draft steal the launcher", async () => {
    // User is composing on the launcher (no active run); MCP stages a draft.
    useRunsStore.setState({ runsByWs: { w1: [] }, activeRunIdByWs: { w1: null } });
    (ipc.listRuns as any).mockResolvedValue([{ ...RUN, id: "rDraft", status: "draft" }]);
    await useRunsStore.getState().loadRuns("w1", { background: true });
    expect(useRunsStore.getState().getActiveRunId("w1")).toBeNull();
  });

  it("background loadRuns adopts an executing run when the active one is gone", async () => {
    useRunsStore.setState({ runsByWs: { w1: [RUN] }, activeRunIdByWs: { w1: "r1" } });
    const other: Run = { ...RUN, id: "r2", status: "paused" };
    (ipc.listRuns as any).mockResolvedValue([{ ...RUN, status: "completed" }, other]);
    (ipc.getRun as any).mockResolvedValue({ run: other, stages: [] });
    await useRunsStore.getState().loadRuns("w1", { background: true });
    expect(useRunsStore.getState().getActiveRunId("w1")).toBe("r2");
  });

  it("foreground loadRuns still presents a staged draft (first load / ws switch)", async () => {
    (ipc.listRuns as any).mockResolvedValue([{ ...RUN, id: "rDraft", status: "draft" }]);
    (ipc.getRun as any).mockResolvedValue({ run: { ...RUN, id: "rDraft", status: "draft" }, stages: [] });
    await useRunsStore.getState().loadRuns("w1");
    expect(useRunsStore.getState().getActiveRunId("w1")).toBe("rDraft");
  });

  // ── Mission Control board tracking (settled band + time-in-state) ──

  it("applyStageUpdate stamps statusSince on a status change and settles an active→terminal run", () => {
    useRunsStore.setState({ runsByWs: { w1: [RUN] } }); // RUN is running
    useRunsStore.getState().applyStageUpdate("r1", { ...RUN, status: "paused" });
    const s1 = useRunsStore.getState();
    expect(s1.statusSince["r1"]).toBeTypeOf("number");
    expect(s1.settledAt["r1"]).toBeUndefined(); // paused is not terminal

    useRunsStore.getState().applyStageUpdate("r1", { ...RUN, status: "completed" });
    const s2 = useRunsStore.getState();
    expect(s2.settledAt["r1"]).toBeTypeOf("number"); // active → terminal lands on the board
  });

  it("applyStageUpdate does not settle a run that was never seen active", () => {
    // e.g. a draft aborted by the failed-start cleanup, or a first-ever event
    // that already arrives terminal for a row we never held as active.
    useRunsStore.setState({ runsByWs: { w1: [{ ...RUN, status: "draft" as const }] } });
    useRunsStore.getState().applyStageUpdate("r1", { ...RUN, status: "aborted" });
    expect(useRunsStore.getState().settledAt["r1"]).toBeUndefined();
  });

  it("applyStageUpdate with an unchanged status stamps nothing", () => {
    useRunsStore.setState({ runsByWs: { w1: [RUN] } });
    useRunsStore.getState().applyStageUpdate("r1", { ...RUN, costUsd: 0.2 });
    expect(useRunsStore.getState().statusSince["r1"]).toBeUndefined();
  });

  it("dismissSettled and clearSettled clear the board (session-local)", () => {
    useRunsStore.setState({ settledAt: { r1: 1, r2: 2 } });
    useRunsStore.getState().dismissSettled("r1");
    expect(useRunsStore.getState().settledAt).toEqual({ r2: 2 });
    useRunsStore.getState().clearSettled();
    expect(useRunsStore.getState().settledAt).toEqual({});
  });

  it("refreshDetail also settles an active→terminal transition (no race with events)", async () => {
    // A run completes while a refreshDetail is in flight: getRun returns the
    // already-terminal row. The transition tracker must fire on THIS write
    // path too, or the later run:// event sees no change and the run silently
    // vanishes from the board.
    useRunsStore.setState({ runsByWs: { w1: [RUN] } }); // running
    (ipc.getRun as any).mockResolvedValue({ run: { ...RUN, status: "completed" }, stages: [] });
    await useRunsStore.getState().refreshDetail("r1");
    expect(useRunsStore.getState().settledAt["r1"]).toBeTypeOf("number");
  });

  it("loadRuns settles an active→terminal transition seen via the list", async () => {
    useRunsStore.setState({ runsByWs: { w1: [RUN] } }); // running
    (ipc.listRuns as any).mockResolvedValue([{ ...RUN, status: "aborted" }]);
    await useRunsStore.getState().loadRuns("w1");
    expect(useRunsStore.getState().settledAt["r1"]).toBeTypeOf("number");
  });

  it("loadRuns first sight of terminal history rows stamps nothing", async () => {
    // Bulk-loading a workspace's run history must not reset time-in-state or
    // put old completed runs on the board.
    (ipc.listRuns as any).mockResolvedValue([{ ...RUN, status: "completed" }]);
    await useRunsStore.getState().loadRuns("w1");
    expect(useRunsStore.getState().settledAt["r1"]).toBeUndefined();
    expect(useRunsStore.getState().statusSince["r1"]).toBeUndefined();
  });

  it("run://error is recorded per run, after the run was read again", async () => {
    useRunsStore.setState({ runErrors: {} });
    let release!: (v: unknown) => void;
    (ipc.getRun as any).mockReturnValue(new Promise((r) => { release = r; }));
    onRunError({ payload: { runId: "r1", error: "run is already executing" } });
    // Not before the refresh: a watcher must read stages that are current.
    expect(useRunsStore.getState().runErrors.r1).toBeUndefined();
    release({ run: RUN, stages: [{ ...STAGE, status: "awaiting_checkpoint" }] });
    await vi.waitFor(() => expect(useRunsStore.getState().runErrors.r1).toEqual({ n: 1, error: "run is already executing" }));
    expect(useRunsStore.getState().detailByRun.r1.stages[0].status).toBe("awaiting_checkpoint");
    // A failed refresh still records it, and each error counts.
    (ipc.getRun as any).mockRejectedValue("gone");
    onRunError({ payload: { runId: "r1", error: "second" } });
    await vi.waitFor(() => expect(useRunsStore.getState().runErrors.r1).toEqual({ n: 2, error: "second" }));
  });

  describe("loadSettledWhileAway", () => {
    const OVERNIGHT: Run = {
      ...RUN, id: "r9", workspaceId: "w9", status: "completed",
      finishedAt: "2026-10-31T03:10:00+00:00",
    };

    it("seeds runs that settled while the app was closed onto the Settled band", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      const p = useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().awayStatus).toBe("loading");
      await p;
      const s = useRunsStore.getState();
      expect(s.awayStatus).toBe("loaded");
      expect(s.awayRunIds).toEqual(["r9"]);
      expect(s.runsByWs.w9).toEqual([OVERNIGHT]);
      // Stamped with the real finish time — no just-settled ceremony replay.
      expect(s.settledAt.r9).toBe(Date.parse("2026-10-31T03:10:00+00:00"));
      // The fleet chip's "✓ n done" counts settledAt keys.
      expect(Object.keys(s.settledAt)).toEqual(["r9"]);
    });

    it("runs once per session, so a dismissed card never comes back", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      await useRunsStore.getState().loadSettledWhileAway();
      useRunsStore.getState().dismissSettled("r9");
      await useRunsStore.getState().loadSettledWhileAway();
      expect(ipc.listRunsSettledSince).toHaveBeenCalledTimes(1);
      expect(useRunsStore.getState().settledAt.r9).toBeUndefined();
    });

    it("clearSettled drops the away runs too", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      await useRunsStore.getState().loadSettledWhileAway();
      useRunsStore.getState().clearSettled();
      expect(useRunsStore.getState().settledAt).toEqual({});
      expect(useRunsStore.getState().awayRunIds).toEqual([]);
    });

    it("an empty answer or a failed fetch seeds nothing and still finishes loading", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([]);
      await useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().awayRunIds).toEqual([]);
      expect(useRunsStore.getState().awayStatus).toBe("loaded");

      useRunsStore.setState({ awayStatus: "idle" });
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      (ipc.listRunsSettledSince as any).mockRejectedValue(new Error("db"));
      await useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().settledAt).toEqual({});
      expect(useRunsStore.getState().awayStatus).toBe("loaded");
      err.mockRestore();
    });

    it("stamps statusSince with the finish time so the band sorts by when runs finished", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      await useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().statusSince.r9).toBe(Date.parse("2026-10-31T03:10:00+00:00"));
    });

    it("does not count a run that already settled in front of this session", async () => {
      useRunsStore.setState({ runsByWs: { w9: [OVERNIGHT] }, settledAt: { r9: 5 } });
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      await useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().awayRunIds).toEqual([]);
      expect(useRunsStore.getState().settledAt.r9).toBe(5);
    });

    it("dismissSettled drops the run from awayRunIds", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      await useRunsStore.getState().loadSettledWhileAway();
      useRunsStore.getState().dismissSettled("r9");
      expect(useRunsStore.getState().awayRunIds).toEqual([]);
    });

    it("a re-run (same id) seen going active via applyStageUpdate leaves awayRunIds; its next settle is a session one", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      (ipc.getRun as any).mockResolvedValue({ run: null, stages: [] });
      await useRunsStore.getState().loadSettledWhileAway();
      useRunsStore.getState().applyStageUpdate("r9", { ...OVERNIGHT, status: "running" });
      expect(useRunsStore.getState().awayRunIds).toEqual([]);
      const before = Date.now();
      useRunsStore.getState().applyStageUpdate("r9", { ...OVERNIGHT, status: "completed" });
      const s = useRunsStore.getState();
      expect(s.awayRunIds).toEqual([]);
      expect(s.settledAt.r9).toBeGreaterThanOrEqual(before);
    });

    it("a re-run seen via loadRuns leaves awayRunIds too, untouched runs stay", async () => {
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT, { ...OVERNIGHT, id: "r8" }]);
      await useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().awayRunIds).toEqual(["r9", "r8"]);
      (ipc.listRuns as any).mockResolvedValue([{ ...OVERNIGHT, status: "paused" }, { ...OVERNIGHT, id: "r8" }]);
      (ipc.getRun as any).mockResolvedValue({ run: null, stages: [] });
      await useRunsStore.getState().loadRuns("w9", { background: true });
      expect(useRunsStore.getState().awayRunIds).toEqual(["r8"]);
    });

    it("never overwrites a run this session already holds as active", async () => {
      // e.g. the user re-ran it before the fetch resolved.
      useRunsStore.setState({ runsByWs: { w9: [{ ...OVERNIGHT, status: "running" }] } });
      (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
      await useRunsStore.getState().loadSettledWhileAway();
      expect(useRunsStore.getState().runsByWs.w9[0].status).toBe("running");
      expect(useRunsStore.getState().settledAt.r9).toBeUndefined();
    });
  });
});
