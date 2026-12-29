/**
 * Mission Control — the fleet cockpit.
 *
 * 1. Triage bands: paused → Needs you, running → In flight, settled lingers
 * 2. Card click jumps to the run's workspace
 * 3. Abort is two-step (arm, then confirm)
 * 4. Dismiss removes a settled card
 * 5. Live ticker shows the running stage's latest activity
 * 6. Empty board → "The floor is quiet." + dispatch CTA
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import type { Run, RunStage, RunStatus } from "../lib/ipc";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("../lib/ipc", async (orig) => {
  const actual = await orig<any>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      getRun: vi.fn().mockResolvedValue({ run: null, stages: [] }),
      abortRun: vi.fn().mockResolvedValue(undefined),
      resolveCheckpoint: vi.fn().mockResolvedValue(undefined),
      cancelPlanResume: vi.fn().mockResolvedValue(undefined),
      answerBlocker: vi.fn().mockResolvedValue(undefined),
      workspaceDiffSize: vi.fn().mockResolvedValue(null),
    },
  };
});

const { MissionControl, awayLine } = await import("./MissionControl");
const { useRunsStore } = await import("../stores/runsStore");
const { useWorkspaceStore } = await import("../stores/workspaceStore");
const { useAttentionStore } = await import("../stores/attentionStore");
const { useMissionsStore } = await import("../stores/missionsStore");
const { useGroupsStore } = await import("../stores/groupsStore");
const { ipc } = await import("../lib/ipc");
const { useDiffSizeStore, resetDiffSizeQueueForTests } = await import("../stores/diffSizeStore");
const { expectRoomHeader } = await import("./primitives/roomHeaderExpect");
const { WINDOW_CONTROLS_ROOM } = await import("../lib/windowControls");

const mkRun = (id: string, status: RunStatus, over: Partial<Run> = {}): Run => ({
  id,
  workspaceId: `ws-${id}`,
  pipelineId: "p",
  task: `task ${id}`,
  status,
  costUsd: 0.1,
  baselineUsd: 0.5,
  referenceModel: null,
  linkedIssueKey: null,
  createdAt: "2026-07-09T00:00:00Z",
  finishedAt: null,
  budgetUsd: null,
  detached: false,
  ...over,
});

const mkStage = (id: string, runId: string, position: number, status: RunStage["status"]): RunStage => ({
  id,
  runId,
  position,
  role: "implement",
  agentModel: "m",
  escalated: false,
  substrate: "api",
  checkpoint: false,
  status,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  artifact: null,
  feedback: null,
  error: null,
  startedAt: null,
  finishedAt: null,
  loopTargetPosition: null,
  loopMaxIterations: 0,
  loopMode: null,
  loopIterations: 0,
  diffSnapshot: null,
  maxIterations: 25,
  parents: [],
  tools: null,
  customName: null,
  instructions: null,
  sessionId: null,
  baselineCommit: null,
});

const noop = () => {};

function renderRoom(over: Partial<React.ComponentProps<typeof MissionControl>> = {}) {
  return render(
    <MissionControl
      open
      onClose={noop}
      onJumpToRun={noop}
      onJumpToAttention={noop}
      onDispatch={noop}
      {...over}
    />,
  );
}

beforeEach(() => {
  useRunsStore.setState({
    runsByWs: {},
    detailByRun: {},
    liveByStage: {},
    settledAt: {},
    statusSince: {},
    awayRunIds: [],
    awayStatus: "idle",
  });
  useWorkspaceStore.setState({ workspacesByProjectId: {} } as any);
  useAttentionStore.setState({ flagsByWs: {} });
  useMissionsStore.setState({ missionsByProjectId: {}, missionByWorkspaceId: {} });
  useDiffSizeStore.setState({ byKey: {} });
  resetDiffSizeQueueForTests();
  vi.clearAllMocks();
});

describe("MissionControl", () => {
  it("places runs on the right triage bands and lingers settled ones", () => {
    useRunsStore.setState({
      runsByWs: {
        "ws-a": [mkRun("a", "paused")],
        "ws-b": [mkRun("b", "running")],
        "ws-c": [mkRun("c", "completed")],
      },
      settledAt: { c: Date.now() - 60_000 }, // settled a while ago — no ceremony
    });
    renderRoom();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText("In flight")).toBeTruthy();
    expect(screen.getByText("Settled")).toBeTruthy();
    expect(screen.getByText("task a")).toBeTruthy();
    expect(screen.getByText("task b")).toBeTruthy();
    expect(screen.getByText("task c")).toBeTruthy();
  });

  it("keeps each band eyebrow with its own cards: 32px above, 12px to the first row", () => {
    useRunsStore.setState({
      runsByWs: {
        "ws-a": [mkRun("a", "paused")],
        "ws-b": [mkRun("b", "running")],
        "ws-c": [mkRun("c", "completed")],
      },
      settledAt: { c: Date.now() - 60_000 },
    });
    renderRoom();
    for (const title of ["Needs you", "In flight", "Settled"]) {
      const eyebrow = screen.getByText(title);
      // A fixed-height row with no vertical centering slack: the 12px gap is the
      // eyebrow's margin, not half of a tall row.
      expect(eyebrow.className).toContain("mb-3");
      expect(eyebrow.className).toContain("h-3");
      expect(eyebrow.className).not.toContain("h-11");
      const section = eyebrow.closest("section")!;
      expect(section.className.split(" ")).toContain("mt-8");
      expect(section.className.split(" ")).toContain("first:mt-4");
    }
  });

  it("says a settled crew's contradicted claim first, so a narrow card never cuts it off (#1483)", () => {
    const settle = (evidence: RunStage["evidence"]) =>
      useRunsStore.setState({
        runsByWs: { "ws-c": [mkRun("c", "completed")] },
        settledAt: { c: Date.now() - 60_000 },
        detailByRun: { c: { run: mkRun("c", "completed"), stages: [{ ...mkStage("s1", "c", 0, "done"), evidence }] } },
      });
    settle({ checks: [], unbacked: [{ class: "test", state: "not_run" }] });
    const { container } = renderRoom();
    const claim = container.querySelector('[data-tour="mission-control-card-evidence"]')!;
    expect(claim).toHaveTextContent("Implement: tests claimed, not run");
    expect(claim).toHaveClass("text-octo-rouge");
    // The slot is one line, cut at its end: the claim comes before the epitaph.
    const slot = claim.parentElement!;
    expect(slot).toHaveClass("truncate");
    expect(slot).toHaveTextContent(/^Implement: tests claimed, not run · shipped/);
    expect(slot.title).toMatch(/^Implement: tests claimed, not run · shipped/);
    // A result that is only unknown is no accusation.
    act(() => settle({ checks: [], unbacked: [{ class: "test", state: "unknown" }] }));
    expect(container.querySelector('[data-tour="mission-control-card-evidence"]')).toBeNull();
    expect(screen.getByText(/shipped/)).toHaveTextContent(/^shipped/);
  });

  it("draws an in-flight card's running dot in verdigris, not brass", () => {
    useRunsStore.setState({ runsByWs: { "ws-b": [mkRun("b", "running")] } });
    renderRoom();
    const dot = screen.getByText("●");
    expect(dot.className).toContain("text-octo-verdigris");
    expect(dot.className).not.toContain("text-octo-brass");
  });

  it("a terminal run NOT settled this session stays off the board", () => {
    useRunsStore.setState({
      runsByWs: { "ws-old": [mkRun("old", "completed")] }, // e.g. loaded history
    });
    renderRoom();
    expect(screen.queryByText("task old")).toBeNull();
    expect(screen.getByText("The floor is quiet.")).toBeTruthy();
  });

  it("clicking a card jumps to the run's workspace (when it's loaded)", () => {
    const onJumpToRun = vi.fn();
    useRunsStore.setState({ runsByWs: { "ws-a": [mkRun("a", "running")] } });
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [{ id: "ws-a", name: "Alpha" }] },
    } as any);
    renderRoom({ onJumpToRun });
    fireEvent.click(screen.getByRole("button", { name: /task a/ }));
    expect(onJumpToRun).toHaveBeenCalledWith("ws-a");
  });

  it("titles each card with its task (sans 14/500, full-task tooltip) and puts the workspace in the mono meta row", () => {
    useRunsStore.setState({
      runsByWs: {
        "ws-a": [
          mkRun("a", "paused", { task: "Production deploy: fix the flaky health check" }),
          mkRun("b", "paused", { workspaceId: "ws-a", task: "Rotate the staging keys" }),
        ],
      },
    });
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [{ id: "ws-a", name: "run-history-sync" }] },
    } as any);
    const { container } = renderRoom();
    const titles = [...container.querySelectorAll('[data-tour="mission-control-card-task"]')];
    expect(titles.map((t) => t.textContent)).toEqual([
      "Production deploy: fix the flaky health check",
      "Rotate the staging keys",
    ]);
    for (const t of titles) {
      // Serif is for headlines and ceremonial CTAs only (Atelier, refined, #1352).
      expect(t.className).not.toContain("font-serif");
      expect(t.className).toContain("text-[14px]");
      expect(t.getAttribute("title")).toBe(t.textContent);
    }
    const wsLabels = [...container.querySelectorAll('[data-tour="mission-control-card-workspace"]')];
    expect(wsLabels).toHaveLength(2);
    for (const w of wsLabels) {
      expect(w.textContent).toBe("run-history-sync");
      expect(w.className).not.toContain("font-serif");
      expect(w.parentElement?.className).toContain("font-mono");
    }
  });

  it("reads `group · workspace` in the meta row for a mission in a group, the group giving way first", () => {
    useRunsStore.setState({
      runsByWs: {
        "ws-a": [mkRun("a", "running")],
        "ws-b": [mkRun("b", "running", { workspaceId: "ws-b" })],
      },
    });
    useWorkspaceStore.setState({
      workspacesByProjectId: {
        p1: [
          { id: "ws-a", projectId: "p1", name: "fix-json-parser", groupId: "g-fixes" },
          { id: "ws-b", projectId: "p1", name: "monthly-report", groupId: null },
        ],
      },
    } as any);
    useGroupsStore.setState({
      groups: [{ id: "g-fixes", scope: "workspace", projectId: "p1", name: "Fixes", tint: "rouge", sortOrder: 0, createdAt: "" }],
      loaded: true,
    });
    const { container } = renderRoom();
    const atoms = [...container.querySelectorAll('[data-testid="mission-control-card-group"]')];
    expect(atoms).toHaveLength(1);
    const [atom] = atoms;
    expect(atom.textContent).toBe("Fixes");
    expect(atom.getAttribute("title")).toBe("Group: Fixes");
    // Mute mono meta, never the tint and never brass: the group is a word here.
    expect(atom.className).toContain("text-octo-mute");
    expect(atom.className).toContain("shrink-[100]");
    const row = atom.parentElement!;
    expect(row.className).toContain("font-mono");
    const order = [...row.children].map((el) => el.textContent);
    expect(order.indexOf("Fixes")).toBeLessThan(order.indexOf("fix-json-parser"));
    useGroupsStore.setState({ groups: [], loaded: true });
  });

  it("shows no group for a mission whose group is gone or belongs to another project", () => {
    useRunsStore.setState({ runsByWs: { "ws-a": [mkRun("a", "running")] } });
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [{ id: "ws-a", projectId: "p1", name: "fix-json-parser", groupId: "g-other" }] },
    } as any);
    useGroupsStore.setState({
      groups: [{ id: "g-other", scope: "workspace", projectId: "p2", name: "Fixes", tint: null, sortOrder: 0, createdAt: "" }],
      loaded: true,
    });
    const { container } = renderRoom();
    expect(container.querySelector('[data-testid="mission-control-card-group"]')).toBeNull();
    useGroupsStore.setState({ groups: [], loaded: true });
  });

  it("a run in an UNLOADED workspace renders inert — no jump, but abort still works", () => {
    const onJumpToRun = vi.fn();
    useRunsStore.setState({ runsByWs: { "ws-gone": [mkRun("g", "running")] } });
    renderRoom({ onJumpToRun });
    // No clickable card (the old tray's guard: can't navigate to an unloaded ws)…
    expect(screen.queryByRole("button", { name: /task g/ })).toBeNull();
    expect(screen.getByTitle("Open this run's project to view it")).toBeTruthy();
    // …but the run can still be aborted.
    expect(screen.getByRole("button", { name: "Abort run" })).toBeTruthy();
  });

  it("abort is two-step: first click arms, second aborts — without jumping", () => {
    const onJumpToRun = vi.fn();
    useRunsStore.setState({ runsByWs: { "ws-a": [mkRun("a", "running")] } });
    renderRoom({ onJumpToRun });
    const abortBtn = screen.getByRole("button", { name: "Abort run" });
    fireEvent.click(abortBtn);
    expect(ipc.abortRun).not.toHaveBeenCalled(); // armed, not fired
    fireEvent.click(screen.getByRole("button", { name: "Confirm abort" }));
    expect(ipc.abortRun).toHaveBeenCalledWith("a");
    expect(onJumpToRun).not.toHaveBeenCalled(); // the action never triggers the jump
  });

  describe("diff size", () => {
    const size = (files: number, added: number, removed: number, base: string | null = "main") => ({ files, added, removed, base, untrackedSkipped: 0 });
    const loaded = (...ids: string[]) =>
      useWorkspaceStore.setState({
        workspacesByProjectId: { p1: ids.map((id) => ({ id: `ws-${id}`, name: id.toUpperCase() })) },
      } as any);

    it("shows a settled card's size, measured once, with what it was measured against", async () => {
      vi.mocked(ipc.workspaceDiffSize).mockResolvedValue(size(6, 120, 40));
      useRunsStore.setState({ runsByWs: { "ws-c": [mkRun("c", "completed")] }, settledAt: { c: Date.now() - 60_000 } });
      loaded("c");
      const { rerender } = renderRoom();
      const slot = await screen.findByText("· +120 −40 · 6 files");
      expect(slot.getAttribute("data-tour")).toBe("mission-control-card-size");
      expect(slot.className).toContain("text-octo-mute");
      expect(slot.className).not.toContain("brass");
      expect(slot).toHaveAttribute("title", "Against main: 6 files changed, +120 −40 lines");
      rerender(<MissionControl open onClose={noop} onJumpToRun={noop} onJumpToAttention={noop} onDispatch={noop} />);
      await act(async () => {});
      expect(ipc.workspaceDiffSize).toHaveBeenCalledTimes(1);
      expect(ipc.workspaceDiffSize).toHaveBeenCalledWith("ws-c");
    });

    it("sizes needs-you cards but not in-flight ones", async () => {
      vi.mocked(ipc.workspaceDiffSize).mockResolvedValue(size(1, 12, 0));
      useRunsStore.setState({ runsByWs: { "ws-a": [mkRun("a", "paused")], "ws-b": [mkRun("b", "running")] } });
      loaded("a", "b");
      renderRoom();
      expect(await screen.findByText("· +12 −0 · 1 file")).toBeTruthy();
      expect(ipc.workspaceDiffSize).toHaveBeenCalledTimes(1);
      expect(ipc.workspaceDiffSize).toHaveBeenCalledWith("ws-a");
    });

    it("shows nothing for an unloaded or vanished workspace — never a made-up zero", async () => {
      useRunsStore.setState({
        runsByWs: { "ws-gone": [mkRun("gone", "completed")], "ws-c": [mkRun("c", "completed")] },
        settledAt: { gone: Date.now() - 60_000, c: Date.now() - 50_000 },
      });
      vi.mocked(ipc.workspaceDiffSize).mockResolvedValue(null);
      loaded("c"); // ws-c is loaded but its worktree is gone: the command says null
      renderRoom();
      await act(async () => {});
      expect(ipc.workspaceDiffSize).toHaveBeenCalledTimes(1); // never for the unloaded one
      expect(document.querySelector('[data-tour="mission-control-card-size"]')).toBeNull();
    });

    it("says 'no changes' for a crew that changed nothing, and orders the band smallest first on request", async () => {
      const sizes: Record<string, ReturnType<typeof size>> = {
        "ws-big": size(40, 1800, 200),
        "ws-none": size(0, 0, 0),
        "ws-mid": size(3, 30, 10),
      };
      vi.mocked(ipc.workspaceDiffSize).mockImplementation(async (id: string) => sizes[id] ?? null);
      const now = Date.now();
      useRunsStore.setState({
        runsByWs: {
          "ws-big": [mkRun("big", "completed")],
          "ws-none": [mkRun("none", "completed")],
          "ws-mid": [mkRun("mid", "completed")],
          "ws-unk": [mkRun("unk", "completed")],
        },
        settledAt: { big: now - 4000, none: now - 3000, mid: now - 2000, unk: now - 1000 },
        statusSince: { big: 1, none: 2, mid: 3, unk: 4 },
      });
      loaded("big", "none", "mid", "unk");
      renderRoom();
      expect(await screen.findByText("· no changes")).toBeTruthy();
      await screen.findByText("· +1800 −200 · 40 files");
      await screen.findByText("· +30 −10 · 3 files");
      await vi.waitFor(() => expect(ipc.workspaceDiffSize).toHaveBeenCalledWith("ws-unk"));
      await act(async () => {});
      const tasks = () => screen.getAllByText(/^task /).map((el) => el.textContent);
      expect(tasks()).toEqual(["task big", "task none", "task mid", "task unk"]); // oldest first by default
      const toggle = screen.getByRole("button", { name: "Order settled crews by smallest diff first" });
      expect(toggle).toHaveTextContent("Oldest first");
      fireEvent.click(toggle);
      expect(tasks()).toEqual(["task none", "task mid", "task big", "task unk"]); // unmeasured last
      fireEvent.click(screen.getByRole("button", { name: "Order settled crews oldest first" }));
      expect(tasks()).toEqual(["task big", "task none", "task mid", "task unk"]);
    });
  });

  describe("diff size while loading", () => {
    it("holds Smallest first at the oldest-first order until every visible size is in", async () => {
      const pending: Record<string, (v: unknown) => void> = {};
      vi.mocked(ipc.workspaceDiffSize).mockImplementation(
        (id: string) => new Promise((resolve) => { pending[id] = resolve as (v: unknown) => void; }) as never,
      );
      const now = Date.now();
      useRunsStore.setState({
        runsByWs: { "ws-big": [mkRun("big", "completed")], "ws-mid": [mkRun("mid", "completed")] },
        settledAt: { big: now - 4000, mid: now - 2000 },
        statusSince: { big: 1, mid: 2 },
      });
      useWorkspaceStore.setState({
        workspacesByProjectId: { p1: [{ id: "ws-big", name: "BIG" }, { id: "ws-mid", name: "MID" }] },
      } as any);
      renderRoom();
      const tasks = () => screen.getAllByText(/^task /).map((el) => el.textContent);
      fireEvent.click(screen.getByRole("button", { name: "Order settled crews by smallest diff first" }));
      await vi.waitFor(() => expect(Object.keys(pending)).toHaveLength(2));
      // Only the big one is in: no jump yet.
      await act(async () => pending["ws-big"]({ files: 40, added: 1800, removed: 200, base: "main", untrackedSkipped: 0 }));
      await screen.findByText("· +1800 −200 · 40 files");
      expect(tasks()).toEqual(["task big", "task mid"]);
      // Every size in: one reorder.
      await act(async () => pending["ws-mid"]({ files: 3, added: 30, removed: 10, base: "main", untrackedSkipped: 0 }));
      await screen.findByText("· +30 −10 · 3 files");
      expect(tasks()).toEqual(["task mid", "task big"]);
    });

    it("drops the sizes of runs that left the board", async () => {
      vi.mocked(ipc.workspaceDiffSize).mockResolvedValue({ files: 1, added: 1, removed: 0, base: "main", untrackedSkipped: 0 });
      useRunsStore.setState({ runsByWs: { "ws-c": [mkRun("c", "completed")] }, settledAt: { c: Date.now() } });
      useWorkspaceStore.setState({ workspacesByProjectId: { p1: [{ id: "ws-c", name: "C" }] } } as any);
      useDiffSizeStore.setState({ byKey: { "old:completed:1": { files: 9, added: 9, removed: 9, base: "main", untrackedSkipped: 0 } } });
      renderRoom();
      await screen.findByText("· +1 −0 · 1 file");
      expect(Object.keys(useDiffSizeStore.getState().byKey).some((k) => k.startsWith("old:"))).toBe(false);
    });
  });

  it("dismiss removes a settled card from the board", () => {
    useRunsStore.setState({
      runsByWs: { "ws-c": [mkRun("c", "completed")] },
      settledAt: { c: Date.now() - 60_000 },
    });
    renderRoom();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss from the board" }));
    expect(useRunsStore.getState().settledAt).toEqual({});
    expect(screen.getByText("The floor is quiet.")).toBeTruthy();
  });

  it("shows the 'While you were away' line for seeded settled runs only", () => {
    useRunsStore.setState({
      runsByWs: {
        "ws-x": [mkRun("x", "completed", { costUsd: 0.4, baselineUsd: 2 })],
        "ws-y": [mkRun("y", "aborted", { costUsd: 0.1, baselineUsd: 0.6 })],
        "ws-z": [mkRun("z", "completed")], // settled this session, not while away
      },
      settledAt: { x: 1, y: 2, z: Date.now() - 60_000 },
      awayRunIds: ["x", "y"],
      awayStatus: "loaded",
    });
    const { container } = renderRoom();
    const line = container.querySelector('[data-tour="mission-control-away"]');
    expect(line?.textContent).toBe("While you were away · 2 settled · saved $2.10");
    expect(line?.className).toContain("octo-rise-in");
    expect(line?.className).toContain("text-octo-sage");
    expect(line?.className).not.toContain("brass");

    // Dismissing an away card takes it off the line; the last one hides it.
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss from the board" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "Dismiss from the board" })[0]);
    expect(useRunsStore.getState().settledAt).toEqual({ z: expect.any(Number) });
    expect(container.querySelector('[data-tour="mission-control-away"]')).toBeNull();
  });

  it("heads the room with a RoomHeader; the away line stays under it, out of the drag region (#1402)", () => {
    useRunsStore.setState({
      runsByWs: { "ws-x": [mkRun("x", "completed", { costUsd: 0.4, baselineUsd: 2 })] },
      settledAt: { x: 1 },
      awayRunIds: ["x"],
      awayStatus: "loaded",
    });
    renderRoom();
    const header = expectRoomHeader(screen.getByRole("region", { name: "Mission Control" }));
    expect(header).toContainElement(screen.getByRole("heading", { level: 1, name: "Mission Control" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "Close Mission Control" }));
    // Notes under the line (the away line, and the sign-in note whose
    // command is `.octo-selectable`) sit outside the deep drag region, where
    // a press selects rather than drags, aligned with the Octo.
    const away = document.querySelector('[data-tour="mission-control-away"]')!;
    expect(header).not.toContainElement(away as HTMLElement);
    expect(away.closest("[data-tauri-drag-region]")?.getAttribute("data-tauri-drag-region") ?? null).not.toBe("deep");
    expect(away.parentElement).toHaveClass(WINDOW_CONTROLS_ROOM);
  });

  it("wraps its header in bar-height lines, so a priced fleet at 960px never draws the ledger over the counts (#1404 review)", () => {
    // The review's case: 3 need you, 4 in flight, 2 settled and a priced
    // fleet. At 960px the identity, the counts and the ledger don't fit one
    // line beside the lights' room: the ledger, dispatch and Close drop to
    // their own 44px line instead of overprinting "2 settled".
    useRunsStore.setState({
      runsByWs: {
        "ws-a": [mkRun("a", "paused"), mkRun("b", "paused"), mkRun("c", "paused")],
        "ws-r": ["r1", "r2", "r3", "r4"].map((id) => mkRun(id, "running", { costUsd: 0.7, baselineUsd: 3.2 })),
        "ws-s": [mkRun("s1", "completed"), mkRun("s2", "completed")],
      },
      settledAt: { s1: Date.now() - 1000, s2: Date.now() - 2000 },
    });
    renderRoom();
    const header = expectRoomHeader(screen.getByRole("region", { name: "Mission Control" }));
    expect(header).toHaveClass("flex-wrap");
    expect(header.className).not.toMatch(/(^|\s)(gap-y|gap)-\d/);
    const [identity, ledger, ...rest] = Array.from(header.children);
    expect(rest).toHaveLength(0);
    // Each item is a bar line, so a wrapped header is two bar lines.
    for (const item of [identity, ledger]) expect(item).toHaveClass("h-[var(--bar-h)]");
    expect(identity).toContainElement(screen.getByRole("heading", { level: 1, name: "Mission Control" }));
    expect(identity).toHaveTextContent("Mission Control3 need you·4 in flight·2 settled");
    // The identity may shrink, and its counts clip inside it rather than
    // spilling under the ledger; the ledger keeps its width and its side.
    expect(identity).toHaveClass("min-w-0");
    const countsLine = screen.getByTestId("mission-control-counts");
    expect(countsLine).toHaveClass("min-w-0", "overflow-hidden");
    expect(ledger).toHaveClass("ml-auto", "shrink-0");
    expect(ledger).toHaveTextContent(/saved \$.*under all-premium ·spent \$/);
    expect(ledger).toContainElement(screen.getByRole("button", { name: "Send out a crew" }));
    expect(ledger).toContainElement(screen.getByRole("button", { name: "Close Mission Control" }));
  });

  it("sets the header's words in sans and only its figures in mono (#1555)", () => {
    useRunsStore.setState({
      runsByWs: {
        "ws-a": [mkRun("a", "paused"), mkRun("b", "paused"), mkRun("c", "paused")],
        "ws-r": [mkRun("r1", "running", { costUsd: 0.7, baselineUsd: 3.2 })],
      },
    });
    renderRoom();
    const counts = screen.getByTestId("mission-control-counts");
    expect(counts).toHaveTextContent("3 need you·1 in flight");
    expect(counts.className).not.toContain("font-mono");
    const figures = [...counts.querySelectorAll(".font-mono")].map((el) => el.textContent);
    expect(figures).toEqual(["3", "1"]);
    const spend = screen.getByTestId("mission-control-spend");
    expect(spend.className).not.toContain("font-mono");
    expect(spend).toHaveTextContent(/^saved \$[\d.]+· \d+% under all-premium ·spent \$[\d.]+$/);
    expect([...spend.querySelectorAll(".font-mono")].map((el) => el.textContent)).toEqual([
      expect.stringMatching(/^\$[\d.]+$/),
      expect.stringMatching(/^\d+%$/),
      expect.stringMatching(/^\$[\d.]+$/),
    ]);
  });

  it("has no away line while loading, when nothing settled, or for session-only settles", () => {
    useRunsStore.setState({ awayStatus: "loading" });
    const { container, unmount } = renderRoom();
    expect(container.querySelector('[data-tour="mission-control-away"]')).toBeNull();
    expect(screen.getByText("The floor is quiet.")).toBeTruthy();
    unmount();

    useRunsStore.setState({
      runsByWs: { "ws-z": [mkRun("z", "completed")] },
      settledAt: { z: Date.now() - 60_000 },
      awayRunIds: [],
      awayStatus: "loaded",
    });
    const second = renderRoom();
    expect(second.container.querySelector('[data-tour="mission-control-away"]')).toBeNull();
  });

  it("a re-run away card leaves the away line and later settles as an ordinary session settle", () => {
    useRunsStore.setState({
      runsByWs: { "ws-x": [mkRun("x", "completed")] },
      settledAt: { x: 1 },
      awayRunIds: ["x"],
      awayStatus: "loaded",
    });
    const { container } = renderRoom();
    expect(container.querySelector('[data-tour="mission-control-away"]')).not.toBeNull();

    // A re-run keeps the run id: completed → running through a store path.
    act(() => useRunsStore.getState().applyStageUpdate("x", mkRun("x", "running")));
    expect(useRunsStore.getState().awayRunIds).toEqual([]);
    expect(container.querySelector('[data-tour="mission-control-away"]')).toBeNull();

    const before = Date.now();
    act(() => useRunsStore.getState().applyStageUpdate("x", mkRun("x", "completed")));
    expect(container.querySelector('[data-tour="mission-control-away"]')).toBeNull();
    expect(useRunsStore.getState().settledAt.x).toBeGreaterThanOrEqual(before);
    expect(screen.getByText("task x")).toBeTruthy(); // still on the Settled band
  });

  it("awayLine counts only away runs that are still settled", () => {
    expect(awayLine([mkRun("x", "running"), mkRun("y", "paused")], ["x", "y"])).toBeNull();
    expect(awayLine([mkRun("x", "running"), mkRun("y", "completed")], ["x", "y"])?.count).toBe(1);
  });

  it("awayLine groups thousands in a large saving", () => {
    const big = mkRun("b", "completed", { costUsd: 0.41, baselineUsd: 12843.68 });
    expect(awayLine([big], ["b"])?.saved).toBe("saved $12,843.27");
  });

  it("reads 'unpriced' — never $0.00 — when no away run can be priced", () => {
    useRunsStore.setState({
      runsByWs: { "ws-u": [mkRun("u", "completed", { costUsd: 0, baselineUsd: 0 })] },
      settledAt: { u: 1 },
      awayRunIds: ["u"],
      awayStatus: "loaded",
    });
    const { container } = renderRoom();
    expect(container.querySelector('[data-tour="mission-control-away"]')?.textContent).toBe(
      "While you were away · 1 settled · unpriced",
    );
  });

  it("the live slot shows the running stage's latest activity", () => {
    const run = mkRun("a", "running");
    const st = mkStage("st1", "a", 0, "running");
    useRunsStore.setState({
      runsByWs: { "ws-a": [run] },
      detailByRun: { a: { run, stages: [st] } },
      liveByStage: { st1: [{ kind: "tool", tool: "EDIT", hint: "src/x.rs" }] },
    });
    renderRoom();
    expect(screen.getByText("EDIT src/x.rs")).toBeTruthy();
  });

  it("a paused run at a gate says who holds it", () => {
    const run = mkRun("a", "paused");
    const stages = [mkStage("s1", "a", 0, "done"), mkStage("s2", "a", 1, "awaiting_checkpoint")];
    useRunsStore.setState({
      runsByWs: { "ws-a": [run] },
      detailByRun: { a: { run, stages } },
    });
    renderRoom();
    expect(screen.getByText(/holds the gate/)).toBeTruthy();
  });

  it("a run an expired Claude sign-in stopped needs you and says how to fix it (#1501)", () => {
    const run = mkRun("a", "paused");
    const stopped = {
      ...mkStage("s1", "a", 0, "failed"),
      error: "Claude sign-in expired: run `claude auth login`, then resume.\n(halt: sign_in_expired)\nOAuth token has expired · request timed out",
    };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [stopped] } } });
    const { container } = renderRoom();
    expect(screen.getByText("Needs you")).toBeTruthy();
    const line = container.querySelector('[data-tour="mission-control-sign-in"]')!;
    expect(line.textContent).toBe("Claude sign-in expired: run `claude auth login`, then resume.");
    expect(line.className).toContain("text-octo-rouge");
    expect(screen.getByTitle("Claude sign-in expired — run claude auth login, then resume")).toBeTruthy();
    // Not a transient stall, whatever its tail says.
    expect(container.textContent).not.toContain("stalled");
  });

  it("a halted crew's error opens whole on the card, and neither that nor a selection jumps (#1898)", () => {
    const run = mkRun("a", "paused");
    const error = "claude produced no result: npm error code ERESOLVE\n— stderr —\nnpm error peer sample-widget";
    const halted = { ...mkStage("s1", "a", 0, "failed"), error };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [halted] } } });
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [{ id: "ws-a", name: "Alpha" }] } } as any);
    const onJumpToRun = vi.fn();
    renderRoom({ onJumpToRun });
    const line = screen.getByText("claude produced no result: npm error code ERESOLVE");
    expect(line).toHaveClass("octo-selectable", "text-octo-rouge");
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(line.textContent).toBe(error);
    expect(screen.getByRole("button", { name: "Copy this error" })).toBeTruthy();
    expect(onJumpToRun).not.toHaveBeenCalled();

    const card = line.closest("[role='button']")!;
    fireEvent.mouseDown(line, { clientX: 5, clientY: 5 });
    const range = document.createRange();
    range.selectNodeContents(line);
    window.getSelection()!.addRange(range);
    fireEvent.click(line, { clientX: 80, clientY: 5 });
    expect(onJumpToRun).not.toHaveBeenCalled();
    window.getSelection()!.removeAllRanges();
    fireEvent.mouseDown(card);
    fireEvent.click(card);
    expect(onJumpToRun).toHaveBeenCalledWith("ws-a");
  });

  it("a run whose resume was refused for another account's session needs you and says so (#1530)", () => {
    const run = mkRun("a", "paused");
    const refused = {
      ...mkStage("s1", "a", 0, "failed"),
      error:
        "This session began on another Claude account or API key, so Claude Code didn't continue it on this one.\n(halt: account_switch_refused)\nclaude exited with an error\n— stderr —\nconnection reset",
    };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [refused] } } });
    const { container } = renderRoom();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText("account changed")).toBeTruthy();
    expect(
      screen.getByTitle("This session began on another Claude account or API key — continue it on this account, or start the stage fresh"),
    ).toBeTruthy();
    expect(container.textContent).toContain("This session began on another Claude account or API key");
    expect(container.textContent).not.toContain("stalled");
  });

  it("a run waiting for its Claude plan sits in flight with a sage line and no beacon", () => {
    const resumeAt = Math.floor(Date.now() / 1000) + 3600;
    const run = mkRun("a", "paused", {
      planWait: { window: "five_hour", resetsAt: resumeAt - 90, resumeAt, resumeCount: 0, otherHold: false },
    });
    const halted = { ...mkStage("s1", "a", 0, "failed"), error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [halted] } } });
    const { container } = renderRoom();
    expect(screen.queryByText("Needs you")).toBeNull();
    expect(screen.getByText("In flight")).toBeTruthy();
    const line = container.querySelector('[data-tour="mission-control-plan-wait"]')!;
    expect(line.textContent).toMatch(/^plan limit · resumes \d{2}:\d{2}$/);
    expect(line.className).toContain("text-octo-sage");
    expect(container.querySelector(".octo-stage-pulse")).toBeNull();
    // The design system's lucide Hourglass with a tooltip, no bespoke glyph.
    expect(screen.getByTitle("Waiting for your Claude plan's window to reset").querySelector("svg")).toBeTruthy();
    expect(container.textContent).not.toContain("○");
  });

  it("Resume now and Don't resume automatically act on the plan-waiting card without jumping", async () => {
    const resumeAt = Math.floor(Date.now() / 1000) + 3600;
    const run = mkRun("a", "paused", {
      planWait: { window: "five_hour", resetsAt: resumeAt - 90, resumeAt, resumeCount: 0, otherHold: false },
    });
    const plan = { ...mkStage("s1", "a", 0, "failed"), error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" };
    const onJumpToRun = vi.fn();
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [plan] } } });
    renderRoom({ onJumpToRun });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Resume now"));
    });
    expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("a", "s1", "resume", undefined);
    fireEvent.click(screen.getByLabelText("Don't resume automatically"));
    expect(ipc.cancelPlanResume).toHaveBeenCalledWith("a");
    expect(onJumpToRun).not.toHaveBeenCalled();
  });

  it("Resume now names the plan-limited stage, not a gate held before it", async () => {
    const resumeAt = Math.floor(Date.now() / 1000) + 3600;
    const run = mkRun("a", "paused", {
      planWait: { window: "five_hour", resetsAt: resumeAt - 90, resumeAt, resumeCount: 0, otherHold: false },
    });
    const gate = mkStage("s1", "a", 0, "awaiting_checkpoint");
    const plan = { ...mkStage("s2", "a", 1, "failed"), error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [gate, plan] } } });
    renderRoom();
    (ipc.resolveCheckpoint as any).mockClear();
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Resume now"));
    });
    expect(ipc.resolveCheckpoint).toHaveBeenCalledTimes(1);
    expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("a", "s2", "resume", undefined);
  });

  it("Resume now reads the run's stages when the card has none, and resolves nothing once no plan limit is left", async () => {
    const resumeAt = Math.floor(Date.now() / 1000) + 3600;
    const run = mkRun("a", "paused", {
      planWait: { window: "five_hour", resetsAt: resumeAt - 90, resumeAt, resumeCount: 0, otherHold: false },
    });
    const plan = { ...mkStage("s3", "a", 0, "failed"), error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: {} });
    (ipc.getRun as any).mockResolvedValueOnce({ run, stages: [plan] });
    renderRoom();
    (ipc.resolveCheckpoint as any).mockClear();
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Resume now"));
    });
    expect(ipc.resolveCheckpoint).toHaveBeenCalledWith("a", "s3", "resume", undefined);

    (ipc.resolveCheckpoint as any).mockClear();
    useRunsStore.setState({ detailByRun: { a: { run, stages: [mkStage("s1", "a", 0, "awaiting_checkpoint")] } } });
    (ipc.getRun as any).mockResolvedValueOnce({ run, stages: [mkStage("s1", "a", 0, "awaiting_checkpoint")] });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Resume now"));
    });
    expect(ipc.resolveCheckpoint).not.toHaveBeenCalled();
  });

  it("a plan park beside a sibling's real halt is in Needs you", () => {
    const resumeAt = Math.floor(Date.now() / 1000) + 3600;
    const run = mkRun("a", "paused", {
      planWait: { window: "five_hour", resetsAt: resumeAt - 90, resumeAt, resumeCount: 0, otherHold: true },
    });
    const plan = { ...mkStage("s1", "a", 0, "failed"), error: "Paused by your Claude plan — the 5-hour window is used up until it resets.\n(plan_limit)" };
    const halt = { ...mkStage("s2", "a", 1, "failed"), error: "the build broke" };
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [plan, halt] } } });
    renderRoom();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.queryByText("In flight")).toBeNull();
  });

  it("a plan park the director must resume is back in Needs you", () => {
    const run = mkRun("a", "paused", {
      planWait: { window: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 60, resumeAt: null, resumeCount: 3, otherHold: false },
    });
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages: [] } } });
    renderRoom();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.queryByLabelText("Resume now")).toBeNull();
  });

  it("keeps brass dots to needs-you gates: in-flight running dots are verdigris", () => {
    const busy = mkRun("a", "running");
    const gated = mkRun("b", "paused");
    useRunsStore.setState({
      runsByWs: { "ws-a": [busy, gated] },
      detailByRun: {
        a: { run: busy, stages: [mkStage("s1", "a", 0, "done"), mkStage("s2", "a", 1, "running")] },
        b: { run: gated, stages: [mkStage("s3", "b", 0, "done"), mkStage("s4", "b", 1, "awaiting_checkpoint")] },
      },
    });
    const { container } = renderRoom();
    const brassDots = container.querySelectorAll("[data-dot].bg-octo-brass");
    expect(brassDots).toHaveLength(1);
    expect(brassDots[0].getAttribute("title")).toMatch(/review$/);
  });

  it("keeps a needs-you card's brass to its border and glyph: the ticker is sage, the spend mute", () => {
    const run = mkRun("a", "paused", { costUsd: 0.41 });
    const stages = [mkStage("s1", "a", 0, "done"), mkStage("s2", "a", 1, "awaiting_checkpoint")];
    useRunsStore.setState({
      runsByWs: { "ws-a": [run] },
      detailByRun: { a: { run, stages } },
    });
    const { container } = renderRoom();
    const ticker = screen.getByText(/holds the gate/);
    expect(ticker.className).toContain("text-octo-sage");
    expect(ticker.className).not.toContain("brass");
    const spent = container.querySelector('[data-tour="mission-control-card-spent"]');
    expect(spent?.textContent).toBe("$0.41");
    expect(spent?.className).toContain("text-octo-mute");
    expect(spent?.className).not.toContain("brass");
    expect(screen.getByText("⟜").className).toContain("text-octo-brass");
  });

  it("marks a gated card with the gate's ⟜, cut like every gate mark, never a typed arrow", () => {
    const run = mkRun("a", "paused");
    const stages = [mkStage("s1", "a", 0, "done"), mkStage("s2", "a", 1, "awaiting_checkpoint")];
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages } } });
    const { container } = renderRoom();
    const mark = screen.getByText("⟜");
    expect(mark.className).toContain("text-[12px]");
    expect(mark.className).toContain("leading-none");
    expect(mark.getAttribute("title")).toBe("Paused at a checkpoint — waiting for your approval");
    expect(container.textContent).not.toMatch(/[←→]/);
  });

  it("marks a done card with the lucide Check in mute, not a typed tick", () => {
    useRunsStore.setState({
      runsByWs: { "ws-c": [mkRun("c", "completed")] },
      settledAt: { c: Date.now() - 60_000 },
    });
    const { container } = renderRoom();
    expect(screen.getByText("done")).toBeTruthy();
    const mark = screen.getByTitle("Finished");
    expect(mark.querySelector("svg")).toBeTruthy();
    expect(mark.className).toContain("text-octo-mute");
    expect(container.textContent).not.toContain("✓");
  });

  it("sets the header's fleet spend in ivory, not brass", () => {
    const run = mkRun("a", "running", { costUsd: 2.87 });
    useRunsStore.setState({
      runsByWs: { "ws-a": [run] },
      detailByRun: { a: { run, stages: [mkStage("s1", "a", 0, "running")] } },
    });
    renderRoom();
    const amount = within(screen.getByTestId("mission-control-spend")).getByText("$2.87");
    const total = amount.parentElement!;
    expect(total).toHaveTextContent("spent $2.87");
    expect(total).toHaveClass("text-octo-ivory");
    expect(total.className).not.toContain("brass");
    // The word is sans, the amount mono (#1555).
    expect(total.className).not.toContain("font-mono");
    expect(amount).toHaveClass("octo-tabular", "font-mono");
  });

  it("a question-block reads distinctly from an approval gate (asked you, not the gate)", () => {
    // The escape valve: a stage parked via ask_director shows an answer-form
    // indicator, NOT the approval-gate wording — the director must see one is waiting.
    const run = mkRun("a", "paused");
    const blocked: RunStage = {
      ...mkStage("s2", "a", 1, "awaiting_checkpoint"),
      startedAt: "t",
      blockedQuestions: {
        summary: "which datastore?",
        questions: [{ question: "Postgres or SQLite?", whyBlocked: "schema differs", recommendedDefault: "Postgres" }],
      },
    };
    const stages = [mkStage("s1", "a", 0, "done"), blocked];
    useRunsStore.setState({
      runsByWs: { "ws-a": [run] },
      detailByRun: { a: { run, stages } },
    });
    renderRoom();
    const asked = screen.getByText(/asked you · waiting on your answer/);
    expect(asked.className).toContain("text-octo-sage");
    expect(screen.queryByText(/holds the gate/)).toBeNull();
  });

  /** A paused run whose second stage asked the director two questions. */
  function seedAsk(secondDefault = "Yes, for one release") {
    const run = mkRun("a", "paused");
    const blocked: RunStage = {
      ...mkStage("s2", "a", 1, "awaiting_checkpoint"),
      startedAt: "t",
      blockedQuestions: {
        summary: "two decisions",
        questions: [
          { question: "Postgres or SQLite?", whyBlocked: "", recommendedDefault: "Postgres" },
          { question: "Keep the old endpoint?", whyBlocked: "", recommendedDefault: secondDefault },
        ],
      },
    };
    useRunsStore.setState({
      runsByWs: { "ws-a": [run] },
      detailByRun: { a: { run, stages: [mkStage("s1", "a", 0, "done"), blocked] } },
    });
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [{ id: "ws-a", name: "Alpha" }] },
    } as any);
  }

  it("an asked-you card expands inline to the questions and their recommended answers", () => {
    seedAsk();
    const onJumpToRun = vi.fn();
    const { container } = renderRoom({ onJumpToRun });
    const toggle = container.querySelector('[data-tour="mission-control-ask-toggle"]') as HTMLElement;
    expect(toggle.textContent).toContain("2 questions · recommended answers");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(onJumpToRun).not.toHaveBeenCalled(); // expanding is not jumping
    expect(screen.getByText("Postgres or SQLite?")).toBeTruthy();
    expect(screen.getByText("Yes, for one release")).toBeTruthy();
  });

  it("Accept recommended answers every question with its default, from Mission Control, without jumping", () => {
    seedAsk();
    const onJumpToRun = vi.fn();
    const { container } = renderRoom({ onJumpToRun });
    fireEvent.click(container.querySelector('[data-tour="mission-control-ask-toggle"]')!);
    fireEvent.click(screen.getByRole("button", { name: "Accept recommended" }));
    expect(ipc.answerBlocker).toHaveBeenCalledWith(
      "a",
      "s2",
      ["Postgres", "Yes, for one release"],
      "mission_control",
    );
    expect(onJumpToRun).not.toHaveBeenCalled();
  });

  it("Accept reads Sending… and is disabled while in flight; a second click doesn't answer twice", async () => {
    seedAsk();
    let settle!: () => void;
    vi.mocked(ipc.answerBlocker).mockReturnValueOnce(new Promise<void>((r) => (settle = r)));
    const { container } = renderRoom();
    fireEvent.click(container.querySelector('[data-tour="mission-control-ask-toggle"]')!);
    const accept = container.querySelector('[data-tour="mission-control-ask-accept"]') as HTMLButtonElement;
    fireEvent.click(accept);
    fireEvent.click(accept);
    expect(accept.textContent).toBe("Sending…");
    expect(accept).toHaveAttribute("aria-disabled", "true");
    expect(ipc.answerBlocker).toHaveBeenCalledTimes(1);
    await act(async () => settle());
    expect(ipc.answerBlocker).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a failed Accept says so on the card instead of failing silently", async () => {
    seedAsk();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(ipc.answerBlocker).mockRejectedValueOnce(new Error("no pending block"));
    const { container } = renderRoom();
    fireEvent.click(container.querySelector('[data-tour="mission-control-ask-toggle"]')!);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Accept recommended" }));
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Couldn't send the answers · open the run to answer");
    expect(alert.className).toContain("text-octo-rouge");
    expect(screen.getByRole("button", { name: "Accept recommended" })).toBeTruthy(); // can retry
    quiet.mockRestore();
  });

  it("a question with a blank default leaves only Answer… — nothing to accept", () => {
    seedAsk("");
    const { container } = renderRoom({ onJumpToRun: vi.fn() });
    fireEvent.click(container.querySelector('[data-tour="mission-control-ask-toggle"]')!);
    expect(screen.getByText("no default given")).toBeTruthy();
    expect(container.querySelector('[data-tour="mission-control-ask-accept"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Answer…" })).toBeTruthy();
    expect(ipc.answerBlocker).not.toHaveBeenCalled();
  });

  it("Answer… opens the full form (jumps to the run) instead of answering", () => {
    seedAsk();
    const onJumpToRun = vi.fn();
    const { container } = renderRoom({ onJumpToRun });
    fireEvent.click(container.querySelector('[data-tour="mission-control-ask-toggle"]')!);
    fireEvent.click(screen.getByRole("button", { name: "Answer…" }));
    expect(onJumpToRun).toHaveBeenCalledTimes(1);
    expect(onJumpToRun).toHaveBeenCalledWith("ws-a");
    expect(ipc.answerBlocker).not.toHaveBeenCalled();
  });

  it("a normal gate keeps its jump-only card — no inline answer", () => {
    const run = mkRun("a", "paused");
    const stages = [mkStage("s1", "a", 0, "done"), mkStage("s2", "a", 1, "awaiting_checkpoint")];
    useRunsStore.setState({ runsByWs: { "ws-a": [run] }, detailByRun: { a: { run, stages } } });
    const { container } = renderRoom();
    expect(container.querySelector('[data-tour="mission-control-ask-toggle"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept recommended" })).toBeNull();
  });

  it("empty board offers the dispatch CTA (header icon + ceremonial CTA)", () => {
    const onDispatch = vi.fn();
    renderRoom({ onDispatch });
    // Two dispatch affordances by design: the quiet header Plus and the
    // empty-state ceremonial phrase. Both fire the same handler.
    const btns = screen.getAllByRole("button", { name: "Send out a crew" });
    expect(btns).toHaveLength(2);
    fireEvent.click(btns[btns.length - 1]);
    expect(onDispatch).toHaveBeenCalled();
  });

  it("surfaces a waiting Talk conversation as a needs-you attention card", () => {
    useAttentionStore.setState({ flagsByWs: { "ws-x": { kind: "chat", at: 1_000 } } });
    renderRoom();
    expect(screen.getByText("waiting in Talk")).toBeInTheDocument();
    // An attention-only board is NOT quiet.
    expect(screen.queryByText("The floor is quiet.")).toBeNull();
  });

  it("a Talk approval card waiting on you is a needs-you card that names the command", () => {
    useAttentionStore.setState({
      flagsByWs: { "ws-x": { kind: "chat", at: 1_000, since: 1_000, reason: "approval", detail: "git push --force" } },
    });
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [{ id: "ws-x", name: "Alpha" }] },
    } as any);
    const onJumpToAttention = vi.fn();
    renderRoom({ onJumpToAttention });
    expect(screen.getByText("approval in Talk")).toBeInTheDocument();
    expect(screen.getByText("Approve or deny: git push --force")).toBeInTheDocument();
    // It holds the beacon as the only needs-you item, and opens the mission's Talk.
    const card = screen.getByRole("button", { name: /approval in Talk/ });
    expect(card.className).toContain("octo-stage-pulse");
    fireEvent.click(card);
    expect(onJumpToAttention).toHaveBeenCalledWith("ws-x", "chat");
  });

  it("selecting the command an attention card names doesn't open it; a plain click on the card still does (#1898, #2000)", () => {
    useAttentionStore.setState({
      flagsByWs: { "ws-x": { kind: "chat", at: 1_000, since: 1_000, reason: "approval", detail: "git push --force" } },
    });
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [{ id: "ws-x", name: "Alpha" }] } } as any);
    const onJumpToAttention = vi.fn();
    renderRoom({ onJumpToAttention });
    const line = screen.getByText("Approve or deny: git push --force");
    expect(line).toHaveClass("octo-selectable");
    fireEvent.mouseDown(line, { clientX: 5, clientY: 5 });
    const range = document.createRange();
    range.selectNodeContents(line);
    window.getSelection()!.addRange(range);
    fireEvent.click(line, { clientX: 120, clientY: 5 });
    expect(onJumpToAttention).not.toHaveBeenCalled();
    window.getSelection()!.removeAllRanges();
    // A press on the words is theirs, so a double-click selects one (#2000).
    fireEvent.mouseDown(line, { clientX: 5, clientY: 5 });
    fireEvent.click(line, { clientX: 5, clientY: 5 });
    expect(onJumpToAttention).not.toHaveBeenCalled();
    const title = screen.getByText("Alpha");
    fireEvent.mouseDown(title, { clientX: 5, clientY: 5 });
    fireEvent.click(title, { clientX: 5, clientY: 5 });
    expect(onJumpToAttention).toHaveBeenCalledWith("ws-x", "chat");
  });

  it("a terminal bell surfaces as a terminal attention card", () => {
    useAttentionStore.setState({ flagsByWs: { "ws-y": { kind: "terminal", at: 1_000 } } });
    renderRoom();
    expect(screen.getByText("terminal bell")).toBeInTheDocument();
  });

  it("an interactive Claude Code session says what it is waiting on", () => {
    useAttentionStore.setState({
      flagsByWs: {
        "ws-p": { kind: "terminal", at: 1_000, reason: "permission" },
        "ws-i": { kind: "terminal", at: 2_000, reason: "input" },
        "ws-d": { kind: "terminal", at: 3_000, reason: "idle" },
      },
    });
    renderRoom();
    expect(screen.getByText("waiting on permission")).toBeInTheDocument();
    expect(screen.getByText("Claude Code is waiting on permission.")).toBeInTheDocument();
    expect(screen.getByText("waiting on your input")).toBeInTheDocument();
    expect(screen.getByText("Claude Code is waiting on your input.")).toBeInTheDocument();
    // The daemon's idle heuristic doesn't know why: today's copy.
    expect(screen.getByText("terminal bell")).toBeInTheDocument();
  });

  it("clicking an attention card (loaded workspace) jumps to that mission's Talk surface", () => {
    useAttentionStore.setState({ flagsByWs: { "ws-x": { kind: "chat", at: 1_000 } } });
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [{ id: "ws-x", name: "Alpha" }] },
    } as any);
    const onJumpToAttention = vi.fn();
    renderRoom({ onJumpToAttention });
    fireEvent.click(screen.getByRole("button", { name: /waiting in Talk/ }));
    expect(onJumpToAttention).toHaveBeenCalledWith("ws-x", "chat");
  });

  it("an attention card for an unloaded workspace renders inert (no jump)", () => {
    useAttentionStore.setState({ flagsByWs: { "ws-gone": { kind: "chat", at: 1_000 } } });
    const onJumpToAttention = vi.fn();
    renderRoom({ onJumpToAttention });
    // Can't navigate to an unloaded workspace — no clickable card, explaining title.
    expect(screen.queryByRole("button", { name: /waiting in Talk/ })).toBeNull();
    expect(screen.getByTitle("Open this mission's project to view it")).toBeTruthy();
  });

  it("runs and attention share the needs-you band, oldest-first (single beacon)", () => {
    // Attention (at=1000) is older than the paused run (statusSince=5000), so it
    // sorts first and is the one pulsing element.
    useRunsStore.setState({
      runsByWs: { "ws-a": [mkRun("a", "paused")] },
      statusSince: { a: 5_000 },
    });
    useAttentionStore.setState({ flagsByWs: { "ws-x": { kind: "chat", at: 1_000 } } });
    const { container } = renderRoom();
    // Exactly one pulsing card across the whole board.
    expect(container.querySelectorAll(".octo-stage-pulse")).toHaveLength(1);
    // Both the run and the attention card are present in Needs you.
    expect(screen.getByText("waiting in Talk")).toBeInTheDocument();
  });
});

