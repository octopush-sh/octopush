import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ProjectInfo } from "../lib/types";

function proj(id: string): ProjectInfo {
  return { id, name: id.toUpperCase(), path: `/repo/${id}`, jiraProjectKey: null, pinned: false, tint: null };
}

const mockIpc = {
  createProject: vi.fn(),
  closeProject: vi.fn<(id: string) => Promise<void>>(),
  reopenProject: vi.fn<(id: string) => Promise<void>>(),
  listRecentProjects: vi.fn<() => Promise<ProjectInfo[]>>(),
  listClosedProjects: vi.fn<() => Promise<ProjectInfo[]>>(),
  setProjectPinned: vi.fn<(id: string, pinned: boolean) => Promise<void>>(),
  setProjectOrder: vi.fn<(ids: string[]) => Promise<void>>(),
};

vi.mock("../lib/ipc", () => ({ ipc: mockIpc }));

const { useProjectStore, __resetProjectOrderInFlight } = await import("./projectStore");

function resetStore() {
  __resetProjectOrderInFlight();
  useProjectStore.setState({ current: null, recent: [], closed: [], loading: false, error: null });
  vi.clearAllMocks();
}

describe("projectStore — create", () => {
  beforeEach(() => resetStore());

  it("makes a sketch through the one create call, marked (#1950)", async () => {
    mockIpc.createProject.mockResolvedValueOnce({ ...proj("a"), sketch: true });
    await useProjectStore.getState().create("~/Octopush", "habit-tracker", "a habit tracker", null, true);
    expect(mockIpc.createProject).toHaveBeenCalledWith("~/Octopush", "habit-tracker", "a habit tracker", null, true);
    expect(useProjectStore.getState().current?.sketch).toBe(true);
  });

  it("a folder that can't be made is said in its own words, and nothing opens", async () => {
    mockIpc.createProject.mockRejectedValueOnce("other: Couldn't make the folder /Users/sample-person/Octopush/idea: No space left on device (os error 28)");
    await useProjectStore.getState().create("~/Octopush", "idea", "x", null, true);
    const s = useProjectStore.getState();
    expect(s.error).toBe("Couldn't make the folder /Users/sample-person/Octopush/idea: No space left on device (os error 28)");
    expect([s.current, s.loading]).toEqual([null, false]);
  });
});

describe("projectStore — closeProject", () => {
  beforeEach(() => resetStore());

  it("reloads recent + closed and clears current when the active project is closed (C2)", async () => {
    const a = proj("a");
    useProjectStore.setState({ current: a, recent: [a], closed: [] });
    mockIpc.closeProject.mockResolvedValueOnce(undefined);
    mockIpc.listRecentProjects.mockResolvedValueOnce([]);
    mockIpc.listClosedProjects.mockResolvedValueOnce([a]);

    await useProjectStore.getState().closeProject("a");

    const s = useProjectStore.getState();
    expect(mockIpc.closeProject).toHaveBeenCalledWith("a");
    expect(s.recent).toEqual([]);
    expect(s.closed.map((p) => p.id)).toEqual(["a"]);
    expect(s.current).toBeNull();
  });

  it("leaves current intact when a different (non-active) project is closed", async () => {
    const a = proj("a");
    const b = proj("b");
    useProjectStore.setState({ current: a, recent: [a, b], closed: [] });
    mockIpc.closeProject.mockResolvedValueOnce(undefined);
    mockIpc.listRecentProjects.mockResolvedValueOnce([a]);
    mockIpc.listClosedProjects.mockResolvedValueOnce([b]);

    await useProjectStore.getState().closeProject("b");

    expect(useProjectStore.getState().current?.id).toBe("a");
  });
});

