import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import type { Run } from "../lib/ipc";

// DirectCanvas renders PipelineSetup (the launcher); stub it — its real form
// reaches ipc/stores, absent in jsdom.
vi.mock("./PipelineSetup", () => ({
  PipelineSetup: ({ onEditPipeline, onBegin }: any) => (
    <div>
      LAUNCHER
      <button onClick={() => onBegin("p", "t", [], null, [], { hooks: true, skillShells: false })}>begin, hooks off</button>
      <button onClick={() => onEditPipeline(null)}>compose</button>
    </div>
  ),
}));
vi.mock("./PipelineBuilder", () => ({ PipelineBuilder: () => <div>BUILDER</div> }));
vi.mock("./RunFlow", () => ({
  RunFlow: ({ beaconStageId, onSelectStage }: any) => (
    <>
      <div>RUNVIEW</div>
      <div>beacon:{String(beaconStageId)}</div>
      <button onClick={() => onSelectStage("s2")}>pick s2</button>
    </>
  ),
}));
vi.mock("./StageFocus", () => ({
  StageFocus: ({ boundaryPending, runBlocked, sameFiles }: any) => (
    <div>
      {boundaryPending ? "STAGEFOCUS proving" : "STAGEFOCUS"}
      {runBlocked && <div>RERUNNABLE</div>}
      {sameFiles.map((l: string) => <div key={l}>pane:{l}</div>)}
    </div>
  ),
}));
vi.mock("./direct/DirectResult", () => ({ DirectResult: () => <div>RESULTCARD</div> }));
vi.mock("./direct/RepoHooksHalt", () => ({ RepoHooksHalt: ({ stage }: any) => <div>HOOKSHALT:{stage.id}</div> }));
vi.mock("./RunLedger", () => ({ RunLedger: () => <div /> }));
const TERMINAL = new Set(["completed", "aborted", "failed"]);
vi.mock("./RunControlBar", () => ({
  RunControlBar: ({ run, blockedStage, waitsFor, check, beacon, onRunAgain, onApprove, onAnswerBlocker, firstBuildUnproven, firstBuildEnd }: any) => (
    <div>
      {firstBuildUnproven && <div>UNPROVEN</div>}
      {firstBuildEnd && <button onClick={firstBuildEnd.onKeep}>keep</button>}
      {firstBuildEnd && <button onClick={firstBuildEnd.onStopAndLook}>look</button>}
      {firstBuildEnd && <button onClick={() => firstBuildEnd.onRaiseAndContinue(3)}>raise</button>}
      {blockedStage && <div>CHECKPOINT</div>}
      {waitsFor.length > 0 && <div>waits for:{waitsFor.join("+")}</div>}
      {check && <div>check:{check}</div>}
      {blockedStage && <div>decides:{blockedStage.id}</div>}
      <div>decision-beacon:{String(!!beacon)}</div>
      {blockedStage && <button onClick={onApprove}>approve</button>}
      {blockedStage && <button onClick={() => onAnswerBlocker(["yes"])}>answer</button>}
      {TERMINAL.has(run.status) && <button onClick={onRunAgain}>again</button>}
    </div>
  ),
}));

const { DirectCanvas } = await import("./DirectCanvas");
const { useRunsStore } = await import("../stores/runsStore");
const { ToastContainer, resetToastsForTest } = await import("./Toasts");

const run: Run = { id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "running",
  costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null, createdAt: "t", finishedAt: null, budgetUsd: null, detached: false };

const mkStage = (id: string, position: number, status: string) => ({
  id, runId: "r1", position, role: "implement", agentModel: "haiku",
  substrate: "api", checkpoint: false, status, inputTokens: 0, outputTokens: 0,
  costUsd: 0, artifact: null, feedback: null, error: null, startedAt: null, finishedAt: null,
  loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
}) as any;

