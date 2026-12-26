import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ModelRetirement, PipelineWithStages, Routine } from "../../lib/ipc";

const retirementsMock = vi.hoisted(() => ({ value: [] as ModelRetirement[] }));
vi.mock("../../hooks/useModelRetirements", () => ({ useModelRetirements: () => retirementsMock.value }));
const hooksMock = vi.hoisted(() => ({
  list: [] as unknown[], unreadable: [] as string[], approve: vi.fn(async () => {}), ids: [] as (string[] | null)[],
}));
vi.mock("../../hooks/useUnapprovedRepoHooks", () => ({
  useUnapprovedRepoHooks: (ids: string[] | null) => {
    hooksMock.ids.push(ids);
    return { list: hooksMock.list, unreadable: hooksMock.unreadable, approve: hooksMock.approve };
  },
}));

const copyToClipboard = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock("../../lib/clipboard", () => ({ copyToClipboard }));

import { RoutinesPane } from "./RoutinesPane";
import { useEntitlementStore } from "../../stores/entitlementStore";
import { useRoutinesStore } from "../../stores/routinesStore";
import { useProjectStore } from "../../stores/projectStore";
import { usePipelineStore } from "../../stores/pipelineStore";

function setPlan(features: string[]) {
  useEntitlementStore.setState({
    entitlement: {
      plan: features.length ? "pro" : "free",
      features,
      directRunsPerMonth: null,
    },
    loaded: true,
  });
}

beforeEach(() => {
  // Keep the pane's mount-time loads off IPC.
  useRoutinesStore.setState({ routines: [], load: vi.fn(async () => {}) });
  useProjectStore.setState({ recent: [], loadRecent: vi.fn(async () => {}) });
  usePipelineStore.setState({ pipelines: [], load: vi.fn(async () => {}) });
  retirementsMock.value = [];
  hooksMock.list = [];
  hooksMock.unreadable = [];
  hooksMock.ids = [];
  hooksMock.approve.mockClear();
});

