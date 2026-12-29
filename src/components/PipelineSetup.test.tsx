import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const PIPE = { pipeline: { id: "p1", name: "Feature Factory", description: "d", isBuiltin: true, createdAt: "t" },
  stages: [
    { id: "s0", pipelineId: "p1", position: 0, role: "plan", agentModel: "m", substrate: "api", checkpoint: false,
      loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
    { id: "s1", pipelineId: "p1", position: 1, role: "implement", agentModel: "m", substrate: "api", checkpoint: false,
      loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
  ] };

const storeState = vi.hoisted(() => ({
  pipelines: [] as any[],
  loaded: true,
  load: vi.fn(),
  error: null as string | null,
  setPlanAutoResume: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../stores/pipelineStore", () => ({
  usePipelineStore: Object.assign((sel: any) => sel(storeState), { getState: () => storeState }),
}));
vi.mock("./ModelPicker", () => ({
  ModelPicker: ({ activeModel, onSelectModel }: { activeModel: string; onSelectModel: (m: string) => void }) => (
    <button onClick={() => onSelectModel("m2")}>model:{activeModel}</button>
  ),
}));
const entitlementState = vi.hoisted(() => ({ usage: { used: 4, limit: 25 } as { used: number; limit: number | null } | null }));
vi.mock("../hooks/useEntitlement", () => ({
  useEntitlement: () => ({ usage: entitlementState.usage, hasFeature: () => false }),
}));
const estimateMock = vi.hoisted(() => vi.fn());
const cliVersionMock = vi.hoisted(() => vi.fn());
const floorNoteMock = vi.hoisted(() => vi.fn());
const knownBadMock = vi.hoisted(() => vi.fn());
const homeInstructionsMock = vi.hoisted(() => vi.fn());
<<<<<<< HEAD
const autoMemoryMock = vi.hoisted(() => vi.fn());
||||||| 8ef23cbd
=======
const userSettingsMock = vi.hoisted(() => vi.fn());
>>>>>>> origin/main
const codexTrustMock = vi.hoisted(() => vi.fn());
const repoHooksMock = vi.hoisted(() => vi.fn());
const skillShellOffMock = vi.hoisted(() => vi.fn());
const setSkillShellOffMock = vi.hoisted(() => vi.fn());
const acknowledgeHooksMock = vi.hoisted(() => vi.fn());
const repoCrewsMock = vi.hoisted(() => vi.fn());
const readRepoCrewMock = vi.hoisted(() => vi.fn());
const planResumeDefaultMock = vi.hoisted(() => vi.fn());
const retirementsMock = vi.hoisted(() => vi.fn());
const managedEffortMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("./Toasts", async (importOriginal) => ({ ...(await importOriginal<any>()), pushToast: toastMock }));
vi.mock("../lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    ipc: {
<<<<<<< HEAD
      ...actual.ipc, estimateRunCost: estimateMock, claudeCliVersion: cliVersionMock, claudeModelFloorNote: floorNoteMock, claudeKnownBadNote: knownBadMock, claudeHomeInstructionsNote: homeInstructionsMock, autoMemoryNote: autoMemoryMock, codexTrustNote: codexTrustMock, repoHooksNotice: repoHooksMock,
||||||| 8ef23cbd
      ...actual.ipc, estimateRunCost: estimateMock, claudeCliVersion: cliVersionMock, claudeModelFloorNote: floorNoteMock, claudeKnownBadNote: knownBadMock, claudeHomeInstructionsNote: homeInstructionsMock, codexTrustNote: codexTrustMock, repoHooksNotice: repoHooksMock,
=======
      ...actual.ipc, estimateRunCost: estimateMock, claudeCliVersion: cliVersionMock, claudeModelFloorNote: floorNoteMock, claudeKnownBadNote: knownBadMock, claudeHomeInstructionsNote: homeInstructionsMock, claudeUserSettingsNote: userSettingsMock, codexTrustNote: codexTrustMock, repoHooksNotice: repoHooksMock,
>>>>>>> origin/main
      skillShellOff: skillShellOffMock, setSkillShellOff: setSkillShellOffMock, acknowledgeRepoHooks: acknowledgeHooksMock,
      listRepoCrews: repoCrewsMock, readRepoCrew: readRepoCrewMock,
      planAutoResumeDefault: planResumeDefaultMock, modelRetirements: retirementsMock, managedClaudeEffort: managedEffortMock,
    },
  };
});

const { PipelineSetup } = await import("./PipelineSetup");
const { useRunsStore } = await import("../stores/runsStore");
const { useMissionsStore } = await import("../stores/missionsStore");

const PERF = { pipeline: { id: "pperf", name: "Perf probe", description: "d", isBuiltin: true, createdAt: "t" },
  stages: [
    { id: "ps0", pipelineId: "pperf", position: 0, role: "critique", agentModel: "m", substrate: "api", checkpoint: false,
      loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
  ] };

// Fix A: dangling-selectedId recovery — the store mock returns the same shared
// slice, so we cannot cheaply simulate "store reloads without the previously-selected id" in a
// second render. The effect logic is exercised indirectly: the existing tests confirm section III
// renders (auto-select picked pipelines[0]) when `selectedId` starts null, which is the same
// `!exists` branch that now also fires on a dangling id.  Manual test: delete the selected
// pipeline in the app → section III + Begin reappear immediately (was: vanished with no recovery).

beforeEach(() => {
  storeState.pipelines = [PIPE];
  storeState.loaded = true;
  storeState.error = null;
  entitlementState.usage = { used: 4, limit: 25 };
  estimateMock.mockReset();
  estimateMock.mockResolvedValue({ estimateUsd: 0.05, baselineUsd: 0.4 });
  useRunsStore.setState({ launcherPrefill: null });
  useMissionsStore.setState({ missionByWorkspaceId: {} });
  repoCrewsMock.mockReset();
  repoCrewsMock.mockResolvedValue([]);
  floorNoteMock.mockReset();
  floorNoteMock.mockResolvedValue(null);
  knownBadMock.mockReset();
  knownBadMock.mockResolvedValue(null);
  homeInstructionsMock.mockReset();
  homeInstructionsMock.mockResolvedValue(null);
<<<<<<< HEAD
  autoMemoryMock.mockReset();
  autoMemoryMock.mockResolvedValue(null);
||||||| 8ef23cbd
=======
  userSettingsMock.mockReset();
  userSettingsMock.mockResolvedValue(null);
>>>>>>> origin/main
  codexTrustMock.mockReset();
  codexTrustMock.mockResolvedValue(null);
  repoHooksMock.mockReset();
  repoHooksMock.mockResolvedValue(null);
  skillShellOffMock.mockReset();
  skillShellOffMock.mockResolvedValue(false);
  setSkillShellOffMock.mockReset();
  setSkillShellOffMock.mockResolvedValue(undefined);
  acknowledgeHooksMock.mockReset();
  acknowledgeHooksMock.mockResolvedValue(undefined);
  planResumeDefaultMock.mockReset();
  planResumeDefaultMock.mockResolvedValue(true);
  retirementsMock.mockReset();
  retirementsMock.mockResolvedValue([]);
  storeState.setPlanAutoResume.mockReset();
  storeState.setPlanAutoResume.mockResolvedValue(undefined);
  storeState.load.mockReset();
  storeState.load.mockResolvedValue(undefined);
  storeState.save.mockReset();
  managedEffortMock.mockReset();
  managedEffortMock.mockResolvedValue({ locked: null, max: null });
  toastMock.mockReset();
});

describe("PipelineSetup — Resume after a plan limit (#831)", () => {
  const claudePipe = (planAutoResume?: boolean | null) => ({
    pipeline: { id: "pc", name: "CLI crew", description: "d", isBuiltin: false, createdAt: "t", planAutoResume },
    stages: [
      { id: "c0", pipelineId: "pc", position: 0, role: "implement", agentModel: "claude-sonnet-5-5", substrate: "cli", checkpoint: false,
        loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
    ],
  });
  const renderLauncher = () =>
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);

  it("is on by default for a crew with a Claude Code stage, with its tour anchor", async () => {
    storeState.pipelines = [claudePipe()];
    renderLauncher();
    const toggle = await screen.findByTestId("launcher-plan-resume");
    expect(toggle).toHaveAccessibleName("Resume after a plan limit");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle.closest('[data-tour="direct-launcher-plan-resume"]')).not.toBeNull();
    expect(screen.getByText(/then continues the same session/)).toBeInTheDocument();
  });

  it("follows the Settings default until the crew chooses, then the crew's choice wins", async () => {
    planResumeDefaultMock.mockResolvedValue(false);
    storeState.pipelines = [claudePipe()];
    const { unmount } = renderLauncher();
    const toggle = await screen.findByTestId("launcher-plan-resume");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(screen.getByText(/waits for you to resume it/)).toBeInTheDocument();
    unmount();
    storeState.pipelines = [claudePipe(true)];
    renderLauncher();
    const chosen = await screen.findByTestId("launcher-plan-resume");
    await act(async () => {});
    expect(chosen).toHaveAttribute("aria-checked", "true");
  });

  it("switching it saves the choice for this crew", async () => {
    storeState.pipelines = [claudePipe()];
    renderLauncher();
    fireEvent.click(await screen.findByTestId("launcher-plan-resume"));
    expect(storeState.setPlanAutoResume).toHaveBeenCalledWith("pc", false);
  });

  it("is not offered for a crew with no Claude Code stage", async () => {
    renderLauncher();
    await act(async () => {});
    expect(screen.queryByTestId("launcher-plan-resume")).not.toBeInTheDocument();
    expect(planResumeDefaultMock).not.toHaveBeenCalled();
  });
});

