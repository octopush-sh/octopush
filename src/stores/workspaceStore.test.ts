/**
 * Tests for workspaceStore.
 *
 * Invariants under test:
 * 1. remove() drops the workspace from BOTH the flat `workspaces` list AND the
 *    per-project `workspacesByProjectId` map (the rail reads the latter, so a
 *    stale entry there keeps a deleted workspace visible — the reported bug).
 * 2. load() activates the remembered workspace for a project when present,
 *    falling back to the first. This is the mechanism cross-project selection
 *    relies on (see rememberActiveForProject + App.handleSelectWorkspace).
 * 3. rememberActiveForProject() records + persists the per-project selection.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Workspace, ProjectInfo } from "../lib/types";

function makeProject(id: string): ProjectInfo {
  return { id, name: id.toUpperCase(), path: `/repo/${id}`, jiraProjectKey: null, pinned: false, tint: null };
}

let nextId = 0;
function makeWorkspace(projectId: string, name: string): Workspace {
  return {
    id: `ws-${++nextId}`,
    projectId,
    name,
    task: "",
    branch: `feat/${name}`,
    worktreePath: `/repo/${name}`,
    setupScript: "",
    status: "active",
    createdAt: "",
    lastActive: "",
    glyph: null,
    tint: null,
    linkedIssueKey: null,
    fromBranch: null,
  };
}

const mockIpc = {
  listWorkspaces: vi.fn<(projectId: string) => Promise<Workspace[]>>(),
  deleteWorkspace:
    vi.fn<
      (
        workspaceId: string,
        projectPath: string,
        branch: string,
        worktreePath: string | null,
      ) => Promise<void>
    >(),
  createWorkspace: vi.fn(),
  updateWorkspaceCustomization: vi.fn(),
  workspacesGitSummary: vi.fn(),
  archiveWorkspace: vi.fn(),
  renameWorkspace: vi.fn(),
  openPrsForProject: vi.fn(),
  mergedWorkspaces: vi.fn(),
};

vi.mock("../lib/ipc", () => ({ ipc: mockIpc }));

const { useWorkspaceStore, __resetPrFetchThrottle, __resetLaunchRestore } = await import("./workspaceStore");
const { useProjectStore } = await import("./projectStore");

function resetStore() {
  useWorkspaceStore.setState({
    workspaces: [],
    activeId: null,
    loading: false,
    notifications: {},
    lastActiveByProject: {},
    workspacesByProjectId: {},
    gitSummaryByWs: {},
    prByWs: {},
    mergedPrByWs: {},
    localFilesByWs: {},
    archivingIds: {},
    launchRestoredId: undefined,
  });
  __resetLaunchRestore();
  // The PR-fetch dedup Set + throttle Map live at module scope and persist
  // across tests; clear them so a shared projectId isn't throttled/blocked
  // between tests that each call loadProjectPrs once.
  __resetPrFetchThrottle();
  nextId = 0;
  useProjectStore.setState({ current: null, recent: [], closed: [], loading: false, error: null });
  vi.clearAllMocks();
  try {
    localStorage.clear();
  } catch {
    /* jsdom always has localStorage */
  }
}