describe("RoutinesPane repo hooks (#1596)", () => {
  const routine = (id: string, projectId: string): Routine => ({
    id, name: id, projectId, pipelineId: "p", task: "t", referenceModel: null, stageOverrides: null, budgetUsd: null,
    scheduleKind: "daily", scheduleSpec: "06:00", workspaceMode: "fresh", fixedWorkspaceId: null, baseBranch: null,
    branchPrefix: null, enabled: true, lastFiredAt: null, nextDueAt: null, lastRunId: null, createdAt: "t",
  });

  it("puts the one-line note and Run with these on each row whose repo hooks aren't approved", async () => {
    setPlan(["routines.scheduled"]);
    const unapproved = {
      projectId: "pa", projectName: "alpha", routineIds: ["Nightly", "Weekly"],
      hash: "ab".repeat(32), acknowledged: false, changedSinceAck: false, wontLoad: [],
      hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "say done" }], skillShells: [],
      servers: [{ name: "db", runs: "npx db", fields: [{ name: "headersHelper", value: "./scripts/headers.sh" }] }],
    };
    hooksMock.list = [unapproved];
    useRoutinesStore.setState({ routines: [routine("Nightly", "pa"), routine("Other", "pb"), routine("Weekly", "pa")] });
    render(<RoutinesPane />);
    expect(hooksMock.ids.at(-1)).toEqual(["pa", "pb", "pa"]);
    const notes = screen.getAllByTestId("repo-hooks-note");
    expect(notes).toHaveLength(2);
    expect(notes[0]).toHaveTextContent("This repo's own Claude Code config runs 1 hook and 1 MCP server.");
    expect(notes[0]).toHaveAttribute("data-tour", "routines-repo-hooks");
    expect(notes[1]).not.toHaveAttribute("data-tour");
    // Each opens to every field of the server's entry (#2092).
    expect(notes[1].innerHTML).toContain("MCP db · npx db\n  headersHelper · ./scripts/headers.sh");
    const buttons = screen.getAllByRole("button", { name: "Run with these" });
    expect(buttons).toHaveLength(2);
    await act(async () => fireEvent.click(buttons[0]));
    expect(hooksMock.approve).toHaveBeenCalledWith(unapproved);
  });

  it("says the hooks changed since approved, in the warning tone", () => {
    setPlan(["routines.scheduled"]);
    hooksMock.list = [{
      projectId: "pa", projectName: "alpha", routineIds: ["Nightly"],
      hash: "cd".repeat(32), acknowledged: false, changedSinceAck: true, wontLoad: [],
      hooks: [], servers: [{ name: "db", runs: "npx db" }], skillShells: [],
    }];
    useRoutinesStore.setState({ routines: [routine("Nightly", "pa")] });
    render(<RoutinesPane />);
    const line = screen.getByText("This repo's hooks changed since you approved them.");
    expect(line).toHaveClass("text-octo-warning");
  });

  it("shows each Routine the version its own fire reads, and approves that one (#1620)", async () => {
    setPlan(["routines.scheduled"]);
    const branch = {
      projectId: "pa", projectName: "alpha", routineIds: ["Fixed"],
      hash: "ef".repeat(32), acknowledged: false, changedSinceAck: true, wontLoad: [],
      hooks: [], servers: [{ name: "db", runs: "npx db-branch" }], skillShells: [],
    };
    hooksMock.list = [branch];
    useRoutinesStore.setState({
      routines: [routine("Fresh", "pa"), { ...routine("Fixed", "pa"), lastCheckedAt: new Date().toISOString(), lastOutcome: "repo hooks changed since approved" }],
    });
    render(<RoutinesPane />);
    const notes = screen.getAllByTestId("repo-hooks-note");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toHaveTextContent("Skipped: this repo's hooks changed since you approved them.");
    await act(async () => fireEvent.click(within(notes[0]).getByRole("button", { name: "Run with these" })));
    expect(hooksMock.approve).toHaveBeenCalledWith(branch);
  });

  it("says a fire skipped on changed hooks, with Run with these (#1620)", async () => {
    setPlan(["routines.scheduled"]);
    const changed = {
      projectId: "pa", projectName: "alpha", routineIds: ["Weekly", "Nightly"],
      hash: "cd".repeat(32), acknowledged: false, changedSinceAck: true, wontLoad: [],
      hooks: [], servers: [{ name: "db", runs: "npx db" }], skillShells: [],
    };
    hooksMock.list = [changed];
    const skipped = { ...routine("Nightly", "pa"), lastCheckedAt: new Date().toISOString(), lastOutcome: "repo hooks changed since approved" };
    useRoutinesStore.setState({ routines: [routine("Weekly", "pa"), skipped] });
    render(<RoutinesPane />);
    const line = screen.getByText("Skipped: this repo's hooks changed since you approved them.");
    expect(line).toHaveClass("text-octo-warning");
    expect(line).toHaveAttribute("data-tour", "routines-skip-hooks-changed");
    // The row that hasn't fired since only warns.
    expect(screen.getByText("This repo's hooks changed since you approved them.")).not.toHaveAttribute("data-tour");
    const note = line.closest("[data-testid='repo-hooks-note']") as HTMLElement;
    await act(async () => fireEvent.click(within(note).getByRole("button", { name: "Run with these" })));
    expect(hooksMock.approve).toHaveBeenCalledWith(changed);
  });

  it("says a fire skipped on hooks nobody approved yet", () => {
    setPlan(["routines.scheduled"]);
    hooksMock.list = [{
      projectId: "pa", projectName: "alpha", routineIds: ["Nightly"],
      hash: "ab".repeat(32), acknowledged: false, changedSinceAck: false, wontLoad: [],
      hooks: [{ event: "Stop", matcher: null, kind: "command", runs: "say done" }], servers: [], skillShells: [],
    }];
    useRoutinesStore.setState({
      routines: [{ ...routine("Nightly", "pa"), lastCheckedAt: new Date().toISOString(), lastOutcome: "repo hooks not approved" }],
    });
    render(<RoutinesPane />);
    expect(screen.getByText("Skipped: this repo's hooks aren't approved yet.")).toHaveClass("text-octo-warning");
  });

  it("says a fire couldn't read the repo's hooks, with nothing to approve (#1620)", () => {
    setPlan(["routines.scheduled"]);
    hooksMock.list = [{
      projectId: "pa", projectName: "alpha", routineIds: ["Nightly"],
      hash: "ab".repeat(32), acknowledged: false, changedSinceAck: false, wontLoad: [],
      hooks: [], servers: [{ name: "db", runs: "npx db" }], skillShells: [],
    }];
    hooksMock.unreadable = ["Nightly"];
    useRoutinesStore.setState({
      routines: [{
        ...routine("Nightly", "pa"), lastCheckedAt: new Date().toISOString(),
        lastOutcome: "repo hooks unreadable: .claude/settings.json is over 1 MB",
      }],
    });
    render(<RoutinesPane />);
    const line = screen.getByTestId("repo-hooks-unreadable-skip");
    expect(line).toHaveTextContent("Can't read this repo's hooks: .claude/settings.json is over 1 MB. Fix the file to run this Routine.");
    expect(line).toHaveClass("text-octo-warning");
    expect(screen.queryByRole("button", { name: "Run with these" })).toBeNull();
    expect(screen.queryByTestId("repo-hooks-note")).toBeNull();
    expect(screen.queryByTestId("repo-hooks-unreadable")).toBeNull();
  });

  it("says when a Routine's hooks can't be previewed, with nothing to approve, unless its fire skipped on a version (#1620)", () => {
    setPlan(["routines.scheduled"]);
    hooksMock.list = [{
      projectId: "pa", projectName: "alpha", routineIds: ["Skipped"],
      hash: "ab".repeat(32), acknowledged: false, changedSinceAck: false, wontLoad: [],
      hooks: [], servers: [{ name: "db", runs: "npx db" }], skillShells: [],
    }];
    hooksMock.unreadable = ["Fresh", "Skipped"];
    useRoutinesStore.setState({
      routines: [
        routine("Fresh", "pa"),
        { ...routine("Skipped", "pa"), lastCheckedAt: new Date().toISOString(), lastOutcome: "repo hooks not approved" },
        routine("Other", "pa"),
      ],
    });
    render(<RoutinesPane />);
    const unreadable = screen.getAllByTestId("repo-hooks-unreadable");
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]).toHaveTextContent("Can't preview this repo's hooks. Each fire checks them in its checkout first.");
    expect(unreadable[0]).toHaveAttribute("title", expect.stringContaining("they run anything you haven't approved"));
    expect(within(unreadable[0].parentElement as HTMLElement).queryByRole("button", { name: "Run with these" })).toBeNull();
    // The version a fire skipped on wins: the row approves exactly that.
    expect(screen.getByText("Skipped: this repo's hooks aren't approved yet.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Run with these" })).toHaveLength(1);
  });
});