describe("projectStore — reopenProject", () => {
  beforeEach(() => resetStore());

  it("reloads recent + closed after reopening", async () => {
    const a = proj("a");
    useProjectStore.setState({ current: null, recent: [], closed: [a] });
    mockIpc.reopenProject.mockResolvedValueOnce(undefined);
    mockIpc.listRecentProjects.mockResolvedValueOnce([a]);
    mockIpc.listClosedProjects.mockResolvedValueOnce([]);

    await useProjectStore.getState().reopenProject("a");

    const s = useProjectStore.getState();
    expect(mockIpc.reopenProject).toHaveBeenCalledWith("a");
    expect(s.recent.map((p) => p.id)).toEqual(["a"]);
    expect(s.closed).toEqual([]);
  });
});

describe("projectStore — pin & reorder", () => {
  beforeEach(() => resetStore());

  it("setPinned calls ipc and reloads recent", async () => {
    const a = proj("a");
    useProjectStore.setState({ recent: [a] });
    mockIpc.setProjectPinned.mockResolvedValueOnce(undefined);
    mockIpc.listRecentProjects.mockResolvedValueOnce([{ ...a, pinned: true }]);

    await useProjectStore.getState().setPinned("a", true);

    expect(mockIpc.setProjectPinned).toHaveBeenCalledWith("a", true);
    expect(useProjectStore.getState().recent[0].pinned).toBe(true);
  });

  it("setOrder shows the order at once, then stores it", async () => {
    const a = proj("a");
    const b = proj("b");
    useProjectStore.setState({ recent: [a, b] });
    mockIpc.setProjectOrder.mockResolvedValueOnce(undefined);

    const done = useProjectStore.getState().setOrder(["b", "a"]);
    expect(useProjectStore.getState().recent.map((p) => p.id)).toEqual(["b", "a"]);
    await done;

    expect(mockIpc.setProjectOrder).toHaveBeenCalledWith(["b", "a"]);
    expect(useProjectStore.getState().recent.map((p) => p.id)).toEqual(["b", "a"]);
  });

  it("setOrder keeps pinned projects first, as the backend lists them", async () => {
    const pinned = { ...proj("p"), pinned: true };
    useProjectStore.setState({ recent: [pinned, proj("a"), proj("b")] });
    mockIpc.setProjectOrder.mockResolvedValueOnce(undefined);
    await useProjectStore.getState().setOrder(["b", "a", "p"]);
    expect(useProjectStore.getState().recent.map((p) => p.id)).toEqual(["p", "b", "a"]);
  });

  it("a refused setOrder puts the old order back and rejects", async () => {
    useProjectStore.setState({ recent: [proj("a"), proj("b"), proj("c")] });
    mockIpc.setProjectOrder.mockRejectedValueOnce(new Error("other: locked"));

    await expect(useProjectStore.getState().setOrder(["c", "a", "b"])).rejects.toThrow("locked");

    expect(useProjectStore.getState().recent.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });

  it("a reload that read the old order while it was being written keeps the new one", async () => {
    const rows = [proj("a"), proj("b")];
    useProjectStore.setState({ recent: rows });
    let answer!: () => void;
    mockIpc.setProjectOrder.mockReturnValueOnce(new Promise<void>((r) => (answer = r)));
    mockIpc.listRecentProjects.mockResolvedValueOnce(rows);

    const done = useProjectStore.getState().setOrder(["b", "a"]);
    await useProjectStore.getState().loadRecent();
    expect(useProjectStore.getState().recent.map((p) => p.id)).toEqual(["b", "a"]);
    answer();
    await done;

    // A reload after it settled reads the truth.
    mockIpc.listRecentProjects.mockResolvedValueOnce([rows[1], rows[0]]);
    await useProjectStore.getState().loadRecent();
    expect(useProjectStore.getState().recent.map((p) => p.id)).toEqual(["b", "a"]);
  });
});

describe("projectStore — loadClosed", () => {
  beforeEach(() => resetStore());

  it("populates the closed list from ipc", async () => {
    const a = proj("a");
    mockIpc.listClosedProjects.mockResolvedValueOnce([a]);
    await useProjectStore.getState().loadClosed();
    expect(useProjectStore.getState().closed.map((p) => p.id)).toEqual(["a"]);
  });
});