describe("workspaceStore — remove", () => {
  beforeEach(() => resetStore());

  it("removes the workspace from BOTH workspaces and workspacesByProjectId", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    useWorkspaceStore.setState({
      workspaces: [a, b],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a, b] },
    });
    mockIpc.deleteWorkspace.mockResolvedValueOnce(undefined);

    await useWorkspaceStore
      .getState()
      .remove(a.id, "/repo", a.branch, a.worktreePath);

    const s = useWorkspaceStore.getState();
    // Flat list updated.
    expect(s.workspaces.map((w) => w.id)).toEqual([b.id]);
    // Per-project map updated — this is what the rail renders.
    expect(s.workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([b.id]);
    // Active cleared because the removed workspace was active.
    expect(s.activeId).toBeNull();
  });

  it("removes a workspace that lives in a non-active project's group", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-2", "beta");
    useWorkspaceStore.setState({
      workspaces: [a],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a], "proj-2": [b] },
    });
    mockIpc.deleteWorkspace.mockResolvedValueOnce(undefined);

    await useWorkspaceStore
      .getState()
      .remove(b.id, "/repo2", b.branch, b.worktreePath);

    const s = useWorkspaceStore.getState();
    expect(s.workspacesByProjectId["proj-2"]).toEqual([]);
    expect(s.workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([a.id]);
    // Active untouched — we deleted a different project's workspace.
    expect(s.activeId).toBe(a.id);
  });

  it("forgets the deleted workspace's Run and Talk layouts and its MRU", async () => {
    const { useTerminalLayoutStore } = await import("./terminalLayoutStore");
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({ workspaces: [a], activeId: a.id, workspacesByProjectId: { "proj-1": [a] } });
    const l = useTerminalLayoutStore.getState();
    l.commitRun(a.id, { slots: ["t1"], orientation: "auto", ratios: [], focused: 0 });
    l.seatTalkSession(a.id, "t1");
    mockIpc.deleteWorkspace.mockResolvedValueOnce(undefined);

    await useWorkspaceStore.getState().remove(a.id, "/repo", a.branch, a.worktreePath);

    const after = useTerminalLayoutStore.getState();
    expect([after.runByWs[a.id], after.mruByWs[a.id], after.talkByWs[a.id]]).toEqual([undefined, undefined, undefined]);
  });
});

describe("workspaceStore — load activation", () => {
  beforeEach(() => resetStore());

  it("activates the remembered workspace for the project when present", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    mockIpc.listWorkspaces.mockResolvedValueOnce([a, b]);
    useWorkspaceStore.setState({ lastActiveByProject: { "proj-1": b.id } });

    await useWorkspaceStore.getState().load("proj-1");

    expect(useWorkspaceStore.getState().activeId).toBe(b.id);
  });

  it("falls back to the first workspace when nothing is remembered", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    mockIpc.listWorkspaces.mockResolvedValueOnce([a, b]);

    await useWorkspaceStore.getState().load("proj-1");

    expect(useWorkspaceStore.getState().activeId).toBe(a.id);
  });
});

describe("workspaceStore — the launch restore", () => {
  beforeEach(() => resetStore());

  it("records what the startup restore's load made active, and nothing later", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    const c = makeWorkspace("proj-2", "gamma");
    useWorkspaceStore.setState({ lastActiveByProject: { "proj-1": b.id } });
    expect(useWorkspaceStore.getState().launchRestoredId).toBeUndefined();

    useWorkspaceStore.getState().beginLaunchRestore();
    mockIpc.listWorkspaces.mockResolvedValueOnce([a, b]);
    await useWorkspaceStore.getState().load("proj-1");
    expect(useWorkspaceStore.getState().launchRestoredId).toBe(b.id);

    // Opening another project later is not the launch.
    mockIpc.listWorkspaces.mockResolvedValueOnce([c]);
    await useWorkspaceStore.getState().load("proj-2");
    expect(useWorkspaceStore.getState().activeId).toBe(c.id);
    expect(useWorkspaceStore.getState().launchRestoredId).toBe(b.id);
  });

  it("is null when the launch project has no workspace", async () => {
    useWorkspaceStore.getState().beginLaunchRestore();
    mockIpc.listWorkspaces.mockResolvedValueOnce([]);
    await useWorkspaceStore.getState().load("proj-1");
    expect(useWorkspaceStore.getState().launchRestoredId).toBeNull();
  });

  it("records nothing when the app launched with no project to reopen", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    useProjectStore.setState({ current: makeProject("proj-1") });
    mockIpc.listWorkspaces.mockResolvedValue([a]);
    // The first project the user opens is an activation, not a restore.
    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1"]);
    await useWorkspaceStore.getState().load("proj-1");
    expect(useWorkspaceStore.getState().activeId).toBe(a.id);
    expect(useWorkspaceStore.getState().launchRestoredId).toBeUndefined();
  });

  it("records nothing once a restore that opened nothing is cancelled", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.getState().beginLaunchRestore();
    useWorkspaceStore.getState().cancelLaunchRestore();
    mockIpc.listWorkspaces.mockResolvedValueOnce([a]);
    await useWorkspaceStore.getState().load("proj-1");
    expect(useWorkspaceStore.getState().launchRestoredId).toBeUndefined();
  });

  it("covers a batch reload that lands before the first load, then defers to the load", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    useProjectStore.setState({ current: makeProject("proj-1") });
    useWorkspaceStore.setState({ lastActiveByProject: { "proj-1": b.id } });
    mockIpc.listWorkspaces.mockResolvedValue([a, b]);
    useWorkspaceStore.getState().beginLaunchRestore();

    // The rail's reload wins the race and makes the first workspace active.
    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1"]);
    expect(useWorkspaceStore.getState().activeId).toBe(a.id);
    expect(useWorkspaceStore.getState().launchRestoredId).toBe(a.id);
    // Then the project's own load picks the remembered one: still the launch.
    await useWorkspaceStore.getState().load("proj-1");
    expect(useWorkspaceStore.getState().launchRestoredId).toBe(b.id);
    // A later batch reload that has to pick again is not.
    useWorkspaceStore.setState({ activeId: "gone" });
    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1"]);
    expect(useWorkspaceStore.getState().activeId).toBe(a.id);
    expect(useWorkspaceStore.getState().launchRestoredId).toBe(b.id);
  });
});