describe("RoutinesPane: an error that can be read, selected and copied (#1898)", () => {
  const at = "2026-12-22T13:00:00Z";
  const routine = (over: Partial<Routine>): Routine => ({
    id: "r1", name: "Nightly sweep", projectId: "pa", pipelineId: "p", task: "t", referenceModel: null, stageOverrides: null,
    budgetUsd: null, scheduleKind: "daily", scheduleSpec: "06:00", workspaceMode: "fresh", fixedWorkspaceId: null, baseBranch: null,
    branchPrefix: null, enabled: true, lastFiredAt: null, nextDueAt: null, lastRunId: null, createdAt: "t", lastCheckedAt: at, ...over,
  });
  const show = (over: Partial<Routine>) => {
    setPlan(["routines.scheduled"]);
    useProjectStore.setState({ recent: [{ id: "pa", name: "sample", path: "/code/sample" }] as never });
    useRoutinesStore.setState({ routines: [routine(over)] });
    render(<RoutinesPane />);
  };
  const copied = async () => {
    copyToClipboard.mockClear();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy this error" })));
    return copyToClipboard.mock.calls[0][0];
  };

  it("copies the whole unreadable-hooks line with the routine, its repo and when", async () => {
    show({ lastOutcome: "repo hooks unreadable: .claude/skills/sample-ratelimit-js is a linked folder" });
    const line = screen.getByTestId("repo-hooks-unreadable-skip");
    const text = "Can't read this repo's hooks: .claude/skills/sample-ratelimit-js is a linked folder. Fix the file to run this Routine.";
    expect(line).toHaveClass("octo-selectable");
    expect(line).toHaveAttribute("title", text);
    // One Copy, though the outcome above says the same thing.
    expect(await copied()).toMatch(
      /^Can't read this repo's hooks: .+ to run this Routine\.\n\nRoutine: Nightly sweep\nRepo: sample \(\/code\/sample\)\nTime: 2026-12-2\d \d\d:\d\d \(UTC[+-]\d\d:\d\d\)$/,
    );
    expect(copyToClipboard.mock.calls[0][0].startsWith(text)).toBe(true);
  });

  it("opens everything a failed condition printed, and copies it without the relative time", async () => {
    const outcome = "condition error: exit 2 · step one · gh: command not found\nchecking…\nstep one\ngh: command not found";
    show({ lastOutcome: outcome });
    const line = screen.getByTestId("routine-last-check");
    expect(line).toHaveClass("octo-selectable");
    expect(line.textContent).toMatch(/^condition error: exit 2 · step one · gh: command not found · /);
    expect(line.textContent).not.toContain("checking…");
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(line.textContent).toMatch(/\nchecking…\nstep one\ngh: command not found$/);
    expect(await copied()).toMatch(new RegExp(`^${outcome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n\nRoutine: Nightly sweep\n`));
  });

  it("offers no Copy beside a fire that went well or had nothing to do", () => {
    show({ lastOutcome: "condition not met" });
    expect(screen.getByTestId("routine-last-check")).toHaveClass("octo-selectable");
    expect(screen.queryByRole("button", { name: "Copy this error" })).toBeNull();
  });
});