describe("DirectCanvas viewed-run routing", () => {
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => {
    useRunsStore.setState({
      runsByWs: {}, activeRunIdByWs: {}, detailByRun: {}, selectedStageByRun: {},
      selectedRunIdByWs: {}, liveByStage: {},
      // The canvas loads runs/detail on mount; there's no IPC in jsdom, so the
      // real actions reject (an unhandled error that fails `vitest run`).
      loadRuns: vi.fn(async () => {}),
      refreshDetail: vi.fn(async () => {}),
    });
  });

  it("renders the launcher when the viewed run is null", () => {
    useRunsStore.getState().selectRun("w1", null);
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(screen.getByText("LAUNCHER")).toBeInTheDocument();
  });

  it("begins a run with what the launcher said won't run in it (#1822)", () => {
    const begin = vi.fn(async () => {});
    useRunsStore.setState({ begin });
    useRunsStore.getState().selectRun("w1", null);
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    fireEvent.click(screen.getByText("begin, hooks off"));
    expect(begin).toHaveBeenCalledWith("w1", "p", "t", [], undefined, null, [], { hooks: true, skillShells: false });
  });

  it("renders the run view for the selected (non-active) run when its detail is loaded", () => {
    useRunsStore.setState({ detailByRun: { r1: { run, stages: [] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(screen.getByText("RUNVIEW")).toBeInTheDocument();
  });

  it("lays the run out on the canvas's ground: the stage count in the label voice, the brief, and the focus pane as the one card (#1352)", () => {
    useRunsStore.setState({ detailByRun: { r1: { run: { ...run, task: "Fix the cart total" }, stages: [mkStage("s1", 0, "done"), mkStage("s2", 1, "running")] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    const { container } = render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    const label = container.querySelector('[data-tour="direct-run-header"]')!;
    expect(label).toHaveTextContent("Stage 2 of 2");
    expect(label).toHaveClass("octo-label");
    expect(screen.getByRole("button", { name: "View the full brief" })).toHaveTextContent("Fix the cart total");
    const pane = container.querySelector('[data-tour="direct-focus-pane"]')!;
    expect(pane).toHaveClass("rounded-card", "bg-octo-card", "border-octo-card-edge", "shadow-[var(--lift-card)]");
    expect(pane).toHaveTextContent("STAGEFOCUS");
    // The run controls are the spec's icon buttons, each named.
    for (const name of ["Pause at the next stage", "Stop the current stage", "Abort the run"]) {
      const b = screen.getByRole("button", { name });
      expect(b).toHaveAttribute("title", name);
      expect(b).toHaveClass("h-7", "w-7");
    }
    // No band of chrome under the header any more.
    expect(container.querySelector(".border-b.bg-octo-panel")).toBeNull();
  });

  it("keeps Stop within reach while a sibling of a halted stage is still at work (#1944)", () => {
    const show = (second: string) => {
      useRunsStore.setState({ detailByRun: { r1: { run, stages: [mkStage("s1", 0, "failed"), mkStage("s2", 1, second)] } } });
      useRunsStore.getState().selectRun("w1", "r1");
      return render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    };
    const { unmount } = show("running");
    expect(screen.getByRole("button", { name: "Stop the current stage" })).toBeInTheDocument();
    unmount();
    show("done");
    expect(screen.queryByRole("button", { name: "Stop the current stage" })).not.toBeInTheDocument();
  });

  it("offers Run with these beside a halt on repo hooks, and beside no other halt (#1822)", () => {
    const show = (error: string) => {
      useRunsStore.setState({ detailByRun: { r1: { run: { ...run, status: "paused" }, stages: [{ ...mkStage("s1", 0, "failed"), error }] } } });
      useRunsStore.getState().selectRun("w1", "r1");
      return render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    };
    const { unmount } = show("This run began with the repo's hooks off.\n(halt: repo_hooks_on)");
    expect(screen.getByText("HOOKSHALT:s1")).toBeInTheDocument();
    unmount();
    show("claude exited with an error");
    expect(screen.queryByText(/HOOKSHALT/)).not.toBeInTheDocument();
  });

  it("asks for no decision while a sibling is still at work, and the running card keeps the beacon (#1944)", () => {
    const show = (status: Run["status"], second: string) => {
      useRunsStore.setState({ detailByRun: { r1: { run: { ...run, status }, stages: [mkStage("s1", 0, "failed"), { ...mkStage("s2", 1, second), customName: "Docs" }] } } });
      useRunsStore.getState().selectRun("w1", "r1");
      return render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    };
    const { unmount } = show("running", "running");
    expect(screen.getByText("waits for:Docs")).toBeInTheDocument();
    expect(screen.getByText("beacon:s2")).toBeInTheDocument();
    expect(screen.getByText("decision-beacon:false")).toBeInTheDocument();
    expect(screen.queryByText("RERUNNABLE")).not.toBeInTheDocument();
    unmount();
    show("paused", "done");
    expect(screen.queryByText(/^waits for/)).not.toBeInTheDocument();
    expect(screen.getByText("beacon:null")).toBeInTheDocument();
    expect(screen.getByText("decision-beacon:true")).toBeInTheDocument();
    expect(screen.getByText("RERUNNABLE")).toBeInTheDocument();
  });

  it("says which file two stages changed side by side until a decision let it go on, and on both stages (#1944)", () => {
    const show = (seen: boolean, shown: string, one = true) => {
      const sameFiles = [{ stageIds: ["s1", "s2"], text: "src.rs was changed by both A and B.", one, seen }];
      useRunsStore.setState({
        detailByRun: { r1: { run, stages: [mkStage("s1", 0, "done"), mkStage("s2", 1, "done"), mkStage("s3", 2, "awaiting_checkpoint")], sameFiles } },
        selectedStageByRun: { r1: shown },
      });
      useRunsStore.getState().selectRun("w1", "r1");
      useRunsStore.getState().selectStage("r1", shown);
      return render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    };
    const { unmount } = show(false, "s3");
    expect(screen.getByRole("status")).toHaveTextContent("src.rs was changed by both A and B.");
    // It can name many files: read whole and selected like any status line.
    expect(screen.getByRole("status")).toHaveClass("octo-selectable", "line-clamp-(--lines)");
    expect(screen.queryByText(/^pane:/)).not.toBeInTheDocument();
    expect(screen.getByText("check:file")).toBeInTheDocument();
    unmount();
    const many = show(false, "s3", false);
    expect(screen.getByText("check:files")).toBeInTheDocument();
    many.unmount();
    show(true, "s2");
    expect(screen.queryByText(/^check:/)).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText("pane:src.rs was changed by both A and B.")).toBeInTheDocument();
  });

  it("says why an answer was refused, and reads the run again (#1944)", async () => {
    const answerBlocker = vi.fn().mockRejectedValue("other: Another stage of this run is still at work.\nmore");
    const refreshDetail = vi.fn().mockRejectedValue(new Error("offline"));
    resetToastsForTest();
    useRunsStore.setState({
      answerBlocker, refreshDetail,
      detailByRun: { r1: { run, stages: [mkStage("s1", 0, "awaiting_checkpoint"), mkStage("s2", 1, "running")] } },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    render(
      <>
        <ToastContainer />
        <DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />
      </>,
    );
    refreshDetail.mockClear();
    await act(async () => fireEvent.click(screen.getByText("answer")));
    expect(answerBlocker).toHaveBeenCalledWith("r1", "s1", ["yes"]);
    expect(screen.getByText("Nothing changed")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Another stage of this run is still at work. more");
    expect(refreshDetail).toHaveBeenCalledWith("r1");
    act(() => resetToastsForTest());
  });

  it("opens the builder from the launcher and closes back", () => {
    vi.useFakeTimers(); // the canvas FadeSwap holds the old view for the 120ms exit
    useRunsStore.getState().selectRun("w1", null);
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    fireEvent.click(screen.getByText("compose"));
    act(() => { vi.advanceTimersByTime(130); });
    expect(screen.getByText("BUILDER")).toBeInTheDocument();
    expect(screen.queryByText("LAUNCHER")).not.toBeInTheDocument();
  });

  it("clears a manual pin when the watched stage finishes (focus follows the action)", () => {
    const s1 = mkStage("s1", 0, "running");
    const s2 = mkStage("s2", 1, "pending");
    useRunsStore.setState({ detailByRun: { r1: { run, stages: [s1, s2] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    useRunsStore.getState().selectStage("r1", "s1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(useRunsStore.getState().getSelectedStageId("r1")).toBe("s1");

    act(() => {
      useRunsStore.setState({
        detailByRun: { r1: { run, stages: [{ ...s1, status: "done" }, { ...s2, status: "running" }] } },
      });
    });
    expect(useRunsStore.getState().getSelectedStageId("r1")).toBe(null);
  });

  it("clears a manual pin when the watched stage halts at a checkpoint", () => {
    const s1 = mkStage("s1", 0, "running");
    useRunsStore.setState({ detailByRun: { r1: { run, stages: [s1] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    useRunsStore.getState().selectStage("r1", "s1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);

    act(() => {
      useRunsStore.setState({
        detailByRun: { r1: { run, stages: [{ ...s1, status: "awaiting_checkpoint" }] } },
      });
    });
    expect(useRunsStore.getState().getSelectedStageId("r1")).toBe(null);
  });

  it("respects a pin on an already-finished stage while OTHER stages change status", () => {
    const s1 = mkStage("s1", 0, "done");
    const s2 = mkStage("s2", 1, "running");
    useRunsStore.setState({ detailByRun: { r1: { run, stages: [s1, s2] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    useRunsStore.getState().selectStage("r1", "s1"); // pinned on a terminal stage
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);

    act(() => {
      useRunsStore.setState({
        detailByRun: { r1: { run, stages: [s1, { ...s2, status: "done" }] } },
      });
    });
    expect(useRunsStore.getState().getSelectedStageId("r1")).toBe("s1");
  });

  it("Run it again sets the launcher prefill from the run and navigates to the launcher (R3)", () => {
    const done: Run = { ...run, status: "completed" };
    const s1 = { ...mkStage("s1", 0, "done"), role: "plan", agentModel: "haiku" };
    const s2 = { ...mkStage("s2", 1, "done"), role: "implement", agentModel: "opus" };
    useRunsStore.setState({ detailByRun: { r1: { run: done, stages: [s1, s2] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);

    fireEvent.click(screen.getByText("again"));
    expect(useRunsStore.getState().launcherPrefill).toEqual({
      task: "t",
      pipelineId: "p",
      overrides: [[0, "haiku"], [1, "opus"]],
    });
    // navigates to the launcher
    expect(useRunsStore.getState().selectedRunIdByWs.w1).toBeNull();
  });

  it("a sibling's gate beside a scheduled plan wait takes the bar and the beacon, and Approve names it", () => {
    const resolve = vi.fn(async () => true);
    const resumeAt = Math.floor(Date.now() / 1000) + 3600;
    const paused: Run = { ...run, status: "paused",
      planWait: { window: "five_hour", resetsAt: resumeAt - 90, resumeAt, resumeCount: 0, otherHold: true } };
    const plan = { ...mkStage("p1", 1, "failed"), error: "Paused by your Claude plan\n(plan_limit)" };
    const gate = { ...mkStage("g1", 2, "awaiting_checkpoint"), checkpoint: true };
    // A gate's approve goes through the store's gate approve (#957), with no comments here.
    const approveWithComments = vi.fn(async () => {});
    useRunsStore.setState({ resolve, approveWithComments, detailByRun: { r1: { run: paused, stages: [mkStage("s0", 0, "done"), plan, gate] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(screen.getByText("decides:g1")).toBeInTheDocument();
    expect(screen.getByText("decision-beacon:true")).toBeInTheDocument();
    fireEvent.click(screen.getByText("approve"));
    expect(approveWithComments).toHaveBeenCalledWith("r1", "g1", []);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("shows the decision surface when paused at a checkpoint, and the running controls once resumed", () => {
    const blocked = {
      id: "s1", runId: "r1", position: 0, role: "code_review", agentModel: "haiku",
      substrate: "api", checkpoint: true, status: "awaiting_checkpoint",
      inputTokens: 0, outputTokens: 0, costUsd: 0, artifact: null, feedback: null,
      error: null, startedAt: null, finishedAt: null,
      loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, loopIterations: 0, maxIterations: 25,
    } as any;
    useRunsStore.setState({ detailByRun: { r1: { run: { ...run, status: "paused" }, stages: [blocked] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);

    // Paused at a checkpoint: the decision surface is shown; the header run
    // controls stay mounted but disabled (they fade, no layout shift), and
    // the decision suppresses the stage beacon (Law 2 — one beacon).
    expect(screen.getByText("CHECKPOINT")).toBeInTheDocument();
    expect(screen.getByTitle("Pause at the next stage")).toBeDisabled();
    expect(screen.getByText("beacon:null")).toBeInTheDocument();

    // Resumed: the control bar adapts to the running controls (no decision).
    act(() => {
      useRunsStore.setState({
        detailByRun: { r1: { run: { ...run, status: "running" }, stages: [{ ...blocked, status: "running" }] } },
      });
    });
    expect(screen.queryByText("CHECKPOINT")).not.toBeInTheDocument();
    expect(screen.getByTitle("Pause at the next stage")).toBeEnabled();
  });
});

describe("DirectCanvas result card (#1321)", () => {
  afterEach(() => { vi.useRealTimers(); });
  beforeEach(() => {
    useRunsStore.setState({
      runsByWs: {}, activeRunIdByWs: {}, detailByRun: {}, selectedStageByRun: {},
      selectedRunIdByWs: {}, liveByStage: {},
      loadRuns: vi.fn(async () => {}),
      refreshDetail: vi.fn(async () => {}),
    });
  });
  const mount = () => render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);

  it("takes the focus pane once the last stage waits at its gate, and only then", () => {
    vi.useFakeTimers();
    const s1 = mkStage("s1", 0, "done");
    useRunsStore.setState({ detailByRun: { r1: { run, stages: [s1, mkStage("s2", 1, "running")] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    mount();
    expect(screen.getByText("STAGEFOCUS")).toBeInTheDocument();
    act(() => {
      useRunsStore.setState({ detailByRun: { r1: { run, stages: [s1, { ...mkStage("s2", 1, "awaiting_checkpoint"), startedAt: "t" }] } } });
    });
    act(() => { vi.advanceTimersByTime(130); });
    expect(screen.getByText("RESULTCARD")).toBeInTheDocument();
    expect(screen.queryByText("STAGEFOCUS")).not.toBeInTheDocument();
  });

  it("isn't shown at an earlier gate", () => {
    useRunsStore.setState({ detailByRun: { r1: { run, stages: [mkStage("s1", 0, "awaiting_checkpoint"), mkStage("s2", 1, "pending")] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    mount();
    expect(screen.getByText("STAGEFOCUS")).toBeInTheDocument();
    expect(screen.queryByText("RESULTCARD")).not.toBeInTheDocument();
  });

  it("gives way to a picked stage, and comes back when that stage is picked again", () => {
    vi.useFakeTimers();
    const done = { ...run, status: "completed" as const };
    useRunsStore.setState({ detailByRun: { r1: { run: done, stages: [mkStage("s1", 0, "done"), mkStage("s2", 1, "done")] } } });
    useRunsStore.getState().selectRun("w1", "r1");
    mount();
    expect(screen.getByText("RESULTCARD")).toBeInTheDocument();
    fireEvent.click(screen.getByText("pick s2"));
    act(() => { vi.advanceTimersByTime(130); });
    expect(screen.getByText("STAGEFOCUS")).toBeInTheDocument();
    fireEvent.click(screen.getByText("pick s2"));
    act(() => { vi.advanceTimersByTime(130); });
    expect(screen.getByText("RESULTCARD")).toBeInTheDocument();
  });
});

describe("DirectCanvas · a First build before any stage started (#1318, moment 5a)", () => {
  beforeEach(() => {
    useRunsStore.setState({
      runsByWs: {}, activeRunIdByWs: {}, detailByRun: {}, selectedStageByRun: {},
      selectedRunIdByWs: {}, liveByStage: {},
      loadRuns: vi.fn(async () => {}),
      refreshDetail: vi.fn(async () => {}),
    });
  });

  it("says the boundary is being proven, then offers to begin step by step when it didn't hold", () => {
    const first = mkStage("s1", 0, "pending");
    const next = mkStage("s2", 1, "pending");
    useRunsStore.setState({
      detailByRun: { r1: { run: { ...run, budgetUsd: 2 }, stages: [first, next], firstBuild: true, posture: "first_build", boundaryProof: null } },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(screen.getByText("STAGEFOCUS proving")).toBeInTheDocument();
    expect(screen.queryByText("UNPROVEN")).not.toBeInTheDocument();
    // The promise rides in the run header.
    expect(document.querySelector('[data-tour="first-build-chip"]')).toHaveTextContent("ends with a first working slice");

    act(() => {
      useRunsStore.setState({
        detailByRun: {
          r1: {
            run: { ...run, status: "paused", budgetUsd: 2 },
            stages: [{ ...first, status: "awaiting_checkpoint" }, next],
            firstBuild: true,
            posture: null,
            boundaryProof: { kind: "boundary", proven: false, at: "t", profile: null, probes: [] },
          },
        },
      });
    });
    expect(screen.getByText("UNPROVEN")).toBeInTheDocument();
    expect(screen.getByText("STAGEFOCUS")).toBeInTheDocument();
  });

  it("once a stage started, a later park is the gated run's own", () => {
    const first = { ...mkStage("s1", 0, "done"), startedAt: "t" };
    const next = mkStage("s2", 1, "awaiting_checkpoint");
    useRunsStore.setState({
      detailByRun: {
        r1: {
          run: { ...run, status: "paused" },
          stages: [first, next],
          firstBuild: true,
          posture: null,
          boundaryProof: { kind: "boundary", proven: false, at: "t", profile: null, probes: [] },
        },
      },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(screen.queryByText("UNPROVEN")).not.toBeInTheDocument();
    expect(screen.getByText("CHECKPOINT")).toBeInTheDocument();
  });
});

const { useFirstBuildStore } = await import("../stores/firstBuildStore");

describe("DirectCanvas · the end of a First build (#1318, B4)", () => {
  const five = (last: string, parkAt: number | null = null) =>
    [0, 1, 2, 3, 4].map((i) => ({
      ...mkStage(`s${i}`, i, i === 4 ? last : parkAt === i ? "awaiting_checkpoint" : parkAt != null && i > parkAt ? "pending" : "done"),
      startedAt: parkAt != null && i >= parkAt ? null : "t",
    }));
  let resolve: ReturnType<typeof vi.fn>;
  let raiseBudget: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resolve = vi.fn(async () => true);
    raiseBudget = vi.fn(async () => true);
    useFirstBuildStore.setState({ keptAt: null, looking: {} });
    useRunsStore.setState({
      runsByWs: {}, activeRunIdByWs: {}, detailByRun: {}, selectedStageByRun: {},
      selectedRunIdByWs: {}, liveByStage: {},
      loadRuns: vi.fn(async () => {}),
      refreshDetail: vi.fn(async () => {}),
      resolve: resolve as never,
      raiseBudget: raiseBudget as never,
    });
  });

  it("Keep it approves the last gate, and only that click makes the Octo celebrate", async () => {
    useRunsStore.setState({
      detailByRun: { r1: { run: { ...run, status: "paused", budgetUsd: 2 }, stages: five("awaiting_checkpoint"), firstBuild: true, posture: "first_build" } },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(useFirstBuildStore.getState().keptAt).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText("keep")); });
    expect(resolve).toHaveBeenCalledWith("r1", "s4", "approve");
    // Accepted is not kept: the Octo waits for the run to complete.
    expect(useFirstBuildStore.getState().keptAt).toBeNull();
    act(() => {
      useRunsStore.setState({
        detailByRun: { r1: { run: { ...run, status: "completed", budgetUsd: 2 }, stages: five("done"), firstBuild: true, posture: "first_build" } },
      });
    });
    expect(useFirstBuildStore.getState().keptAt).not.toBeNull();
  });

  it("a First build that completes without that click doesn't celebrate", () => {
    useRunsStore.setState({
      detailByRun: { r1: { run: { ...run, status: "paused", budgetUsd: 2 }, stages: five("awaiting_checkpoint"), firstBuild: true, posture: "first_build" } },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    act(() => {
      useRunsStore.setState({
        detailByRun: { r1: { run: { ...run, status: "completed", budgetUsd: 2 }, stages: five("done"), firstBuild: true, posture: "first_build" } },
      });
    });
    expect(useFirstBuildStore.getState().keptAt).toBeNull();
  });

  it("ended at a budget stop, the card stays on what exists after a restart", () => {
    useRunsStore.setState({
      detailByRun: { r1: { run: { ...run, status: "aborted", costUsd: 2, budgetUsd: 2 }, stages: five("pending", 2), firstBuild: true, posture: "first_build" } },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
    expect(screen.getByText("RESULTCARD")).toBeInTheDocument();
  });

  it("at a budget stop, Stop and look opens the result card on what exists; a raise continues", async () => {
    useRunsStore.setState({
      detailByRun: { r1: { run: { ...run, status: "paused", costUsd: 2, budgetUsd: 2 }, stages: five("pending", 2), firstBuild: true, posture: "first_build" } },
    });
    useRunsStore.getState().selectRun("w1", "r1");
    vi.useFakeTimers();
    try {
      render(<DirectCanvas active workspaceId="w1" defaultTask="" linkedIssueKey={null} workspacePath="/tmp" />);
      expect(screen.queryByText("RESULTCARD")).not.toBeInTheDocument();
      fireEvent.click(screen.getByText("look"));
      act(() => { vi.advanceTimersByTime(130); });
      expect(screen.getByText("RESULTCARD")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
    await act(async () => { fireEvent.click(screen.getByText("raise")); });
    expect(raiseBudget).toHaveBeenCalledWith("r1", 3);
    expect(resolve).toHaveBeenCalledWith("r1", "s2", "approve");
    expect(useFirstBuildStore.getState().looking.r1).toBeUndefined();
  });
});