describe("workspaceStore — loadAllWorkspaces (focus-driven refresh)", () => {
  beforeEach(() => resetStore());

  it("merges results per project id and is safe to call repeatedly", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-2", "beta");
    mockIpc.listWorkspaces.mockImplementation(async (projectId: string) =>
      projectId === "proj-1" ? [a] : [b],
    );

    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1", "proj-2"]);
    expect(useWorkspaceStore.getState().workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([a.id]);
    expect(useWorkspaceStore.getState().workspacesByProjectId["proj-2"].map((w) => w.id)).toEqual([b.id]);

    // Simulate a workspace authored externally (e.g. via octopush-mcp) showing
    // up between two focus-driven refreshes — a second call must pick it up
    // without corrupting the other project's entry.
    const c = makeWorkspace("proj-1", "gamma-from-mcp");
    mockIpc.listWorkspaces.mockImplementation(async (projectId: string) =>
      projectId === "proj-1" ? [a, c] : [b],
    );
    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1", "proj-2"]);

    const s = useWorkspaceStore.getState();
    expect(s.workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([a.id, c.id]);
    expect(s.workspacesByProjectId["proj-2"].map((w) => w.id)).toEqual([b.id]);
    expect(s.loading).toBe(false);
  });

  it("leaves other projects' entries untouched when called with a narrower id set", async () => {
    useWorkspaceStore.setState({
      workspacesByProjectId: { "proj-9": [makeWorkspace("proj-9", "untouched")] },
    });
    mockIpc.listWorkspaces.mockResolvedValueOnce([makeWorkspace("proj-1", "alpha")]);

    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1"]);

    expect(useWorkspaceStore.getState().workspacesByProjectId["proj-9"]).toHaveLength(1);
    expect(useWorkspaceStore.getState().workspacesByProjectId["proj-1"]).toHaveLength(1);
  });

  it("syncs the flat `workspaces` array for the currently-open project, so a workspace surfaced only via the map isn't stuck unopenable", async () => {
    useProjectStore.setState({ current: makeProject("proj-1") });
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [a],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a] },
    });

    // A workspace authored externally (e.g. via octopush-mcp) lands in the DB;
    // the focus-driven refresh picks it up.
    const b = makeWorkspace("proj-1", "beta-from-mcp");
    mockIpc.listWorkspaces.mockResolvedValueOnce([a, b]);

    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1"]);

    const s = useWorkspaceStore.getState();
    // Present in the rail's map...
    expect(s.workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([a.id, b.id]);
    // ...and resolvable as `activeWorkspace` would need it to be: in the flat list.
    expect(s.workspaces.map((w) => w.id)).toEqual([a.id, b.id]);
    // The previously active workspace is untouched.
    expect(s.activeId).toBe(a.id);
  });

  it("falls back to the first remaining workspace when the active one vanished from the open project", async () => {
    useProjectStore.setState({ current: makeProject("proj-1") });
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    useWorkspaceStore.setState({
      workspaces: [a, b],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a, b] },
    });
    mockIpc.listWorkspaces.mockResolvedValueOnce([b]);

    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-1"]);

    const s = useWorkspaceStore.getState();
    expect(s.workspaces.map((w) => w.id)).toEqual([b.id]);
    expect(s.activeId).toBe(b.id);
  });

  it("does not touch the flat `workspaces` array when the refreshed ids don't include the open project", async () => {
    useProjectStore.setState({ current: makeProject("proj-1") });
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [a],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a], "proj-2": [] },
    });
    mockIpc.listWorkspaces.mockResolvedValueOnce([makeWorkspace("proj-2", "gamma")]);

    await useWorkspaceStore.getState().loadAllWorkspaces(["proj-2"]);

    const s = useWorkspaceStore.getState();
    expect(s.workspaces.map((w) => w.id)).toEqual([a.id]);
    expect(s.activeId).toBe(a.id);
  });
});