describe("PipelineSetup crews from the repo", () => {
  it("lists .octopush/crews files read-only and forks one through the review sheet", async () => {
    const { useCrewImportStore } = await import("../stores/crewImportStore");
    useCrewImportStore.getState().close();
    repoCrewsMock.mockResolvedValue([
      { file: "relay.octocrew.json", name: "Repo relay", description: "", stageCount: 3, problem: null },
      { file: "broken.octocrew.json", name: "broken", description: "", stageCount: 0, problem: "This isn't JSON" },
    ]);
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(await screen.findByText("Repo relay")).toBeInTheDocument();
    expect(repoCrewsMock).toHaveBeenCalledWith("/tmp/w1");
    // A label in the label voice (#1352): sans, uppercase by CSS.
    expect(screen.getByText("From this repo")).toHaveClass("octo-label");
    expect(screen.getByText("This isn't JSON")).toBeInTheDocument();
    // Only the valid file can be forked, and forking only opens the review.
    const forks = screen.getAllByRole("button", { name: "Fork into my library" });
    expect(forks).toHaveLength(1);
    readRepoCrewMock.mockResolvedValue("{\"octocrew\":1}");
    fireEvent.click(forks[0]);
    // The text is read only on Fork, through the backend's safe reader.
    await waitFor(() => expect(useCrewImportStore.getState().open).toBe(true));
    expect(readRepoCrewMock).toHaveBeenCalledWith("/tmp/w1", "relay.octocrew.json");
    const s = useCrewImportStore.getState();
    expect(s.text).toBe("{\"octocrew\":1}");
    expect(s.origin).toBe(".octopush/crews/relay.octocrew.json");
  });

  it("hides the group when the repo has no crews", async () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await waitFor(() => expect(repoCrewsMock).toHaveBeenCalled());
    expect(screen.queryByText("From this repo")).not.toBeInTheDocument();
  });
});

describe("PipelineSetup begin gate", () => {
  it("disables Begin + shows the helper when a run is executing", () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun onEditPipeline={vi.fn()} />);
    const begin = screen.getByRole("button", { name: /Begin the run/i });
    // Disabled says why (#1352): focusable, aria-disabled, the reason as its
    // title and in the line under the card.
    expect(begin).toHaveAttribute("aria-disabled", "true");
    expect(begin).toHaveAttribute("title", "A run is in progress — finish or abort it before starting another.");
    expect(screen.getByText(/A run is in progress/i)).toBeInTheDocument();
  });

  it("enables Begin when no run is executing and a task is set", () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.getByRole("button", { name: /Begin the run/i })).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/A run is in progress/i)).not.toBeInTheDocument();
  });
});

describe("PipelineSetup budget field", () => {
  it("reads the budget at rest as the At most fact, and changes it one click away (#1352)", () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="t" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const fact = screen.getByRole("button", { name: "At most: no budget" });
    expect(screen.queryByPlaceholderText("no budget")).not.toBeInTheDocument();
    fireEvent.click(fact);
    const pop = screen.getByRole("dialog", { name: "At most" });
    const input = screen.getByPlaceholderText("no budget");
    expect(pop).toContainElement(input);
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("The crew stops and asks when it reaches this.")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "1.5" } });
    expect(screen.getByRole("button", { name: "At most: $1.50" })).toBeInTheDocument();
  });

  it("passes the parsed budget to onBegin", () => {
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /^At most:/ }));
    fireEvent.change(screen.getByPlaceholderText("no budget"), { target: { value: "2.50" } });
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("p1", "build it", [], 2.5);
  });

  it("passes null when the budget is empty or invalid", () => {
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const begin = screen.getByRole("button", { name: /Begin the run/i });
    fireEvent.click(begin); // empty
    expect(onBegin).toHaveBeenLastCalledWith("p1", "build it", [], null);
    fireEvent.click(screen.getByRole("button", { name: /^At most:/ }));
    fireEvent.change(screen.getByPlaceholderText("no budget"), { target: { value: "free" } });
    fireEvent.click(begin); // unparseable
    expect(onBegin).toHaveBeenLastCalledWith("p1", "build it", [], null);
    fireEvent.change(screen.getByPlaceholderText("no budget"), { target: { value: "-3" } });
    fireEvent.click(begin); // non-positive
    expect(onBegin).toHaveBeenLastCalledWith("p1", "build it", [], null);
    fireEvent.change(screen.getByPlaceholderText("no budget"), { target: { value: "0" } });
    fireEvent.click(begin); // zero is no budget
    expect(onBegin).toHaveBeenLastCalledWith("p1", "build it", [], null);
  });
});

describe("PipelineSetup intent auto-select", () => {
  it("default-selects the intent-matched builtin (perf → Perf probe)", () => {
    storeState.pipelines = [PIPE, PERF];
    useMissionsStore.setState({ missionByWorkspaceId: { w1: { intent: "perf" } as any } });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="find the slowdown" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("pperf", "find the slowdown", [], null);
  });

  it("falls back to the first builtin when the intent has no mapping", () => {
    storeState.pipelines = [PIPE, PERF];
    useMissionsStore.setState({ missionByWorkspaceId: { w1: { intent: "build" } as any } });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="ship it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("p1", "ship it", [], null);
  });
});

describe("PipelineSetup designed states", () => {
  it("renders the ceremony header", () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Direct the work" })).toBeInTheDocument();
    expect(screen.getByText("A crew of agents, your brief, one run.")).toBeInTheDocument();
  });

  it("shows skeletons while pipelines load, not the error card", () => {
    storeState.loaded = false;
    storeState.pipelines = [];
    const { container } = render(
      <PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(container.querySelectorAll(".h-24").length).toBe(3); // three skeleton cards
  });

  it("shows 'estimating…' until the estimate arrives", () => {
    estimateMock.mockReturnValue(new Promise(() => {})); // never resolves
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.getByText("estimating…")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument(); // no zero flash
  });

  it("draws the crew as a quiet line — no numerals, no arrows", () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.getByText("Plan")).toBeInTheDocument();
    expect(screen.getByText("Implement")).toBeInTheDocument();
    expect(screen.queryByText("⟶")).not.toBeInTheDocument();
    expect(screen.queryByText("I")).not.toBeInTheDocument();
    expect(screen.queryByText("II")).not.toBeInTheDocument();
  });

  it("shows the p25–p75 range, then the savings, with a per-stage breakdown on hover", async () => {
    estimateMock.mockResolvedValue({
      estimateUsd: 0.7, baselineUsd: 1.84, lowUsd: 0.4, highUsd: 1.1, confidence: "history", unpricedStages: 0,
      perStage: [
        { position: 0, role: "plan", effort: "medium", model: "claude-haiku-4-5", lowUsd: 0.05, highUsd: 0.1, samples: 6, rough: false },
        { position: 1, role: "implement", effort: null, model: "claude-sonnet-4-6", lowUsd: 0.35, highUsd: 1.0, samples: 4, rough: false },
      ],
    });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const range = await screen.findByTestId("estimate-range");
    expect(range.textContent).toBe("est. $0.40–$1.10");
    const saves = screen.getByTestId("estimate-savings");
    expect(saves.textContent).toBe("· saves ~62% vs all-premium");
    expect(saves.className).toContain("text-octo-verdigris");
    // the range leads; the savings follow it
    expect(range.compareDocumentPosition(saves) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const title = range.getAttribute("title") ?? "";
    expect(title).toContain("plan · claude-haiku-4-5 · medium  $0.05–$0.10  (6 past runs)");
    expect(title).toContain("implement · claude-sonnet-4-6  $0.35–$1.00  (4 past runs)");
    expect(screen.queryByTestId("estimate-rough")).not.toBeInTheDocument();
  });

  it("labels a cold-start estimate rough", async () => {
    estimateMock.mockResolvedValue({
      estimateUsd: 0.2, baselineUsd: 0.2, lowUsd: 0.1, highUsd: 0.3, confidence: "rough",
      perStage: [{ position: 0, role: "plan", effort: null, model: "m", lowUsd: 0.1, highUsd: 0.3, samples: 0, rough: true }],
    });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect((await screen.findByTestId("estimate-rough")).textContent).toBe("· rough");
    // nothing to save against the same model: no savings fragment
    expect(screen.queryByTestId("estimate-savings")).not.toBeInTheDocument();
  });

  it("reads 'unpriced', never $0, when no stage model has a price", async () => {
    estimateMock.mockResolvedValue({
      estimateUsd: 0, baselineUsd: 0, lowUsd: 0, highUsd: 0, confidence: "rough",
      unpricedModels: ["claude-mythos-1"], unpricedStages: 2,
      perStage: [
        { position: 0, role: "plan", effort: null, model: "claude-mythos-1", lowUsd: null, highUsd: null, samples: 0, rough: true },
        { position: 1, role: "implement", effort: null, model: "claude-mythos-1", lowUsd: null, highUsd: null, samples: 0, rough: true },
      ],
    });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect((await screen.findByTestId("estimate-range")).textContent).toBe("est. unpriced");
    expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("estimate-rough")).not.toBeInTheDocument();
  });

  it("still renders a single-figure estimate without the range fields", async () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    expect((await screen.findByTestId("estimate-range")).textContent).toBe("est. ~$0.05");
    expect(screen.getByTestId("estimate-savings").textContent).toBe("· saves ~88% vs all-premium");
  });

  it("names unpriced stage models and, with a budget, says it cannot be enforced", async () => {
    estimateMock.mockResolvedValue({
      estimateUsd: 0.05, baselineUsd: 0.4, unpricedModels: ["claude-mythos-1"], unpricedStages: 2,
    });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const tag = await screen.findByTestId("estimate-unpriced");
    expect(tag.textContent).toBe("· claude-mythos-1 unpriced");
    expect(tag.getAttribute("title")).toContain("claude-mythos-1");
    expect(screen.queryByTestId("estimate-budget-unenforceable")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^At most:/ }));
    fireEvent.change(screen.getByPlaceholderText("no budget"), { target: { value: "2" } });
    expect(screen.getByTestId("estimate-budget-unenforceable").textContent).toBe("· budget not enforceable: 2 stages unpriced");
  });

  it("shows no unpriced note when every stage is priced", async () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await screen.findByTestId("estimate-range");
    expect(screen.queryByTestId("estimate-unpriced")).not.toBeInTheDocument();
  });

  describe("re-estimating", () => {
    const FIRST = { estimateUsd: 0.7, baselineUsd: 1.84, lowUsd: 0.4, highUsd: 1.1, confidence: "history" };
    const SECOND = { estimateUsd: 0.2, baselineUsd: 1.84, lowUsd: 0.1, highUsd: 0.3, confidence: "history" };
    const overrideFirstStage = () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
      fireEvent.click(screen.getAllByText("model:m")[0]);
    };
    const deferred = () => {
      let resolve!: (v: unknown) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    it("keeps the previous range on a model change, then replaces it", async () => {
      estimateMock.mockResolvedValueOnce(FIRST);
      const next = deferred();
      estimateMock.mockReturnValueOnce(next.promise);
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
      expect((await screen.findByTestId("estimate-range")).textContent).toBe("est. $0.40–$1.10");
      overrideFirstStage();
      expect(estimateMock).toHaveBeenLastCalledWith("p1", [[0, "m2"]]);
      expect(screen.getByTestId("estimate-range").textContent).toBe("est. $0.40–$1.10");
      expect(screen.queryByText("estimating…")).not.toBeInTheDocument();
      next.resolve(SECOND);
      await waitFor(() => expect(screen.getByTestId("estimate-range").textContent).toBe("est. $0.10–$0.30"));
    });

    it("drops the stale range when the re-estimate fails", async () => {
      estimateMock.mockResolvedValueOnce(FIRST);
      const next = deferred();
      estimateMock.mockReturnValueOnce(next.promise);
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
      await screen.findByTestId("estimate-range");
      overrideFirstStage();
      next.reject(new Error("db busy"));
      expect((await screen.findByTestId("estimate-unavailable")).textContent).toBe("est. unavailable");
      expect(screen.queryByTestId("estimate-range")).not.toBeInTheDocument();
      expect(screen.queryByText(/\$0\.40/)).not.toBeInTheDocument();
    });

    it("clears to 'estimating…' when the crew changes", async () => {
      storeState.pipelines = [PIPE, PERF];
      estimateMock.mockResolvedValueOnce(FIRST);
      estimateMock.mockReturnValueOnce(new Promise(() => {})); // never resolves
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
      await screen.findByTestId("estimate-range");
      fireEvent.click(screen.getByText("Perf probe"));
      expect(estimateMock).toHaveBeenLastCalledWith("pperf", undefined);
      expect(screen.getByText("estimating…")).toBeInTheDocument();
      expect(screen.queryByTestId("estimate-range")).not.toBeInTheDocument();
    });
  });

  it("the beacon lands on Begin only when ready (Law 2)", () => {
    const { container, rerender } = render(
      <PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />,
    );
    expect(container.querySelectorAll(".octo-stage-pulse")).toHaveLength(1); // the CTA
    rerender(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun onEditPipeline={vi.fn()} />);
    expect(container.querySelectorAll(".octo-stage-pulse")).toHaveLength(0); // executing → ghost, calm
  });

  it("⌘⏎ in the brief begins the run when ready — and only then", () => {
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    fireEvent.keyDown(screen.getByLabelText("The brief"), { key: "Enter", metaKey: true });
    expect(onBegin).toHaveBeenCalledWith("p1", "build it", [], null);
    onBegin.mockClear();
    fireEvent.change(screen.getByLabelText("The brief"), { target: { value: "   " } });
    fireEvent.keyDown(screen.getByLabelText("The brief"), { key: "Enter", metaKey: true });
    expect(onBegin).not.toHaveBeenCalled(); // blank brief → not ready
  });

  it("an exhausted quota ghosts the CTA and says why", () => {
    entitlementState.usage = { used: 25, limit: 25 };
    const { container } = render(
      <PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />,
    );
    expect(container.querySelectorAll(".octo-stage-pulse")).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Begin the run/i })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Monthly Direct runs are used up.")).toBeInTheDocument();
  });
});

