/**
 * Unit tests for historyStore (cross-machine run history — Pro-real Part B / B1).
 *
 * 1. openSheet paints the local mirror, then refreshes from the cloud
 * 2. refresh replaces runs from the cloud pull
 * 3. refresh records an error (no throw) when the pull fails
 * 4. syncOnLaunch backfills + pulls, and stays silent on failure
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SyncedRun } from "../lib/ipc";

// ─── Mocks ────────────────────────────────────────────────────────────

const historyListMock = vi.fn<() => Promise<SyncedRun[]>>();
const historySyncPullMock = vi.fn<(opts?: { healDetails?: boolean }) => Promise<SyncedRun[]>>();
const historySyncPushAllMock = vi.fn<() => Promise<number>>();
const historyRunDetailMock = vi.fn();

vi.mock("../lib/ipc", () => ({
  ipc: {
    historyList: historyListMock,
    historySyncPull: historySyncPullMock,
    historySyncPushAll: historySyncPushAllMock,
    historyRunDetail: historyRunDetailMock,
  },
}));

const { useHistoryStore } = await import("./historyStore");
const { useSyncPrefsStore } = await import("./syncPrefsStore");

const mkRun = (id: string): SyncedRun => ({
  run_id: id,
  machine_id: "m",
  machine_name: "Mac",
  workspace_name: "ws",
  task: "t",
  status: "completed",
  cost_usd: 0,
  input_tokens: 0,
  output_tokens: 0,
  created_at: "2026-01-01T00:00:00Z",
  finished_at: null,
  stages: [],
});

beforeEach(() => {
  // These cases exercise an OPTED-IN user; the off path has its own block.
  useSyncPrefsStore.setState({ historySync: true, librarySync: false, loaded: true });
  useHistoryStore.setState({
    open: false,
    runs: [],
    loading: false,
    loaded: false,
    error: null,
    viewedRunId: null,
    detailByRun: {},
    detailLoading: null,
    detailError: null,
  });
  historyListMock.mockReset();
  historySyncPullMock.mockReset();
  historySyncPushAllMock.mockReset();
  historyRunDetailMock.mockReset();
});

describe("historyStore", () => {
  it("openSheet paints the local mirror, then refreshes from the cloud", async () => {
    historyListMock.mockResolvedValue([mkRun("local")]);
    historySyncPullMock.mockResolvedValue([mkRun("cloud1"), mkRun("cloud2")]);

    await useHistoryStore.getState().openSheet();

    const s = useHistoryStore.getState();
    expect(s.open).toBe(true);
    expect(historyListMock).toHaveBeenCalledOnce();
    expect(historySyncPullMock).toHaveBeenCalledOnce();
    expect(s.runs.map((r) => r.run_id)).toEqual(["cloud1", "cloud2"]);
    expect(s.loading).toBe(false);
  });

  it("refresh replaces runs from the cloud pull", async () => {
    historySyncPullMock.mockResolvedValue([mkRun("a")]);

    await useHistoryStore.getState().refresh();

    const s = useHistoryStore.getState();
    expect(s.runs).toHaveLength(1);
    expect(s.loaded).toBe(true);
    expect(s.error).toBeNull();
    // The sheet's refresh never heals run details (#1624).
    expect(historySyncPullMock).toHaveBeenCalledWith();
  });

  it("refresh records an error without throwing when the pull fails", async () => {
    historySyncPullMock.mockRejectedValue(new Error("offline"));

    await expect(useHistoryStore.getState().refresh()).resolves.toBeUndefined();

    const s = useHistoryStore.getState();
    expect(s.loading).toBe(false);
    expect(s.error).toContain("offline");
  });

  it("syncOnLaunch backfills then pulls", async () => {
    historySyncPushAllMock.mockResolvedValue(3);
    historySyncPullMock.mockResolvedValue([mkRun("x")]);

    await useHistoryStore.getState().syncOnLaunch();

    expect(historySyncPushAllMock).toHaveBeenCalledOnce();
    expect(historySyncPullMock).toHaveBeenCalledOnce();
    expect(useHistoryStore.getState().runs).toHaveLength(1);
  });

  it("the backfill's pull, after the push, is the one that heals run details (#1624)", async () => {
    const order: string[] = [];
    historySyncPushAllMock.mockImplementation(async () => {
      order.push("push");
      return 2;
    });
    historySyncPullMock.mockImplementation(async (opts) => {
      order.push(opts?.healDetails ? "pull+heal" : "pull");
      return [mkRun("x")];
    });

    await expect(useHistoryStore.getState().backfill()).resolves.toBe(2);

    expect(order).toEqual(["push", "pull+heal"]);
    expect(historySyncPullMock).toHaveBeenCalledWith({ healDetails: true });
  });

  it("a backfill whose push fails or is held makes no pull, so nothing is healed", async () => {
    // `commands::push_history` counts on it: a held push lists the details
    // that wait itself.
    historySyncPushAllMock.mockRejectedValue(new Error("A credential you saved couldn't be read, so your runs wait."));

    await expect(useHistoryStore.getState().backfill()).rejects.toThrow("couldn't be read");
    expect(historySyncPullMock).not.toHaveBeenCalled();
  });

  it("syncOnLaunch stays silent when not entitled / offline", async () => {
    historySyncPushAllMock.mockRejectedValue(new Error("upgrade required"));

    await expect(useHistoryStore.getState().syncOnLaunch()).resolves.toBeUndefined();
    expect(useHistoryStore.getState().runs).toHaveLength(0);
  });

  // ── B2: the drill-in detail ──

  it("openRun fetches the detail once and serves the cache after", async () => {
    historyRunDetailMock.mockResolvedValue({ run_id: "a", stages: [] });
    await useHistoryStore.getState().openRun("a");
    expect(useHistoryStore.getState().viewedRunId).toBe("a");
    expect(useHistoryStore.getState().detailByRun["a"]).toEqual({ run_id: "a", stages: [] });

    useHistoryStore.getState().closeRun();
    expect(useHistoryStore.getState().viewedRunId).toBeNull();

    await useHistoryStore.getState().openRun("a"); // cached — no second fetch
    expect(historyRunDetailMock).toHaveBeenCalledTimes(1);
  });

  it("openRun caches a server 'none' (pre-B2 run) as null — honest empty state", async () => {
    historyRunDetailMock.mockResolvedValue(null);
    await useHistoryStore.getState().openRun("old");
    expect(useHistoryStore.getState().detailByRun["old"]).toBeNull();
    await useHistoryStore.getState().openRun("old");
    expect(historyRunDetailMock).toHaveBeenCalledTimes(1); // the 'none' is cached too
  });

  it("openRun records a fetch failure WITHOUT caching it, so reopening retries", async () => {
    historyRunDetailMock.mockRejectedValue(new Error("offline"));
    await useHistoryStore.getState().openRun("b");
    expect(useHistoryStore.getState().detailError).toContain("offline");
    expect("b" in useHistoryStore.getState().detailByRun).toBe(false);

    historyRunDetailMock.mockResolvedValue({ run_id: "b", stages: [] });
    await useHistoryStore.getState().openRun("b"); // retry succeeds
    expect(useHistoryStore.getState().detailByRun["b"]).toBeTruthy();
    expect(useHistoryStore.getState().detailError).toBeNull();
  });
});

describe("historyStore with history sync turned off (the default)", () => {
  it("never calls the network — refresh, launch sync, and drill-in all short-circuit", async () => {
    useSyncPrefsStore.setState({ historySync: false });
    historySyncPullMock.mockClear();
    historySyncPushAllMock.mockClear();
    historyRunDetailMock.mockClear();
    await useHistoryStore.getState().refresh();
    await useHistoryStore.getState().syncOnLaunch();
    await useHistoryStore.getState().openRun("r1");
    expect(historySyncPullMock).not.toHaveBeenCalled();
    expect(historySyncPushAllMock).not.toHaveBeenCalled();
    expect(historyRunDetailMock).not.toHaveBeenCalled();
    expect(useHistoryStore.getState().loading).toBe(false);
    expect(useHistoryStore.getState().detailError).toBe("History sync is off.");
  });
});