describe("workspaceStore — healActiveForProject (empty-state self-heal gate)", () => {
  beforeEach(() => resetStore());

  it("activates the remembered workspace when the project has workspaces but no active one resolves", () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-1", "beta");
    useWorkspaceStore.setState({
      workspaces: [],
      activeId: null,
      workspacesByProjectId: { "proj-1": [a, b] },
      lastActiveByProject: { "proj-1": b.id },
    });

    const healed = useWorkspaceStore.getState().healActiveForProject("proj-1");

    const s = useWorkspaceStore.getState();
    expect(healed).toBe(true);
    expect(s.workspaces.map((w) => w.id)).toEqual([a.id, b.id]);
    expect(s.activeId).toBe(b.id);
  });

  it("falls back to the first workspace when nothing is remembered", () => {
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [],
      activeId: null,
      workspacesByProjectId: { "proj-1": [a] },
    });

    const healed = useWorkspaceStore.getState().healActiveForProject("proj-1");

    expect(healed).toBe(true);
    expect(useWorkspaceStore.getState().activeId).toBe(a.id);
  });

  it("is a no-op when the project genuinely has zero workspaces — the true empty state", () => {
    useWorkspaceStore.setState({
      workspaces: [],
      activeId: null,
      workspacesByProjectId: { "proj-1": [] },
    });

    const healed = useWorkspaceStore.getState().healActiveForProject("proj-1");

    const s = useWorkspaceStore.getState();
    expect(healed).toBe(false);
    expect(s.activeId).toBeNull();
    expect(s.workspaces).toEqual([]);
  });
});