describe("PipelineSetup launcher prefill (R3)", () => {
  const PIPE2 = { pipeline: { id: "p2", name: "Second", description: "d", isBuiltin: false, createdAt: "t" },
    stages: [
      { id: "t0", pipelineId: "p2", position: 0, role: "plan", agentModel: "m", substrate: "api", checkpoint: false,
        loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
      { id: "t1", pipelineId: "p2", position: 1, role: "implement", agentModel: "m", substrate: "api", checkpoint: false,
        loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
    ] };

  it("applies task + pipeline + overrides from the prefill, then clears it", () => {
    storeState.pipelines = [PIPE, PIPE2];
    useRunsStore.getState().setLauncherPrefill({
      task: "run it back", pipelineId: "p2", overrides: [[0, "m2"], [1, "m"]],
    });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.getByDisplayValue("run it back")).toBeInTheDocument();
    expect(useRunsStore.getState().launcherPrefill).toBeNull(); // consumed once
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    // the override equal to the pipeline default ("m" at position 1) is filtered out
    expect(onBegin).toHaveBeenCalledWith("p2", "run it back", [[0, "m2"]], null);
  });

  it("a genesis promise's budget carries into the field (#1318)", () => {
    storeState.pipelines = [PIPE, PIPE2];
    useRunsStore.getState().setLauncherPrefill({ task: "a page", pipelineId: "p2", overrides: [], budgetUsd: 2 });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "At most: $2.00" }));
    expect(screen.getByPlaceholderText("no budget")).toHaveValue("2.00");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("p2", "a page", [], 2);
  });

  it("falls back to task-only when the pipeline no longer exists", () => {
    useRunsStore.getState().setLauncherPrefill({
      task: "ghost pipeline run", pipelineId: "ghost", overrides: [[0, "m2"]],
    });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.getByDisplayValue("ghost pipeline run")).toBeInTheDocument();
    expect(useRunsStore.getState().launcherPrefill).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    // default pipeline, no stale overrides
    expect(onBegin).toHaveBeenCalledWith("p1", "ghost pipeline run", [], null);
  });

  it("an append prefill keeps the brief the user already typed and adds below it", () => {
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const brief = screen.getByRole("textbox", { name: /brief/i }) as HTMLTextAreaElement;
    fireEvent.change(brief, { target: { value: "keep my notes" } });
    act(() => {
      useRunsStore.getState().setLauncherPrefill({
        task: "CI checks are failing", pipelineId: "", overrides: [], workspaceId: "w1", append: true,
      });
    });
    expect(brief.value).toBe("keep my notes\n\nCI checks are failing");
    expect(useRunsStore.getState().launcherPrefill).toBeNull();
  });
});