const { useCollisionStore } = await import("../stores/collisionStore");
const { collisionsByWorkspace } = await import("../lib/collisions");

describe("MissionControl — collision radar (#732)", () => {
  it("adds one meta segment to an in-flight card, never a needs-you item", () => {
    useWorkspaceStore.setState({
      workspacesByProjectId: {
        p: [
          { id: "ws-a", projectId: "p", name: "auth-flow" },
          { id: "ws-b", projectId: "p", name: "refund-webhooks" },
        ],
      },
    } as any);
    useRunsStore.setState({ runsByWs: { "ws-a": [mkRun("a", "running")] } });
    useCollisionStore.setState({
      byWorkspace: collisionsByWorkspace([
        {
          a: "ws-a",
          aName: "auth-flow",
          b: "ws-b",
          bName: "refund-webhooks",
          files: ["src/billing/limits.ts", "src/billing/plan.ts"],
          truncated: 0,
          conflictingTruncated: 0,
          conflictingFiles: [],
          severity: "overlap",
          confirmed: true,
        },
      ]),
    });
    renderRoom();
    const seg = document.querySelector('[data-tour="mission-control-card-collision"]');
    expect(seg).not.toBeNull();
    expect(seg).toHaveTextContent("overlaps refund-webhooks · 2 files");
    expect(seg).toHaveAttribute(
      "title",
      "Overlaps refund-webhooks · 2 files: src/billing/limits.ts, src/billing/plan.ts",
    );
    // Still in flight: the overlap adds no needs-you card and no beacon.
    expect(document.querySelectorAll(".octo-stage-pulse")).toHaveLength(0);
    expect(seg?.closest(".border-octo-brass")).toBeNull();
    useCollisionStore.getState().reset();
  });

  it("shows nothing when the workspace overlaps no one", () => {
    useRunsStore.setState({ runsByWs: { "ws-a": [mkRun("a", "running")] } });
    renderRoom();
    expect(document.querySelector('[data-tour="mission-control-card-collision"]')).toBeNull();
  });
});