describe("workspaceStore — create (project-aware, C3)", () => {
  beforeEach(() => resetStore());

  it("appends + activates when creating for the currently-open project", async () => {
    useProjectStore.setState({ current: makeProject("proj-1") });
    const existing = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [existing],
      activeId: existing.id,
      workspacesByProjectId: { "proj-1": [existing] },
    });
    const created = makeWorkspace("proj-1", "beta");
    mockIpc.createWorkspace.mockResolvedValueOnce(created);

    await useWorkspaceStore
      .getState()
      .create("proj-1", "/repo", "beta", "", created.branch, "main", "");

    const s = useWorkspaceStore.getState();
    expect(s.workspaces.map((w) => w.id)).toEqual([existing.id, created.id]);
    expect(s.workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([
      existing.id,
      created.id,
    ]);
    expect(s.activeId).toBe(created.id);
  });

  it("does NOT pollute the flat list or activeId when creating for a non-active project", async () => {
    useProjectStore.setState({ current: makeProject("proj-1") });
    const activeWs = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [activeWs],
      activeId: activeWs.id,
      workspacesByProjectId: { "proj-1": [activeWs] },
    });
    const created = makeWorkspace("proj-2", "gamma");
    mockIpc.createWorkspace.mockResolvedValueOnce(created);

    await useWorkspaceStore
      .getState()
      .create("proj-2", "/repo2", "gamma", "", created.branch, "main", "");

    const s = useWorkspaceStore.getState();
    expect(s.workspaces.map((w) => w.id)).toEqual([activeWs.id]);
    expect(s.activeId).toBe(activeWs.id);
    expect(s.workspacesByProjectId["proj-2"].map((w) => w.id)).toEqual([created.id]);
  });

  it("tracks a started setup terminal and keeps the setup fields off the stored row", async () => {
    const { useTerminalsStore } = await import("./terminalsStore");
    useTerminalsStore.setState({ setupByTerminal: {}, activeByWs: {} });
    useProjectStore.setState({ current: makeProject("proj-1") });
    const created = makeWorkspace("proj-1", "setup");
    mockIpc.createWorkspace.mockResolvedValueOnce({ ...created, setupTerminalId: "term-setup", setupError: null });

    const ws = await useWorkspaceStore
      .getState()
      .create("proj-1", "/repo", "setup", "", created.branch, "main", "npm install");

    expect(ws).toEqual(created);
    expect(useWorkspaceStore.getState().workspaces[0]).toEqual(created);
    expect(useTerminalsStore.getState().setupByTerminal["term-setup"]).toEqual({
      workspaceId: created.id,
      status: "running",
      exitCode: null,
    });
    expect(useTerminalsStore.getState().activeByWs[created.id]).toBe("term-setup");
  });

  it("keeps what the worktree borrowed off the stored row", async () => {
    useProjectStore.setState({ current: makeProject("proj-1") });
    const created = makeWorkspace("proj-1", "shared");
    const shared = { linked: ["node_modules"], copied: [".env"], skipped: [] };
    mockIpc.createWorkspace.mockResolvedValueOnce({ ...created, setupTerminalId: null, setupError: null, shared });

    const ws = await useWorkspaceStore.getState().create("proj-1", "/repo", "shared", "", created.branch, "main", "");

    expect(ws).toEqual(created);
    expect(useWorkspaceStore.getState().workspaces[0]).toEqual(created);
  });
});

describe("workspaceStore — pruneProject (C8)", () => {
  beforeEach(() => resetStore());

  it("removes the project's group and clears active when the pruned project was active", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [a],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a] },
    });

    useWorkspaceStore.getState().pruneProject("proj-1");

    const s = useWorkspaceStore.getState();
    expect(s.workspacesByProjectId["proj-1"]).toBeUndefined();
    expect(s.workspaces).toEqual([]);
    expect(s.activeId).toBeNull();
  });

  it("leaves the flat list + active intact when pruning a non-active project", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-2", "beta");
    useWorkspaceStore.setState({
      workspaces: [a],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a], "proj-2": [b] },
    });

    useWorkspaceStore.getState().pruneProject("proj-2");

    const s = useWorkspaceStore.getState();
    expect(s.workspacesByProjectId["proj-2"]).toBeUndefined();
    expect(s.workspacesByProjectId["proj-1"].map((w) => w.id)).toEqual([a.id]);
    expect(s.workspaces.map((w) => w.id)).toEqual([a.id]);
    expect(s.activeId).toBe(a.id);
  });

  it("drops git summaries for the pruned project's workspaces", () => {
    const a = makeWorkspace("proj-1", "alpha");
    const b = makeWorkspace("proj-2", "beta");
    useWorkspaceStore.setState({
      workspaces: [a],
      activeId: a.id,
      workspacesByProjectId: { "proj-1": [a], "proj-2": [b] },
      gitSummaryByWs: {
        [a.id]: { workspaceId: a.id, dirty: true, ahead: 0, behind: 0 },
        [b.id]: { workspaceId: b.id, dirty: false, ahead: 0, behind: 0 },
      },
    });

    useWorkspaceStore.getState().pruneProject("proj-1");

    const s = useWorkspaceStore.getState();
    expect(s.gitSummaryByWs[a.id]).toBeUndefined(); // pruned project's summary gone
    expect(s.gitSummaryByWs[b.id]).toBeDefined();   // other project's summary kept
  });
});