describe("PipelineSetup Claude Code version preflight", () => {
  const cliPipe = (agentModel: string) => ({
    pipeline: { id: "pc", name: "CLI crew", description: "d", isBuiltin: true, createdAt: "t" },
    stages: [
      { id: "c0", pipelineId: "pc", position: 0, role: "implement", agentModel, substrate: "cli", checkpoint: false,
        loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25 },
    ],
  });

  beforeEach(async () => {
    const { resetClaudeCliVersionCache } = await import("../lib/claudeCli");
    resetClaudeCliVersionCache();
    cliVersionMock.mockReset();
  });

  it("warns on an old CLI but still lets the run begin", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-4-6")];
    cliVersionMock.mockResolvedValue({ version: "2.1.307", floor: "2.1.314", belowFloor: true });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-claude-cli-update");
    expect(note.textContent).toContain("Update Claude Code (2.1.314 or newer recommended)");
    expect(note.textContent).toContain("2.1.307");
    expect(note.textContent).toContain("wrong token usage");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("pc", "build it", [], null);
  });

  it("stays quiet on a current CLI", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-4-6")];
    cliVersionMock.mockResolvedValue({ version: "2.1.316", floor: "2.1.314", belowFloor: false });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await vi.waitFor(() => expect(cliVersionMock).toHaveBeenCalled());
    expect(screen.queryByTestId("launcher-claude-cli-update")).not.toBeInTheDocument();
  });

  const escapeFix = { version: "2.1.319", reason: "fixes a sandbox escape when creating a worktree" };

  it("names a missing security fix on a tested CLI, and the run can still begin", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-4-6")];
    cliVersionMock.mockResolvedValue({ version: "2.1.316", floor: "2.1.314", belowFloor: false, securityFix: escapeFix });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-claude-cli-update");
    expect(note.textContent).toContain("Update Claude Code: 2.1.319 fixes a sandbox escape when creating a worktree");
    expect(note.textContent).toContain("installed 2.1.316");
    expect(note.textContent).not.toContain("wrong token usage");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  it("shows the tested-floor note instead of the security one below the floor", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-4-6")];
    cliVersionMock.mockResolvedValue({
      version: "2.1.307", floor: "2.1.314", belowFloor: true, securityFix: escapeFix, recommended: "2.1.319",
    });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-claude-cli-update");
    // 2.1.314 still lacks the fix: the note names the version that has both.
    expect(note.textContent).toContain("Update Claude Code (2.1.319 or newer recommended)");
    expect(note.textContent).not.toContain("sandbox escape");
    expect(screen.getAllByTestId("launcher-claude-cli-update")).toHaveLength(1);
  });

  it("warns above Begin when under 2 GB is free, and the run can still begin", async () => {
    const { usePerfStore } = await import("../stores/perfStore");
    const GB = 1024 ** 3;
    const g = { rssBytes: 0, cpuPct: 0, processCount: 0 };
    usePerfStore.setState({ stats: { app: g, daemon: g, total: g, disk: { freeBytes: 1.4 * GB, totalBytes: 500 * GB }, ts: 1 } });
    const onBegin = vi.fn();
    try {
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
      const line = screen.getByTestId("launcher-low-disk");
      expect(line).toHaveTextContent("Only 1.4 GB free — this run may fail when the disk fills");
      expect(line).toHaveClass("text-octo-warning", "octo-tabular");
      fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
      expect(onBegin).toHaveBeenCalled();

      act(() => usePerfStore.setState({ stats: { app: g, daemon: g, total: g, disk: { freeBytes: 18 * GB, totalBytes: 500 * GB }, ts: 2 } }));
      expect(screen.queryByTestId("launcher-low-disk")).not.toBeInTheDocument();
    } finally {
      usePerfStore.setState({ stats: null });
    }
  });

  it("names a model this CLI is too old to launch, for a CLI stage or its escalation, and still lets the run begin", async () => {
    const pipe = cliPipe("claude-sonnet-5-5");
    pipe.stages.push({ ...pipe.stages[0], id: "c1", position: 1, agentModel: "claude-haiku-5-5", escalateModel: "claude-fable-5-2" } as any);
    pipe.stages.push({ ...pipe.stages[0], id: "c2", position: 2, agentModel: "claude-fable-5-2", substrate: "api" } as any);
    storeState.pipelines = [pipe];
    cliVersionMock.mockResolvedValue({ version: "2.1.316", floor: "2.1.314", belowFloor: false });
    floorNoteMock.mockResolvedValue({ label: "Fable 5.2", needs: "2.1.321", installed: "2.1.316" });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const line = await screen.findByTestId("launcher-claude-model-floor");
    expect(line).toHaveTextContent("Fable 5.2 needs Claude Code 2.1.321 or newer — this Mac has 2.1.316.");
    expect(line).toHaveClass("text-octo-warning");
    expect(line).toHaveAttribute("title", "A stage on this model may not run until Claude Code is updated. The run can still begin.");
    // Only the CLI stages' models (and the escalation) are checked; the API stage isn't.
    expect(floorNoteMock).toHaveBeenCalledWith(["claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  it("shows no model line when no stage needs a newer CLI", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    cliVersionMock.mockResolvedValue({ version: "2.1.316", floor: "2.1.314", belowFloor: false });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await vi.waitFor(() => expect(floorNoteMock).toHaveBeenCalled());
    expect(screen.queryByTestId("launcher-claude-model-floor")).not.toBeInTheDocument();
  });

  it("shows no model line when the CLI isn't found", async () => {
    storeState.pipelines = [cliPipe("claude-fable-5-2")];
    cliVersionMock.mockResolvedValue({ version: null, floor: "2.1.314", belowFloor: false });
    floorNoteMock.mockResolvedValue({ label: "Fable 5.2", needs: "2.1.321", installed: "2.1.316" });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await vi.waitFor(() => expect(cliVersionMock).toHaveBeenCalled());
    await screen.findByTestId("estimate-range");
    expect(floorNoteMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-claude-model-floor")).not.toBeInTheDocument();
  });

  it("names a Claude Code release to skip when a CLI stage runs a gateway model, and still lets the run begin", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-latest")];
    const knownBad = { version: "2.1.329", reason: "drops the retry", scope: "gatewayStages" };
    cliVersionMock.mockResolvedValue({ version: "2.1.329", floor: "2.1.314", belowFloor: false, securityFix: null, knownBad });
    const note = "Claude Code 2.1.329 drops the retry. A stage on a gateway model may fail every turn; update Claude Code.";
    knownBadMock.mockResolvedValue(note);
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const line = await screen.findByTestId("launcher-claude-known-bad");
    expect(line).toHaveTextContent(note);
    expect(line).toHaveAttribute("data-tour", "direct-launcher-known-bad");
    expect(knownBadMock).toHaveBeenCalledWith(["claude-sonnet-latest"]);
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  it("shows no known-bad line when the backend finds no gateway stage", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const knownBad = { version: "2.1.329", reason: "drops the retry", scope: "gatewayStages" };
    cliVersionMock.mockResolvedValue({ version: "2.1.329", floor: "2.1.314", belowFloor: false, knownBad });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await vi.waitFor(() => expect(knownBadMock).toHaveBeenCalledWith(["claude-sonnet-5-5"]));
    expect(screen.queryByTestId("launcher-claude-known-bad")).not.toBeInTheDocument();
  });

  it("never asks about a release to skip on any other version", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-latest")];
    cliVersionMock.mockResolvedValue({ version: "2.1.330", floor: "2.1.314", belowFloor: false, knownBad: null });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await vi.waitFor(() => expect(floorNoteMock).toHaveBeenCalled());
    expect(knownBadMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-claude-known-bad")).not.toBeInTheDocument();
  });

  it("notes quietly when Claude Code skips ~/.claude's instructions for a crew with a Claude Code stage", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    cliVersionMock.mockResolvedValue({ version: "2.1.347", floor: "2.1.314", belowFloor: false, knownBad: null });
    const note =
      "Claude Code 2.1.347+ skips ~/.claude/CLAUDE.md because CLAUDE_CONFIG_DIR points at /Users/dev/.claude-work. Copy it there, or unset CLAUDE_CONFIG_DIR for Octopush.";
    homeInstructionsMock.mockResolvedValue(note);
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const line = await screen.findByTestId("launcher-claude-home-instructions");
    expect(line).toHaveTextContent(note);
    expect(line).toHaveAttribute("data-tour", "direct-launcher-home-instructions");
    expect(line).toHaveClass("text-octo-sage");
    expect(line).not.toHaveClass("text-octo-warning");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  it("never asks whether ~/.claude's instructions are skipped for a crew with no Claude Code stage", async () => {
    homeInstructionsMock.mockResolvedValue("Claude Code 2.1.347+ skips ~/.claude/CLAUDE.md …");
    cliVersionMock.mockResolvedValue({ version: "2.1.347", floor: "2.1.314", belowFloor: false, knownBad: null });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await screen.findByTestId("estimate-range");
    expect(homeInstructionsMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-claude-home-instructions")).not.toBeInTheDocument();
  });

<<<<<<< HEAD
  describe("auto memory past its load limit (#2009)", () => {
    const over = {
      path: "/Users/dev/.claude/projects/-Users-dev-repo/memory/MEMORY.md",
      lines: 312,
      bytes: 31 * 1024,
      line: "This repo's Claude Code memory is 312 lines (31 KB), past the 200-line / 25 KB that Claude Code loads, so crew stages see only part of it.",
    };

    it("warns for an unsandboxed Claude Code stage, opens MEMORY.md, and still lets the run begin", async () => {
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      cliVersionMock.mockResolvedValue({ version: "2.1.354", floor: "2.1.314", belowFloor: false, knownBad: null });
      autoMemoryMock.mockResolvedValue(over);
      const onBegin = vi.fn();
      const onOpenFile = vi.fn();
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} onOpenFile={onOpenFile} />);
      const note = await screen.findByTestId("launcher-auto-memory");
      expect(autoMemoryMock).toHaveBeenCalledWith("/tmp/w1");
      expect(note).toHaveAttribute("data-tour", "direct-launcher-auto-memory");
      expect(note).toHaveTextContent(over.line);
      fireEvent.click(within(note).getByRole("button", { name: "Open MEMORY.md" }));
      expect(onOpenFile).toHaveBeenCalledWith(over.path);
      fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
      expect(onBegin).toHaveBeenCalled();
    });

    it("says nothing in a sandboxed mission, whose stages run with auto memory off", async () => {
      useMissionsStore.setState({ missionByWorkspaceId: { w1: { execIsolation: "sandbox" } as any } });
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      autoMemoryMock.mockResolvedValue(over);
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
      await screen.findByTestId("estimate-range");
      expect(autoMemoryMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId("launcher-auto-memory")).not.toBeInTheDocument();
    });

    it("never asks for a crew with no Claude Code stage", async () => {
      autoMemoryMock.mockResolvedValue(over);
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
      await screen.findByTestId("estimate-range");
      expect(autoMemoryMock).not.toHaveBeenCalled();
      expect(screen.queryByTestId("launcher-auto-memory")).not.toBeInTheDocument();
    });

    it("has no open action without an editor to open it in", async () => {
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      autoMemoryMock.mockResolvedValue(over);
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
      const note = await screen.findByTestId("launcher-auto-memory");
      expect(within(note).queryByRole("button")).toBeNull();
    });
||||||| 8ef23cbd
=======
  it("warns in amber when the user's own Claude Code settings won't load in a Claude Code stage, and still begins", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const note =
      "~/.claude/settings.json isn't valid JSON (line 4): crew stages skip the whole file, so its permission rules, hooks and sandbox settings don't apply. Run claude doctor to see what it dropped.";
    userSettingsMock.mockResolvedValue(note);
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const line = await screen.findByTestId("launcher-claude-user-settings");
    expect(line).toHaveTextContent(note);
    expect(line).toHaveAttribute("data-tour", "direct-launcher-user-settings");
    expect(line).toHaveClass("text-octo-warning");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  it("reads the user's settings again when the window gets the focus or the launcher is shown, and the line goes once the file is fixed", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const broken = "~/.claude/settings.json isn't valid JSON (line 4): …";
    const launcher = (active: boolean) => (
      <PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" active={active} onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />
    );
    const line = () => screen.queryByTestId("launcher-claude-user-settings");
    // Behind another mode it reads nothing, the focus included.
    userSettingsMock.mockResolvedValue(broken);
    const { rerender, unmount } = render(launcher(false));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(userSettingsMock).not.toHaveBeenCalled();
    rerender(launcher(true));
    expect(await screen.findByTestId("launcher-claude-user-settings")).toHaveTextContent(broken);
    // Fixed in another app: back in Octopush, the line stays until the answer comes, then goes.
    let answer!: (note: string | null) => void;
    userSettingsMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(line()).toHaveTextContent(broken);
    await act(async () => { answer(null); });
    expect(line()).not.toBeInTheDocument();
    // Broken again while another mode is up: said when the launcher is back.
    rerender(launcher(false));
    rerender(launcher(true));
    expect(await screen.findByTestId("launcher-claude-user-settings")).toHaveTextContent(broken);
    // Of two answers, the later question's stands.
    let first!: (note: string | null) => void;
    userSettingsMock.mockReturnValueOnce(new Promise((resolve) => { first = resolve; })).mockResolvedValueOnce(null);
    await act(async () => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
    expect(line()).not.toBeInTheDocument();
    await act(async () => { first(broken); });
    expect(line()).not.toBeInTheDocument();
    const asked = userSettingsMock.mock.calls.length;
    unmount();
    window.dispatchEvent(new Event("focus"));
    expect(userSettingsMock).toHaveBeenCalledTimes(asked);
  });

  it("never reads the user's Claude Code settings for a crew with no Claude Code stage", async () => {
    userSettingsMock.mockResolvedValue("~/.claude/settings.json isn't valid JSON (line 1): …");
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await screen.findByTestId("estimate-range");
    expect(userSettingsMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-claude-user-settings")).not.toBeInTheDocument();
>>>>>>> origin/main
  });

  it("reads the version for a Codex stage escalating to Claude, and names the model", async () => {
    const pipe = cliPipe("gpt-5-codex");
    (pipe.stages[0] as any).escalateModel = "claude-fable-5-2";
    storeState.pipelines = [pipe];
    cliVersionMock.mockResolvedValue({ version: "2.1.307", floor: "2.1.314", belowFloor: true });
    floorNoteMock.mockResolvedValue({ label: "Fable 5.2", needs: "2.1.321", installed: "2.1.307" });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const line = await screen.findByTestId("launcher-claude-model-floor");
    expect(line).toHaveTextContent("Fable 5.2 needs Claude Code 2.1.321 or newer — this Mac has 2.1.307.");
    expect(floorNoteMock).toHaveBeenCalledWith(["claude-fable-5-2"]);
    // The update/security notes stay with crews whose own stages run Claude Code.
    expect(screen.queryByTestId("launcher-claude-cli-update")).not.toBeInTheDocument();
  });

  it("warns that a Codex Action stage can't commit outside a sandboxed mission, and still lets the run begin", async () => {
    const { useRolesStore } = await import("../stores/rolesStore");
    useRolesStore.setState({
      roles: [{ key: "ship", label: "Ship", environment: "action" } as any, { key: "implement", label: "Implement", environment: "worktree" } as any],
      loaded: true,
    });
    const pipe = cliPipe("gpt-5-codex");
    pipe.stages.push({ ...pipe.stages[0], id: "c1", position: 1, role: "ship" });
    storeState.pipelines = [pipe];
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const line = screen.getByTestId("launcher-codex-commit");
    expect(line).toHaveTextContent("Ship runs on Codex, whose sandbox keeps .git read-only, so it can't commit or push.");
    expect(line).toHaveClass("text-octo-warning");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
    // A sandboxed mission confines it with Octopush's own profile instead.
    act(() => useMissionsStore.setState({ missionByWorkspaceId: { w1: { execIsolation: "sandbox" } as any } }));
    expect(screen.queryByTestId("launcher-codex-commit")).not.toBeInTheDocument();
  });

  it("warns before the run that a read-only Codex stage can't run in a sandboxed mission, and still lets it begin", async () => {
    const { useRolesStore } = await import("../stores/rolesStore");
    useRolesStore.setState({
      roles: [{ key: "code_review", label: "Code review", artifactKind: "review", environment: "worktree" } as any],
      loaded: true,
    });
    const pipe = cliPipe("gpt-5-codex");
    pipe.stages[0] = { ...pipe.stages[0], role: "code_review" };
    storeState.pipelines = [pipe];
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(screen.queryByTestId("launcher-codex-read-only")).not.toBeInTheDocument();
    act(() => useMissionsStore.setState({ missionByWorkspaceId: { w1: { execIsolation: "sandbox", gitIsolation: "worktree" } as any } }));
    const line = screen.getByTestId("launcher-codex-read-only");
    expect(line).toHaveTextContent("A read-only Codex stage can't run in a sandboxed mission yet. Give this stage a Claude model.");
    expect(line).toHaveClass("text-octo-warning");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
    // A mission made as read-only runs its crews as any other (#2155): unsandboxed, no warning.
    act(() => useMissionsStore.setState({ missionByWorkspaceId: { w1: { execIsolation: "none", gitIsolation: "readonly" } as any } }));
    expect(screen.queryByTestId("launcher-codex-read-only")).not.toBeInTheDocument();
  });

  it("asks for a Claude escalation model when a Claude review escalates onto Codex in a sandboxed mission", async () => {
    const { useRolesStore } = await import("../stores/rolesStore");
    useRolesStore.setState({
      roles: [{ key: "code_review", label: "Code review", artifactKind: "review", environment: "worktree" } as any],
      loaded: true,
    });
    const pipe = cliPipe("claude-sonnet-5-5");
    pipe.stages[0] = { ...pipe.stages[0], role: "code_review", escalateModel: "gpt-5.5" } as any;
    storeState.pipelines = [pipe];
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    act(() => useMissionsStore.setState({ missionByWorkspaceId: { w1: { execIsolation: "sandbox", gitIsolation: "worktree" } as any } }));
    const line = screen.getByTestId("launcher-codex-read-only");
    expect(line).toHaveTextContent("A read-only stage escalates onto Codex, which can't run read-only in a sandboxed mission. Pick a Claude escalation model.");
    expect(line.getAttribute("title")).toContain("would fail if it escalates");
  });

  it("says when Codex will skip the repo's .codex/ config, and still lets the run begin", async () => {
    codexTrustMock.mockResolvedValue({
      line: "Codex will ignore this repo's .codex/ settings and MCP servers: the project isn't trusted in Codex.",
      how: "To trust it, open Codex in the repo once and accept, or run `codex exec --trust` there yourself. Octopush never changes your Codex config.",
    });
    storeState.pipelines = [cliPipe("gpt-5-codex")];
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-codex-trust");
    expect(codexTrustMock).toHaveBeenCalledWith("/tmp/w1");
    expect(note).toHaveTextContent("Codex will ignore this repo's .codex/ settings and MCP servers");
    expect(note).toHaveTextContent("codex exec --trust");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  it("does not read Codex trust for a crew without a Codex stage", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await act(async () => {});
    expect(codexTrustMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-codex-trust")).not.toBeInTheDocument();
  });

  it("shows what the repo's own hooks and MCP servers run for a Claude Code crew, and says the sandbox holds them", async () => {
    repoHooksMock.mockResolvedValue({
      hooks: [
        { event: "PreToolUse", matcher: "Bash", kind: "command", runs: "./scripts/guard.sh" },
        { event: "statusLine", matcher: null, kind: "status_line", runs: "~/.claude/status.sh" },
      ],
      servers: [{ name: "db", runs: "npx -y db-mcp", fields: [{ name: "headersHelper", value: "./scripts/headers.sh" }] }],
      skillShells: [],
      hash: "ab".repeat(32),
      wontLoad: [],
    });
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-repo-hooks");
    expect(repoHooksMock).toHaveBeenCalledWith("/tmp/w1", "w1");
    expect(note).toHaveAttribute("data-tour", "direct-launcher-repo-hooks");
    expect(note).toHaveTextContent("This repo's own Claude Code config runs 1 hook, a status line and 1 MCP server.");
    expect(note).toHaveTextContent("PreToolUse Bash · ./scripts/guard.sh");
    expect(note).toHaveTextContent("MCP db · npx -y db-mcp");
    // Under it, each other field of its entry (#2092).
    expect(screen.getByText("MCP db · npx -y db-mcp").closest("li")).not.toHaveClass("pl-4");
    expect(screen.getByText("headersHelper · ./scripts/headers.sh").closest("li")).toHaveClass("pl-4");
    expect(note).not.toHaveTextContent("inside the sandbox");
    expect(note.querySelector(".text-octo-warning")).toBeNull();
    act(() => useMissionsStore.setState({ missionByWorkspaceId: { w1: { execIsolation: "sandbox" } as any } }));
    expect(screen.getByTestId("launcher-repo-hooks")).toHaveTextContent("and it runs inside the sandbox.");
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalled();
  });

  describe("Run with these (#1596)", () => {
    const hooksNotice = (extra: Record<string, unknown>) => ({
      hooks: [
        { event: "PreToolUse", matcher: "Bash", kind: "command", runs: "./scripts/guard.sh" },
        { event: "Stop", matcher: null, kind: "command", runs: "say done" },
      ],
      servers: [{ name: "db", runs: "npx -y db-mcp" }],
      skillShells: [],
      hash: "ab".repeat(32),
      wontLoad: [],
      projectId: "p1",
      ...extra,
    });
    const renderLauncher = (onBegin = vi.fn()) =>
      render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);

    it("offers Run with these on hooks not yet approved, approves them and quiets the note to one line", async () => {
      repoHooksMock.mockResolvedValue(hooksNotice({ acknowledged: false, changedSinceAck: false }));
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      const onBegin = vi.fn();
      renderLauncher(onBegin);
      const note = await screen.findByTestId("launcher-repo-hooks");
      expect(note).toHaveAttribute("data-approval", "pending");
      expect(note).toHaveTextContent("This repo's own Claude Code config runs 2 hooks and 1 MCP server.");
      expect(screen.queryByTestId("launcher-repo-hooks-changed")).not.toBeInTheDocument();
      const ack = screen.getByRole("button", { name: "Run with these" });
      expect(ack).toHaveAttribute("data-tour", "direct-launcher-repo-hooks-ack");
      expect(ack).toHaveAttribute("data-variant", "quiet");
      fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
      expect(onBegin).toHaveBeenCalledTimes(1);
      fireEvent.click(ack);
      expect(acknowledgeHooksMock).toHaveBeenCalledWith("p1", "ab".repeat(32));
      await waitFor(() => expect(screen.getByTestId("launcher-repo-hooks")).toHaveAttribute("data-approval", "approved"));
      expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
    });

    it("says an approved version in one mute line that opens to the list", async () => {
      repoHooksMock.mockResolvedValue(hooksNotice({ acknowledged: true, changedSinceAck: false }));
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      const onBegin = vi.fn();
      renderLauncher(onBegin);
      const note = await screen.findByTestId("launcher-repo-hooks");
      expect(note).toHaveAttribute("data-approval", "approved");
      const line = screen.getByRole("button", { name: "Runs 2 hooks and 1 MCP server you approved" });
      expect(line).toHaveClass("text-octo-mute");
      expect(line).toHaveAttribute("aria-expanded", "false");
      expect(note).not.toHaveTextContent("This repo's own Claude Code config");
      expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
      const list = document.getElementById("launcher-repo-hooks-list")!;
      expect(list).toHaveAttribute("aria-hidden", "true");
      expect(list).toHaveTextContent("PreToolUse Bash · ./scripts/guard.sh");
      fireEvent.click(line);
      expect(line).toHaveAttribute("aria-expanded", "true");
      expect(list).toHaveAttribute("aria-hidden", "false");
      expect(list.style.gridTemplateRows).toBe("1fr");
      fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
      expect(onBegin).toHaveBeenCalledTimes(1);
    });

    it("warns when the hooks changed since approved, and asks again", async () => {
      repoHooksMock.mockResolvedValue(hooksNotice({ acknowledged: false, changedSinceAck: true }));
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      const onBegin = vi.fn();
      renderLauncher(onBegin);
      const note = await screen.findByTestId("launcher-repo-hooks");
      expect(note).toHaveAttribute("data-approval", "changed");
      const changed = screen.getByTestId("launcher-repo-hooks-changed");
      expect(changed).toHaveTextContent("This repo's hooks changed since you approved them.");
      expect(changed).toHaveClass("text-octo-warning");
      expect(note).toHaveTextContent("MCP db · npx -y db-mcp");
      expect(screen.getByRole("button", { name: "Run with these" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
      expect(onBegin).toHaveBeenCalledTimes(1);
    });

    it("opens a row to all of what it runs, as it is written (#1922)", async () => {
      const script = `set -e\n${"\n".repeat(500)}./second.sh`;
      const spaced = `npm run lint${" ".repeat(4000)}&& ./third.sh`;
      repoHooksMock.mockResolvedValue(hooksNotice({
        hooks: [{ event: "Stop", matcher: null, kind: "command", runs: spaced }], servers: [], skillShells: [{ skill: "s", command: script }],
      }));
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      // jsdom lays nothing out: every folded row reads as cut.
      const width = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(900);
      try {
        renderLauncher();
        const note = await screen.findByTestId("launcher-repo-hooks");
        const [hook, skill] = within(note).getAllByRole("listitem");
        expect(hook.textContent).toBe(`Stop · ${spaced}`);
        expect(skill.textContent).toBe("Runs as the skill loads · /s · set -e; ./second.sh");
        for (const [li, whole] of [[hook, `Stop · ${spaced}`], [skill, `Runs as the skill loads · /s · ${script}`]] as const) {
          const open = within(li).getByRole("button", { name: "Whole message" });
          expect(open).toHaveAttribute("aria-expanded", "false");
          fireEvent.click(open);
          expect(open).toHaveAttribute("aria-expanded", "true");
          expect(li.textContent).toBe(whole);
          expect(li.querySelector("[data-open]")).toHaveClass("whitespace-pre-wrap", "break-words");
        }
      } finally {
        width.mockRestore();
      }
    });

    it("says on an amber line, over Run with these, which file to read when a row can't hold it all (#1922)", async () => {
      const servers = [{ name: "db", runs: "npx db", cut: { file: ".mcp.json", more: 1200 } }];
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      repoHooksMock.mockResolvedValue(hooksNotice({ hooks: [], servers, acknowledged: false }));
      const { unmount } = renderLauncher();
      const line = await screen.findByTestId("launcher-repo-hooks-cut");
      expect(line).toHaveTextContent("Too long to show whole here: read the rest in .mcp.json before you approve. Run with these covers all of it.");
      expect(line).toHaveClass("text-octo-warning");
      expect(screen.getByText("MCP db · npx db… (1200 more characters in .mcp.json)")).toBeInTheDocument();
      const approve = screen.getByRole("button", { name: "Run with these" });
      expect(line.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      unmount();
      repoHooksMock.mockResolvedValue(hooksNotice({ hooks: [], servers, acknowledged: true }));
      renderLauncher();
      expect(await screen.findByTestId("launcher-repo-hooks-cut")).toHaveTextContent("the rest is in .mcp.json. You approved all of it.");
    });

    it("lists a link Octopush didn't read among what it asks about", async () => {
      const unread = [{ path: ".claude/skills/deploy", why: "is a link that leads outside this worktree" }];
      repoHooksMock.mockResolvedValue(hooksNotice({ hooks: [], servers: [], unread, acknowledged: false, changedSinceAck: true }));
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      renderLauncher();
      const note = await screen.findByTestId("launcher-repo-hooks");
      expect(note).toHaveAttribute("data-approval", "changed");
      expect(note).toHaveTextContent(
        "Claude Code may load .claude/skills/deploy, which Octopush didn't read: it is a link that leads outside this worktree",
      );
      expect(screen.getByRole("button", { name: "Run with these" }).getAttribute("title")).toMatch(/It can't tell when something it didn't read changes\.$/);
    });

    it("says it couldn't read everything, approved or not, beside what it read", async () => {
      const incomplete = "there are more than 1000 folders in .claude's skills, commands and agents";
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      for (const [acknowledged, approval] of [[false, "pending"], [true, "approved"]] as const) {
        repoHooksMock.mockResolvedValue(hooksNotice({ incomplete, acknowledged, changedSinceAck: false }));
        const { unmount } = renderLauncher();
        const line = await screen.findByTestId("launcher-repo-hooks-incomplete");
        expect(line).toHaveTextContent(`Octopush couldn't read all of this repo's own Claude Code files: ${incomplete}. Claude Code may load the rest.`);
        const note = screen.getByTestId("launcher-repo-hooks");
        expect(note).toHaveAttribute("data-approval", approval);
        expect(note).toHaveTextContent("PreToolUse Bash · ./scripts/guard.sh");
        unmount();
      }
      // With nothing else read, the line stands alone.
      repoHooksMock.mockResolvedValue(hooksNotice({ hooks: [], servers: [], incomplete }));
      renderLauncher();
      await screen.findByTestId("launcher-repo-hooks-incomplete");
      expect(screen.getByTestId("launcher-repo-hooks")).toHaveAttribute("data-approval", "none");
      expect(screen.getByTestId("launcher-repo-hooks")).not.toHaveTextContent("won't load");
      expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
    });

    it("offers nothing to approve when only files that won't load are found", async () => {
      repoHooksMock.mockResolvedValue(hooksNotice({ hooks: [], servers: [], wontLoad: [".claude/agents/huge.md"] }));
      storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
      renderLauncher();
      const note = await screen.findByTestId("launcher-repo-hooks");
      expect(note).toHaveAttribute("data-approval", "none");
      expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
    });
  });

  it("names the repo's skill and agent files Claude CLI stages won't load, though nothing runs", async () => {
    repoHooksMock.mockResolvedValue({
      hooks: [],
      servers: [],
      skillShells: [],
      hash: "ef".repeat(32),
      wontLoad: [".claude/skills/huge/SKILL.md", ".claude/agents/huge.md"],
    });
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-repo-hooks");
    expect(note).toHaveTextContent("Some of this repo's own Claude Code files won't load in Claude CLI stages.");
    const files = screen.getByTestId("launcher-wont-load");
    expect(files).toHaveAttribute("data-tour", "direct-launcher-wont-load");
    expect(files).toHaveTextContent(
      "Won't load in Claude CLI stages: frontmatter over 64 KB, which Claude Code 2.1.340 and newer skip. Talk still loads the skills and agents among them.",
    );
    expect(files).toHaveTextContent(".claude/skills/huge/SKILL.md");
    expect(files).toHaveTextContent(".claude/agents/huge.md");
    expect(screen.queryByTestId("launcher-skill-shell-off")).not.toBeInTheDocument();
  });

  it("lists the hooks the user's own settings turn off, with nothing to approve (#1822)", async () => {
    repoHooksMock.mockResolvedValue({
      hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "./stop.sh" }],
      servers: [],
      skillShells: [{ skill: "deploy", command: "git status" }],
      hash: "ab".repeat(32),
      wontLoad: [],
      projectId: "p1",
      hooksOff: true,
      skillShellsOff: true,
      offIn: "/opt/claude/settings.json",
    });
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-repo-hooks");
    expect(note).toHaveAttribute("data-approval", "none");
    const off = screen.getByTestId("launcher-repo-hooks-off");
    expect(off).toHaveAttribute("data-tour", "direct-launcher-repo-hooks-off");
    expect(off).toHaveTextContent("Off by your Claude Code settings: these hooks and skill shell commands won't run in this crew.");
    expect(off).toHaveTextContent("Stop · ./stop.sh");
    expect(off.title).toContain("(disableAllHooks and disableSkillShellExecution in /opt/claude/settings.json)");
    expect(screen.queryByRole("button", { name: "Run with these" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("launcher-skill-shell-off")).not.toBeInTheDocument();
    // The run it begins keeps off what the line says won't run in it.
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin.mock.calls[0][5]).toEqual({ hooks: true, skillShells: true });
  });

  it("approves only what runs, and asks again when its mission turns the hooks on (#1822)", async () => {
    const base = {
      hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "./stop.sh" }],
      servers: [{ name: "db", runs: "npx db" }], skillShells: [], hash: "ab".repeat(32), wontLoad: [], projectId: "p1",
      acknowledged: false, changedSinceAck: false,
    };
    repoHooksMock.mockResolvedValue({ ...base, hooksOff: true, approves: "cd".repeat(32) });
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    await screen.findByTestId("launcher-repo-hooks-off");
    fireEvent.click(screen.getByRole("button", { name: "Run with these" }));
    expect(acknowledgeHooksMock).toHaveBeenCalledWith("p1", "cd".repeat(32));
    await waitFor(() => expect(screen.getByTestId("launcher-repo-hooks")).toHaveAttribute("data-approval", "approved"));
    expect(screen.getByTestId("launcher-repo-hooks-off")).toHaveTextContent("Stop · ./stop.sh");

    repoHooksMock.mockResolvedValue({ ...base, approves: base.hash });
    act(() => useMissionsStore.setState({ missionByWorkspaceId: { w1: { intent: "test", gitIsolation: "ephemeral" } as any } }));
    await waitFor(() => expect(screen.getByTestId("launcher-repo-hooks")).toHaveAttribute("data-approval", "pending"));
    expect(screen.queryByTestId("launcher-repo-hooks-off")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin.mock.calls[0]).toHaveLength(4);
  });

  it("does not read the repo's hooks for a crew without a Claude Code stage", async () => {
    repoHooksMock.mockResolvedValue({ hooks: [], servers: [{ name: "db", runs: "npx db" }], skillShells: [{ skill: "s", command: "ls" }], hash: "h", wontLoad: [] });
    skillShellOffMock.mockResolvedValue(true);
    storeState.pipelines = [cliPipe("gpt-5-codex")];
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await act(async () => {});
    expect(repoHooksMock).not.toHaveBeenCalled();
    expect(skillShellOffMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-repo-hooks")).not.toBeInTheDocument();
    expect(screen.queryByTestId("launcher-skill-shell-off")).not.toBeInTheDocument();
  });

  it("lists the repo's skill shell commands and offers to turn them off for the project's crews", async () => {
    repoHooksMock.mockResolvedValue({
      hooks: [],
      servers: [],
      skillShells: [{ skill: "deploy", command: "git status --short" }],
      hash: "cd".repeat(32),
      wontLoad: [],
    });
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-repo-hooks");
    expect(note).toHaveTextContent("This repo's own Claude Code config runs 1 skill shell command.");
    expect(note).toHaveTextContent("Runs as the skill loads · /deploy · git status --short");
    expect(skillShellOffMock).toHaveBeenCalledWith("w1");
    const toggle = await screen.findByTestId("launcher-skill-shell-off");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveAccessibleName("Don't run skill shell commands in crews");
    expect(screen.getByText(/your own and plugin skills in those stages too/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(setSkillShellOffMock).toHaveBeenCalledWith("w1", true);
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  it("keeps the opt-in in view while it is on, and hides it when nothing asks for it", async () => {
    storeState.pipelines = [cliPipe("claude-sonnet-5-5")];
    const { unmount } = render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await act(async () => {});
    expect(screen.queryByTestId("launcher-skill-shell-off")).not.toBeInTheDocument();
    unmount();
    skillShellOffMock.mockResolvedValue(true);
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const toggle = await screen.findByTestId("launcher-skill-shell-off");
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    setSkillShellOffMock.mockRejectedValueOnce(new Error("db"));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(setSkillShellOffMock).toHaveBeenCalledWith("w1", false);
  });

  it("tells a project marked untrusted in Codex to change its trust_level, not to run --trust", async () => {
    codexTrustMock.mockResolvedValue({
      line: "Codex will ignore this repo's .codex/ settings and MCP servers: the project is marked untrusted in Codex.",
      how: "To trust it, change its trust_level from \"untrusted\" to \"trusted\" in ~/.codex/config.toml yourself. Octopush never changes your Codex config.",
    });
    storeState.pipelines = [cliPipe("gpt-5-codex")];
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    const note = await screen.findByTestId("launcher-codex-trust");
    expect(note).toHaveTextContent("marked untrusted in Codex");
    expect(note).toHaveTextContent("~/.codex/config.toml");
    expect(note).not.toHaveTextContent("--trust");
  });

  it("does not probe for crews without a Claude Code CLI stage", async () => {
    storeState.pipelines = [cliPipe("gpt-5-codex")];
    cliVersionMock.mockResolvedValue({ version: "2.1.307", floor: "2.1.314", belowFloor: true });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={vi.fn()} executingRun={false} onEditPipeline={vi.fn()} />);
    await screen.findByTestId("estimate-range");
    expect(cliVersionMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("launcher-claude-cli-update")).not.toBeInTheDocument();
  });
});

describe("PipelineSetup on a connection's lineup (#1319)", () => {
  it("a prefill's substrates show on the stages, are estimated, and reach Begin", async () => {
    useRunsStore.setState({
      launcherPrefill: {
        task: "a todo cli",
        pipelineId: "p1",
        overrides: [[0, "m"], [1, "m"]],
        substrates: [[0, "cli"], [1, "cli"]],
        workspaceId: "w1",
      },
    });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    await waitFor(() => expect(estimateMock).toHaveBeenLastCalledWith("p1", [[0, "m"], [1, "m"]], [[0, "cli"], [1, "cli"]]));
    expect(screen.getByText("every stage runs on the CLI, as your connection does")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("p1", "a todo cli", [], null, [[0, "cli"], [1, "cli"]]);
  });

  it("choosing another crew drops the connection's substrates with the overrides", async () => {
    storeState.pipelines = [PIPE, PERF];
    useRunsStore.setState({
      launcherPrefill: { task: "t", pipelineId: "p1", overrides: [], substrates: [[0, "cli"]], workspaceId: "w1" },
    });
    const onBegin = vi.fn();
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    expect(await screen.findByText("1 of 2 stages run as your connection does")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Perf probe"));
    fireEvent.click(screen.getByText("Feature Factory"));
    await waitFor(() => expect(screen.queryByText(/as your connection does/)).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Begin the run/i }));
    expect(onBegin).toHaveBeenCalledWith("p1", "t", [], null);
  });
});

describe("PipelineSetup, Atelier refined (#1352 PR 7)", () => {
  function setOnline(on: boolean) {
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => on });
  }
  const render0 = (task = "build it", onBegin = vi.fn()) =>
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask={task} onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);

  it("puts the brief's bar in one card: Ship an issue, At most, then the ceremonial Begin", () => {
    render0();
    const card = document.querySelector('[data-tour="direct-launcher-brief"]') as HTMLElement;
    expect(card.className).toContain("rounded-card");
    const ship = screen.getByRole("button", { name: "Ship a GitHub issue" });
    const atMost = screen.getByRole("button", { name: "At most: no budget" });
    const begin = screen.getByRole("button", { name: "Begin the run" });
    for (const el of [ship, atMost, begin]) expect(card).toContainElement(el);
    expect(begin).toHaveAttribute("data-variant", "ceremonial");
    expect(begin).toHaveTextContent("⌘↵");
    expect(screen.getByLabelText("The brief")).toHaveAttribute("placeholder", "What should the crew take on?  @ file · / skill");
  });

  it("says why Begin can't be used yet, in its title", () => {
    render0("");
    const begin = screen.getByRole("button", { name: "Begin the run" });
    expect(begin).toHaveAttribute("aria-disabled", "true");
    expect(begin).toHaveAttribute("title", "Write the brief first");
  });

  it("sets the notes between the brief card and Crew", async () => {
    codexTrustMock.mockResolvedValue(null);
    entitlementState.usage = { used: 4, limit: 25 };
    render0();
    const crew = screen.getByText("Crew");
    expect(crew).toHaveClass("octo-label");
    const card = document.querySelector('[data-tour="direct-launcher-brief"]') as HTMLElement;
    expect(card.compareDocumentPosition(crew) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("21 runs left this month")).toHaveAttribute("data-tour", "direct-launcher-runs-left");
  });

  it("is a radiogroup of tickets: the arrows move without choosing, Enter chooses", () => {
    storeState.pipelines = [PIPE, PERF];
    render0();
    const group = screen.getByRole("radiogroup", { name: "Crew" });
    const [ff, perf] = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'));
    expect(ff).toHaveAttribute("aria-checked", "true");
    expect(ff).toHaveAttribute("tabindex", "0");
    expect(perf).toHaveAttribute("tabindex", "-1");
    ff.focus();
    fireEvent.keyDown(ff, { key: "ArrowRight" });
    expect(document.activeElement).toBe(perf);
    expect(perf).toHaveAttribute("aria-checked", "false");
    fireEvent.click(perf);
    expect(perf).toHaveAttribute("aria-checked", "true");
  });

  it("offline, says what still works and holds Begin back only for a crew that needs the network", () => {
    setOnline(false);
    try {
      const { unmount } = render0();
      expect(screen.getByText("You're offline. A crew on cloud models can't start; one on Claude Code or a local model can.")).toBeVisible();
      const begin = screen.getByRole("button", { name: "Begin the run" });
      expect(begin).toHaveAttribute("aria-disabled", "true");
      expect(begin).toHaveAttribute("title", "Offline: pick a crew that runs on Claude Code or a local model");
      unmount();
      // A crew of Claude Code stages can still begin.
      storeState.pipelines = [{ ...PIPE, stages: PIPE.stages.map((s) => ({ ...s, substrate: "cli" })) }];
      const onBegin = vi.fn();
      render0("build it", onBegin);
      const begin2 = screen.getByRole("button", { name: "Begin the run" });
      expect(begin2).not.toHaveAttribute("aria-disabled");
      fireEvent.click(begin2);
      expect(onBegin).toHaveBeenCalled();
    } finally {
      setOnline(true);
    }
  });

  it("offline with a cloud crew, Begin is not ready: no beacon, and ⌘⏎ does nothing", () => {
    setOnline(false);
    try {
      const onBegin = vi.fn();
      const { container } = render0("build it", onBegin);
      expect(container.querySelectorAll(".octo-stage-pulse")).toHaveLength(0);
      fireEvent.keyDown(screen.getByLabelText("The brief"), { key: "Enter", metaKey: true });
      expect(onBegin).not.toHaveBeenCalled();
    } finally {
      setOnline(true);
    }
  });

  it("offline, an API crew on local models can begin, unless a stage escalates to a cloud model", async () => {
    const { useProvidersStore } = await import("../stores/providersStore");
    const before = useProvidersStore.getState().providers;
    useProvidersStore.setState({
      providers: [{ name: "ollama", enabled: true, local: true, models: [{ id: "m" }, { id: "m2" }] }] as never,
    });
    setOnline(false);
    try {
      const onBegin = vi.fn();
      const { unmount, container } = render0("build it", onBegin);
      expect(container.querySelectorAll(".octo-stage-pulse")).toHaveLength(1);
      fireEvent.keyDown(screen.getByLabelText("The brief"), { key: "Enter", metaKey: true });
      expect(onBegin).toHaveBeenCalledTimes(1);
      unmount();
      storeState.pipelines = [{ ...PIPE, stages: PIPE.stages.map((st, i) => (i === 1 ? { ...st, escalateModel: "cloud-model" } : st)) }];
      render0("build it", onBegin);
      expect(screen.getByRole("button", { name: "Begin the run" })).toHaveAttribute("title", "Offline: pick a crew that runs on Claude Code or a local model");
    } finally {
      setOnline(true);
      useProvidersStore.setState({ providers: before });
    }
  });

  it("says every reason Begin can't be used in the line under the card", () => {
    render0("");
    expect(screen.getByText("Write the brief first")).toBeInTheDocument();
  });

  it("holds Begin back while a stage runs on a Vertex model past its retirement date", async () => {
    // A fixed past date on Vertex (Claude Code 2.1.353's changelog): retired
    // whenever this test runs.
    const vertex = "claude-opus-4-1@20250805";
    retirementsMock.mockImplementation(async (models: string[]) =>
      models.filter((m) => m === vertex).map((model) => ({
        model, label: "Opus 4.1", platform: "vertex", retires: "2026-09-14", replacement: null, replacementLabel: null,
      })),
    );
    storeState.pipelines = [{ ...PIPE, stages: PIPE.stages.map((s, i) => (i === 1 ? { ...s, agentModel: vertex } : s)) }];
    const onBegin = vi.fn();
    render0("build it", onBegin);
    const reason = "Opus 4.1 retired on Vertex: pick another model there for its stages";
    const begin = screen.getByRole("button", { name: "Begin the run" });
    await waitFor(() => expect(begin).toHaveAttribute("title", reason));
    expect(begin).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(await screen.findByTestId("launcher-model-retirement")).toHaveAttribute("data-phase", "retired");
    fireEvent.keyDown(screen.getByLabelText("The brief"), { key: "Enter", metaKey: true });
    expect(onBegin).not.toHaveBeenCalled();
  });

  it("keeps the arrow keys to the tickets: the pencil and a ticket's menu keep theirs", async () => {
    storeState.pipelines = [PIPE, PERF];
    render0();
    const group = screen.getByRole("radiogroup", { name: "Crew" });
    const [ff] = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'));
    const pencil = screen.getByRole("button", { name: "Edit Feature Factory" });
    pencil.focus();
    fireEvent.keyDown(pencil, { key: "ArrowRight" });
    expect(document.activeElement).toBe(pencil);
    fireEvent.contextMenu(ff);
    const item = await screen.findByRole("menuitem", { name: /Export crew/ });
    item.focus();
    fireEvent.keyDown(item, { key: "ArrowDown" });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(group.contains(document.activeElement)).toBe(false);
  });

  it("opens one fact at a time: the host holds which", () => {
    render0();
    fireEvent.click(screen.getByRole("button", { name: "At most: no budget" }));
    expect(screen.getByRole("dialog", { name: "At most" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Runs unattended: Pro" }));
    expect(screen.queryByRole("dialog", { name: "At most" })).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Runs while you're away" })).toBeInTheDocument();
  });
});

describe("PipelineSetup — pinning an effort left to Claude Code (#1895)", () => {
  const stage = (id: string, crew: string, position: number, over: object = {}) => ({
    id, pipelineId: crew, position, role: position ? "implement" : "plan", agentModel: "claude-sonnet-5-5", effort: null, substrate: "cli",
    checkpoint: false, loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25, posX: null, posY: null,
    parents: [], tools: null, customName: null, instructions: null, ...over,
  });
  const crew = (id: string, isBuiltin: boolean, prefix = id, pinned: object = {}) => ({
    pipeline: { id, name: isBuiltin ? "Crew" : "Crew (custom)", description: "d", isBuiltin, createdAt: "t" },
    stages: [
      stage(`${prefix}0`, id, 0, { substrate: "api", agentModel: "claude-opus-5-5", mcpServers: ["tracker"] }),
      stage(`${prefix}1`, id, 1, { agentModel: "claude-sonnet-5-6", ...pinned }),
    ],
  });
  const renderLauncher = async (onBegin = vi.fn()) => {
    const { resetClaudeCliVersionCache } = await import("../lib/claudeCli");
    const { resetManagedClaudeEffortCache } = await import("../lib/managedEffort");
    resetClaudeCliVersionCache();
    resetManagedClaudeEffortCache();
    cliVersionMock.mockResolvedValue({ version: "2.1.354", floor: "2.1.314", belowFloor: false });
    render(<PipelineSetup workspaceId="w1" workspacePath="/tmp/w1" defaultTask="build it" onBegin={onBegin} executingRun={false} onEditPipeline={vi.fn()} />);
    await screen.findByText("· auto");
    fireEvent.click(screen.getByRole("button", { name: "Edit the crew" }));
    return onBegin;
  };

  it("saves only that stage's level, follows a builtin's copy and keeps this run's picks out of it", async () => {
    storeState.pipelines = [crew("b", true)];
    storeState.save.mockImplementation(async () => {
      storeState.pipelines = [crew("b", true), crew("copy", false, "copy", { effort: "medium" })];
      return "copy";
    });
    const onBegin = await renderLauncher();
    // A model picked for this run on the other stage.
    fireEvent.click(screen.getByRole("button", { name: "model:claude-opus-5-5" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pin medium" })); });
    expect(storeState.save).toHaveBeenCalledTimes(1);
    const draft = storeState.save.mock.calls[0][0];
    expect(draft).toMatchObject({ pipelineId: "b", name: "Crew (custom)" });
    expect(draft.stages).toMatchObject([
      { agentModel: "claude-opus-5-5", effort: null, mcpServers: ["tracker"] },
      { agentModel: "claude-sonnet-5-6", effort: "medium" },
    ]);
    // The launcher is on the copy now, with the pick still in place.
    expect(screen.queryByText("· auto")).toBeNull();
    expect(screen.getByRole("button", { name: "Close the crew editor" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Begin the run" }));
    expect(onBegin.mock.calls[0].slice(0, 3)).toEqual(["copy", "build it", [[0, "m2"]]]);
    expect(toastMock).not.toHaveBeenCalled();
  });

  it("keeps the focus on the pinned stage, on a built-in's copy and on a crew saved in place", async () => {
    for (const builtin of [true, false]) {
      const id = builtin ? "copy" : "c";
      storeState.pipelines = [crew(builtin ? "b" : "c", builtin)];
      storeState.save.mockImplementation(async () => {
        storeState.pipelines = [...(builtin ? [crew("b", true)] : []), crew(id, false, "resaved", { effort: "medium" })];
        return id;
      });
      await renderLauncher();
      const pin = screen.getByRole("button", { name: "Pin medium" });
      pin.focus();
      await act(async () => { fireEvent.click(pin); });
      // The store mock doesn't render on its own: a crew saved in place shows at the next one.
      if (!builtin) fireEvent.change(screen.getByRole("textbox", { name: /brief|task/i }), { target: { value: "again" } });
      expect(screen.queryByRole("button", { name: "Pin medium" })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("group", { name: /^implement$/i }));
      cleanup();
    }
  });

  it("says when the save fails, and stays on the crew", async () => {
    storeState.pipelines = [crew("b", true)];
    storeState.save.mockRejectedValue("other: the disk is full");
    const onBegin = await renderLauncher();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pin medium" })); });
    expect(toastMock).toHaveBeenCalledWith({ level: "error", title: "Couldn't pin this stage's effort", body: "the disk is full" });
    expect(screen.getByRole("button", { name: "Pin medium" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Begin the run" }));
    expect(onBegin.mock.calls[0][0]).toBe("b");
  });

  it("writes nothing over a crew that was saved elsewhere meanwhile", async () => {
    storeState.pipelines = [crew("c", false)];
    storeState.load.mockImplementation(async () => { storeState.pipelines = [crew("c", false, "resaved")]; });
    await renderLauncher();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pin medium" })); });
    expect(storeState.save).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ body: "This crew changed since the launcher read it. Check it and pin again." }));
  });

  it("writes nothing over a crew whose other stage changed, or that was deleted, meanwhile", async () => {
    for (const after of [
      // Same stage ids, another stage's model changed (a save that kept them).
      { list: () => [{ ...crew("c", false), stages: [stage("c0", "c", 0, { substrate: "api", agentModel: "claude-haiku-5-5" }), crew("c", false).stages[1]] }],
        body: "This crew changed since the launcher read it. Check it and pin again." },
      { list: () => [], body: "This crew was deleted since the launcher read it." },
    ]) {
      toastMock.mockClear();
      storeState.save.mockClear();
      storeState.pipelines = [crew("c", false)];
      storeState.load.mockImplementation(async () => { storeState.pipelines = after.list(); });
      await renderLauncher();
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pin medium" })); });
      expect(storeState.save).not.toHaveBeenCalled();
      expect(toastMock).toHaveBeenCalledWith({ level: "error", title: "Couldn't pin this stage's effort", body: after.body });
      cleanup();
    }
  });
});