describe("RoutinesPane retiring models", () => {
  const crew = (id: string, agentModel: string): PipelineWithStages => ({
    pipeline: { id, name: id, description: "", isBuiltin: false, createdAt: "t" },
    stages: [{
      id: `${id}-s0`, pipelineId: id, position: 0, role: "implement", agentModel, escalateModel: null, substrate: "api",
      checkpoint: false, loopTargetPosition: null, loopMaxIterations: 0, loopMode: null, maxIterations: 25,
      posX: null, posY: null, parents: [], tools: null, customName: null, instructions: null,
    }],
  });
  const routine = (id: string, pipelineId: string, stageOverrides: string | null = null): Routine => ({
    id, name: id, projectId: "pr", pipelineId, task: "t", referenceModel: null, stageOverrides, budgetUsd: null,
    scheduleKind: "daily", scheduleSpec: "06:00", workspaceMode: "fresh", fixedWorkspaceId: null, baseBranch: null,
    branchPrefix: null, enabled: true, lastFiredAt: null, nextDueAt: null, lastRunId: null, createdAt: "t",
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-14T12:00:00Z"));
    setPlan(["routines.scheduled"]);
    retirementsMock.value = [
      { model: "claude-sonnet-4-5", label: "Sonnet 4.5", platform: "firstParty", retires: "2026-11-30", replacement: "claude-sonnet-5-5", replacementLabel: "Sonnet 5.5" },
    ];
    usePipelineStore.setState({ pipelines: [crew("old", "claude-sonnet-4-5"), crew("new", "claude-sonnet-5-5")] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("warns on a Routine whose crew, or its override, uses a retiring model — and only there", () => {
    useRoutinesStore.setState({
      routines: [routine("Nightly", "old"), routine("Fine", "new"), routine("Picked", "new", '[[0,"claude-sonnet-4-5"]]')],
    });
    render(<RoutinesPane />);
    const lines = screen.getAllByTestId("routine-model-retirement");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toHaveTextContent("Sonnet 4.5 retires Nov 30, so this routine will fail from then on.");
    expect(lines[0]).toHaveAttribute("data-tour", "routines-model-retirement");
    expect(lines[0]).toHaveClass("text-octo-warning");
    expect(lines[1]).not.toHaveAttribute("data-tour");
  });

  it("names only the fix the app offers for each kind of Routine", () => {
    const factory = crew("factory", "claude-sonnet-4-5");
    factory.pipeline = { ...factory.pipeline, name: "Feature Factory", isBuiltin: true };
    usePipelineStore.setState({ pipelines: [crew("old", "claude-sonnet-4-5"), crew("new", "claude-sonnet-5-5"), factory] });
    useRoutinesStore.setState({
      routines: [routine("Nightly", "old"), routine("Picked", "new", '[[0,"claude-sonnet-4-5"]]'), routine("Built", "factory")],
    });
    render(<RoutinesPane />);
    const [inherits, override, builtin] = screen.getAllByTestId("routine-model-retirement");
    expect(inherits).toHaveAttribute("title", "Switch this routine's crew, old, to Sonnet 5.5 from the Direct launcher.");
    expect(override).toHaveAttribute(
      "title",
      "This routine's own stage overrides pick Sonnet 4.5, and the routine editor can't change them: compose it again (a new routine has none) and delete the old one.",
    );
    expect(builtin).toHaveAttribute(
      "title",
      "Feature Factory is a built-in crew: switching it to Sonnet 5.5 from the Direct launcher saves a copy, Feature Factory (custom), and this routine keeps the built-in one until you edit it to use the copy.",
    );
  });

  it("turns rouge once the model has retired", () => {
    vi.setSystemTime(new Date("2026-12-01T06:00:00Z"));
    useRoutinesStore.setState({ routines: [routine("Nightly", "old")] });
    render(<RoutinesPane />);
    const line = screen.getByTestId("routine-model-retirement");
    expect(line).toHaveTextContent("Sonnet 4.5 retired Nov 30, so this routine will fail.");
    expect(line).toHaveClass("text-octo-rouge");
  });

  it("names the partner platform, past its date, and asks for a model there", () => {
    vi.setSystemTime(new Date("2026-12-24T06:00:00Z"));
    const vertex = "claude-opus-4-1@20250805";
    retirementsMock.value = [
      { model: vertex, label: "Opus 4.1", platform: "vertex", retires: "2026-09-14", replacement: null, replacementLabel: null },
    ];
    usePipelineStore.setState({ pipelines: [crew("gcp", vertex)] });
    useRoutinesStore.setState({ routines: [routine("Nightly", "gcp")] });
    render(<RoutinesPane />);
    const line = screen.getByTestId("routine-model-retirement");
    expect(line).toHaveTextContent("Opus 4.1 retired on Vertex on Sep 14, so this routine will fail.");
    expect(line).toHaveClass("text-octo-rouge");
    expect(line).toHaveAttribute(
      "title",
      "Pick another model on Vertex for this routine's crew, gcp, in the crew builder; Octopush won't move it to another provider.",
    );
  });
});

describe("RoutinesPane: the condition's time limit (#1943)", () => {
  const LIMIT = "Time limit for the condition, in seconds";
  const routine: Routine = {
    id: "r1", name: "Sweep", projectId: "p1", pipelineId: "pl1", task: "t", referenceModel: null, stageOverrides: null,
    budgetUsd: null, scheduleKind: "daily", scheduleSpec: "06:00", workspaceMode: "fresh", fixedWorkspaceId: null,
    baseBranch: null, branchPrefix: null, enabled: true, lastFiredAt: null, nextDueAt: null, lastRunId: null,
    createdAt: "t", fireCondition: "./ready.sh", conditionTimeoutSecs: 90,
  };
  const update = vi.fn(async () => true);

  function openEditor(r: Routine) {
    setPlan(["routines.scheduled"]);
    update.mockClear();
    useRoutinesStore.setState({ routines: [r], update });
    render(<RoutinesPane />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  }
  const limit = () => screen.getByLabelText(LIMIT);
  const save = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save the routine" })); });

  it("shows the field only while there is a condition", () => {
    openEditor({ ...routine, fireCondition: null, conditionTimeoutSecs: null });
    expect(limit().closest("[inert]")).not.toBeNull();
    const command = screen.getByPlaceholderText(/^gh pr view/);
    fireEvent.change(command, { target: { value: "./ready.sh" } });
    expect(limit().closest("[inert]")).toBeNull();
    expect(limit()).toHaveAttribute("placeholder", "30");
    fireEvent.change(command, { target: { value: "  " } });
    expect(limit().closest("[inert]")).not.toBeNull();
  });

  it.each([["300", 300], ["", undefined]])("saves %j as %j", async (typed, conditionTimeoutSecs) => {
    openEditor(routine);
    expect(limit()).toHaveValue("90");
    fireEvent.change(limit(), { target: { value: typed } });
    await save();
    expect(update).toHaveBeenLastCalledWith("r1", expect.objectContaining({ fireCondition: "./ready.sh", conditionTimeoutSecs }));
  });

  it("says the range instead of saving a value out of it", async () => {
    openEditor(routine);
    fireEvent.change(limit(), { target: { value: "601" } });
    await save();
    expect(screen.getByText(/from 1 to 600\.$/)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it("says how long the condition may take while Run now waits on it", () => {
    setPlan(["routines.scheduled"]);
    useRoutinesStore.setState({ routines: [{ ...routine, conditionTimeoutSecs: 600 }], runningNow: ["r1"], phaseById: { r1: "condition" } });
    render(<RoutinesPane />);
    expect(screen.getByText("checking its condition, up to 10 min…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Running — checking its condition, up to 10 min/ })).toBeDisabled();
    useRoutinesStore.setState({ runningNow: [], phaseById: {} });
  });
});

describe("RoutinesPane upgrade banner", () => {
  it("offers Pro as the banner's one ink action for a free user", () => {
    setPlan([]);
    render(<RoutinesPane />);
    const cta = screen.getByRole("button", { name: "Put your crews on a schedule with Pro" });
    // Atelier, refined (#1352): ceremonial brass is for a CTA that starts a
    // run; an upgrade is the banner's everyday primary, an ink button.
    expect(cta.className).toContain("bg-octo-ink-fill");
    expect(cta.className).toContain("font-sans");
    expect(cta.className).not.toContain("brass-ghost");
    expect(screen.queryByText("Upgrade to Pro")).not.toBeInTheDocument();
  });

  it("shows no upgrade banner for an entitled user", () => {
    setPlan(["routines.scheduled"]);
    render(<RoutinesPane />);
    expect(
      screen.queryByRole("button", { name: "Put your crews on a schedule with Pro" }),
    ).not.toBeInTheDocument();
  });
});