describe("workspaceStore — rememberActiveForProject", () => {
  beforeEach(() => resetStore());

  it("records and persists the per-project selection", () => {
    useWorkspaceStore.getState().rememberActiveForProject("proj-9", "ws-42");

    expect(useWorkspaceStore.getState().lastActiveByProject["proj-9"]).toBe(
      "ws-42",
    );
    const persisted = JSON.parse(
      localStorage.getItem("lastActiveWorkspacePerProject") || "{}",
    );
    expect(persisted["proj-9"]).toBe("ws-42");
  });
});

describe("workspaceStore — git summary cache", () => {
  beforeEach(() => resetStore());

  it("merges fetched summaries into gitSummaryByWs keyed by workspace id", async () => {
    mockIpc.workspacesGitSummary.mockResolvedValueOnce([
      { workspaceId: "w1", dirty: true, ahead: 2, behind: 0 },
      { workspaceId: "w2", dirty: false, ahead: 0, behind: 1 },
    ]);

    await useWorkspaceStore.getState().loadGitSummaries("proj-1");

    const map = useWorkspaceStore.getState().gitSummaryByWs;
    expect(map.w1).toEqual({ workspaceId: "w1", dirty: true, ahead: 2, behind: 0 });
    expect(map.w2.behind).toBe(1);
  });

  it("preserves summaries from other projects when merging", async () => {
    useWorkspaceStore.setState({
      gitSummaryByWs: { other: { workspaceId: "other", dirty: true, ahead: 0, behind: 0 } },
    });
    mockIpc.workspacesGitSummary.mockResolvedValueOnce([
      { workspaceId: "w1", dirty: false, ahead: 0, behind: 0 },
    ]);

    await useWorkspaceStore.getState().loadGitSummaries("proj-1");

    const map = useWorkspaceStore.getState().gitSummaryByWs;
    expect(map.other).toBeDefined();
    expect(map.w1).toBeDefined();
  });

  it("drops a workspace's summary on remove", async () => {
    const a = makeWorkspace("proj-1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [a],
      workspacesByProjectId: { "proj-1": [a] },
      gitSummaryByWs: { [a.id]: { workspaceId: a.id, dirty: true, ahead: 0, behind: 0 } },
    });
    mockIpc.deleteWorkspace.mockResolvedValueOnce(undefined);

    await useWorkspaceStore.getState().remove(a.id, "/repo", a.branch, a.worktreePath);

    expect(useWorkspaceStore.getState().gitSummaryByWs[a.id]).toBeUndefined();
  });
});

describe("workspaceStore — archive & rename", () => {
  beforeEach(() => resetStore());

  it("archive removes the workspace from the rail maps (like remove)", async () => {
    const a = makeWorkspace("p1", "alpha");
    const b = makeWorkspace("p1", "beta");
    useWorkspaceStore.setState({
      workspaces: [a, b],
      activeId: a.id,
      workspacesByProjectId: { p1: [a, b] },
    });
    mockIpc.archiveWorkspace.mockResolvedValueOnce(undefined);

    await useWorkspaceStore.getState().archive(a.id, "/repo", a.branch, a.worktreePath);

    const s = useWorkspaceStore.getState();
    expect(mockIpc.archiveWorkspace).toHaveBeenCalledWith(a.id, "/repo", a.branch, a.worktreePath);
    expect(s.workspacesByProjectId.p1.map((w) => w.id)).toEqual([b.id]);
    expect(s.workspaces.map((w) => w.id)).toEqual([b.id]);
    expect(s.activeId).toBeNull();
  });

  it.each(["archive", "remove"] as const)(
    "%s clears the peer's collision mark when it was the only other workspace",
    async (action) => {
      const { useCollisionStore } = await import("./collisionStore");
      const { collisionsByWorkspace } = await import("../lib/collisions");
      const a = makeWorkspace("p1", "alpha");
      const b = makeWorkspace("p1", "beta");
      useWorkspaceStore.setState({ workspaces: [a, b], workspacesByProjectId: { p1: [a, b] } });
      const mine = collisionsByWorkspace([
        {
          a: a.id, aName: a.name, b: b.id, bName: b.name, files: ["src/x.ts"], truncated: 0,
          conflictingFiles: [], conflictingTruncated: 0, severity: "overlap", confirmed: false,
        },
      ]);
      useCollisionStore.setState({ byWorkspace: mine, idsByProject: { p1: [a.id, b.id] } });
      mockIpc.archiveWorkspace.mockResolvedValueOnce(undefined);
      mockIpc.deleteWorkspace.mockResolvedValueOnce(undefined);

      await useWorkspaceStore.getState()[action](a.id, "/repo", a.branch, a.worktreePath);

      // The poll skips a project with one workspace left: the mark goes now.
      expect(useCollisionStore.getState().byWorkspace[b.id]).toBeUndefined();
      expect(useCollisionStore.getState().byWorkspace[a.id]).toBeUndefined();
      useCollisionStore.getState().reset();
    },
  );

  it("rename updates the name in both maps", async () => {
    const a = makeWorkspace("p1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [a],
      workspacesByProjectId: { p1: [a] },
    });
    mockIpc.renameWorkspace.mockResolvedValueOnce(undefined);

    await useWorkspaceStore.getState().rename(a.id, "renamed");

    const s = useWorkspaceStore.getState();
    expect(mockIpc.renameWorkspace).toHaveBeenCalledWith(a.id, "renamed");
    expect(s.workspaces[0].name).toBe("renamed");
    expect(s.workspacesByProjectId.p1[0].name).toBe("renamed");
  });
});

describe("workspaceStore — prByWs", () => {
  beforeEach(() => resetStore());

  it("maps open PRs onto workspaces by branch (and null when none)", async () => {
    const a = makeWorkspace("p1", "alpha");
    const b = makeWorkspace("p1", "beta");
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [a, b] } });
    mockIpc.openPrsForProject.mockResolvedValueOnce([
      { branch: a.branch, pr: { number: 1, title: "A", url: "u1", isDraft: false, state: "open" } },
    ]);

    await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");

    const map = useWorkspaceStore.getState().prByWs;
    expect(map[a.id]?.number).toBe(1);
    expect(map[b.id]).toBeNull();
    expect(mockIpc.openPrsForProject).toHaveBeenCalledWith("/repo/p1");
  });

  it("keeps the project's whole last read, the branches with no mission here included (#2155)", async () => {
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [] }, openPrsByProject: { other: [] } });
    const read = [{ branch: "ENG-42-sign-in", pr: { number: 42, title: "A", url: "u", isDraft: false, state: "open" } }];
    mockIpc.openPrsForProject.mockResolvedValueOnce(read);
    await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
    expect(useWorkspaceStore.getState().openPrsByProject).toEqual({ other: [], p1: read });
  });

  it("preserves prByWs entries from other projects", async () => {
    const a = makeWorkspace("p1", "alpha");
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [a] },
      prByWs: { other: { number: 9, title: "O", url: "uo", isDraft: false, state: "open" } },
    });
    mockIpc.openPrsForProject.mockResolvedValueOnce([]);

    await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");

    const map = useWorkspaceStore.getState().prByWs;
    expect(map.other).toBeDefined();
    expect(map[a.id]).toBeNull();
  });
});

describe("workspaceStore — mergedPrByWs (#963)", () => {
  beforeEach(() => resetStore());
  const merged = { number: 3, title: "M", url: "u3", isDraft: false, state: "merged" as const };

  it("loads the project's merged-and-clean missions with its PRs, and forgets ones no longer listed", async () => {
    const a = makeWorkspace("p1", "alpha");
    const b = makeWorkspace("p1", "beta");
    useWorkspaceStore.setState({
      workspacesByProjectId: { p1: [a, b] },
      mergedPrByWs: { [b.id]: merged, other: merged },
    });
    mockIpc.openPrsForProject.mockResolvedValueOnce([]);
    mockIpc.mergedWorkspaces.mockResolvedValueOnce([{ workspaceId: a.id, pr: merged, localFiles: [".env"] }]);

    await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");

    expect(mockIpc.mergedWorkspaces).toHaveBeenCalledWith("p1", "/repo/p1");
    const map = useWorkspaceStore.getState().mergedPrByWs;
    expect(map[a.id]?.number).toBe(3);
    expect(map[b.id]).toBeUndefined();
    expect(map.other).toBeDefined();
    expect(useWorkspaceStore.getState().localFilesByWs[a.id]).toEqual([".env"]);
  });

  it("rides the open-PR read: not again on a refresh, only once a PR left the open list", async () => {
    const a = makeWorkspace("p1", "alpha");
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [a] } });
    const open = { number: 9, title: "O", url: "u9", isDraft: false, state: "open" as const };
    mockIpc.mergedWorkspaces.mockResolvedValue([]);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      mockIpc.openPrsForProject.mockResolvedValue([{ branch: a.branch, pr: open }]);
      await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
      expect(mockIpc.mergedWorkspaces).toHaveBeenCalledTimes(1);
      now += 20_000; // a focus refresh past the throttle, PR still open
      await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
      expect(mockIpc.mergedWorkspaces).toHaveBeenCalledTimes(1);
      now += 20_000; // the PR left the open list
      mockIpc.openPrsForProject.mockResolvedValue([]);
      await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
      expect(mockIpc.mergedWorkspaces).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("tries a failed merged-PR read again later in the session, not on the next refresh", async () => {
    const a = makeWorkspace("p1", "alpha");
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [a] } });
    mockIpc.openPrsForProject.mockResolvedValue([]);
    mockIpc.mergedWorkspaces.mockRejectedValueOnce(new Error("gh"));
    let now = 2_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
      expect(mockIpc.mergedWorkspaces).toHaveBeenCalledTimes(1);
      now += 20_000; // the next refresh: too soon to ask again
      await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
      expect(mockIpc.mergedWorkspaces).toHaveBeenCalledTimes(1);
      now += 5 * 60_000; // later in the session
      mockIpc.mergedWorkspaces.mockResolvedValueOnce([]);
      await useWorkspaceStore.getState().loadProjectPrs("p1", "/repo/p1");
      expect(mockIpc.mergedWorkspaces).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("archive drops the mission's entry", async () => {
    const a = makeWorkspace("p1", "alpha");
    useWorkspaceStore.setState({ workspacesByProjectId: { p1: [a] }, mergedPrByWs: { [a.id]: merged } });
    mockIpc.archiveWorkspace.mockResolvedValueOnce(undefined);
    await useWorkspaceStore.getState().archive(a.id, "/repo", a.branch, a.worktreePath);
    expect(useWorkspaceStore.getState().mergedPrByWs[a.id]).toBeUndefined();
  });

  it("a failed read leaves the map as it was", async () => {
    useWorkspaceStore.setState({ mergedPrByWs: { x: merged } });
    mockIpc.mergedWorkspaces.mockRejectedValueOnce(new Error("gh"));
    await useWorkspaceStore.getState().loadMergedPrs("p1", "/repo/p1");
    expect(useWorkspaceStore.getState().mergedPrByWs.x).toBeDefined();
  });
});

describe("workspaceStore — updateCustomization", () => {
  beforeEach(() => {
    resetStore();
    const a = makeWorkspace("p1", "alpha");
    useWorkspaceStore.setState({
      workspaces: [a],
      workspacesByProjectId: { p1: [a] },
      activeId: a.id,
    });
  });

  it("updates the rail map (workspacesByProjectId), not just workspaces", async () => {
    mockIpc.updateWorkspaceCustomization.mockResolvedValueOnce(undefined);
    const wsId = useWorkspaceStore.getState().workspaces[0].id;

    await useWorkspaceStore
      .getState()
      .updateCustomization(wsId, "★", "verdigris");

    const fromMap = useWorkspaceStore.getState().workspacesByProjectId.p1[0];
    expect(fromMap.glyph).toBe("★");
    expect(fromMap.tint).toBe("verdigris");
  });
});
