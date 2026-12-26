/** syncPrefsStore — cloud sync opt-ins default OFF, and stay off on any failure. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const getSyncPrefs = vi.fn();
const setSyncPref = vi.fn();
const getSyncStatus = vi.fn();
const getSyncSummary = vi.fn();
vi.mock("../lib/ipc", () => ({
  ipc: {
    getSyncPrefs: (...a: unknown[]) => getSyncPrefs(...a),
    setSyncPref: (...a: unknown[]) => setSyncPref(...a),
    getSyncStatus: (...a: unknown[]) => getSyncStatus(...a),
    getSyncSummary: (...a: unknown[]) => getSyncSummary(...a),
  },
}));

const { useSyncPrefsStore } = await import("./syncPrefsStore");

beforeEach(() => {
  useSyncPrefsStore.setState({
    historySync: false,
    librarySync: false,
    loaded: false,
    saving: null,
    error: null,
    justEnabled: {},
  });
  getSyncPrefs.mockReset();
  setSyncPref.mockReset();
});

describe("syncPrefsStore", () => {
  it("starts with both syncs off", () => {
    const s = useSyncPrefsStore.getState();
    expect(s.historySync).toBe(false);
    expect(s.librarySync).toBe(false);
  });

  it("an unreadable pref loads as off", async () => {
    useSyncPrefsStore.setState({ historySync: true });
    getSyncPrefs.mockRejectedValue(new Error("boom"));
    await useSyncPrefsStore.getState().load();
    expect(useSyncPrefsStore.getState().historySync).toBe(false);
    expect(useSyncPrefsStore.getState().loaded).toBe(true);
  });

  it("setPref persists and mirrors the backend's answer", async () => {
    setSyncPref.mockResolvedValue({ historySync: false, librarySync: true });
    expect(await useSyncPrefsStore.getState().setPref("library", true)).toBe(true);
    expect(setSyncPref).toHaveBeenCalledWith("library", true);
    expect(useSyncPrefsStore.getState().librarySync).toBe(true);
  });

  it("a refused turn-on (e.g. not Pro) leaves it off and records the error", async () => {
    setSyncPref.mockRejectedValue("UpgradeRequired");
    expect(await useSyncPrefsStore.getState().setPref("history", true)).toBe(false);
    expect(useSyncPrefsStore.getState().historySync).toBe(false);
    expect(useSyncPrefsStore.getState().error).toContain("UpgradeRequired");
  });

  it("a load that resolves after a write never overwrites the written value", async () => {
    let resolveLoad: (v: unknown) => void = () => {};
    getSyncPrefs.mockReturnValue(new Promise((r) => (resolveLoad = r)));
    setSyncPref.mockResolvedValue({ historySync: true, librarySync: false });
    const loading = useSyncPrefsStore.getState().load();
    await useSyncPrefsStore.getState().setPref("history", true);
    resolveLoad({ historySync: false, librarySync: false }); // stale answer
    await loading;
    expect(useSyncPrefsStore.getState().historySync).toBe(true);
  });

  it("load is skipped while a write is in flight", async () => {
    useSyncPrefsStore.setState({ saving: "history" });
    await useSyncPrefsStore.getState().load();
    expect(getSyncPrefs).not.toHaveBeenCalled();
  });

  it("marks a kind just enabled exactly once (drives the first-backfill toast)", async () => {
    setSyncPref.mockResolvedValue({ historySync: true, librarySync: false });
    await useSyncPrefsStore.getState().setPref("history", true);
    expect(useSyncPrefsStore.getState().consumeJustEnabled("history")).toBe(true);
    expect(useSyncPrefsStore.getState().consumeJustEnabled("history")).toBe(false);
    expect(useSyncPrefsStore.getState().consumeJustEnabled("library")).toBe(false);
  });

  it("loads the last sync attempt, and treats an unreadable one as none", async () => {
    const attempt = { at: "2026-11-09T14:02:00Z", outcome: "sent", count: 3 };
    getSyncStatus.mockResolvedValueOnce({ history: attempt, library: null });
    await useSyncPrefsStore.getState().loadStatus();
    expect(useSyncPrefsStore.getState().status).toEqual({
      history: attempt,
      library: null,
      libraryRejected: [],
      historyRefused: [],
      historyDetailRefused: [],
      historyWithheld: [],
      historyHeldDetails: [],
      historyRunsHeld: false,
      historyRunCap: null,
    });
    getSyncStatus.mockRejectedValueOnce(new Error("boom"));
    await useSyncPrefsStore.getState().loadStatus();
    expect(useSyncPrefsStore.getState().status).toEqual({
      history: null,
      library: null,
      libraryRejected: [],
      historyRefused: [],
      historyDetailRefused: [],
      historyWithheld: [],
      historyHeldDetails: [],
      historyRunsHeld: false,
      historyRunCap: null,
    });
  });

  it("keeps refused runs and refused details in their own lists (#1624)", async () => {
    const run = { kind: "run", id: "run-1", reason: "run_cap" };
    const detail = { kind: "detail", id: "run-2", reason: "unknown_run" };
    getSyncStatus.mockResolvedValueOnce({
      history: null,
      library: null,
      historyRefused: [run],
      historyDetailRefused: [detail],
      historyRunCap: 10000,
    });
    await useSyncPrefsStore.getState().loadStatus();
    const { status } = useSyncPrefsStore.getState();
    expect(status.historyRefused).toEqual([run]);
    expect(status.historyDetailRefused).toEqual([detail]);
    expect(status.historyRunCap).toBe(10000);
    // An unreadable list reads as none.
    getSyncStatus.mockResolvedValueOnce({ history: null, library: null, historyDetailRefused: "x" });
    await useSyncPrefsStore.getState().loadStatus();
    expect(useSyncPrefsStore.getState().status.historyDetailRefused).toEqual([]);
  });

  it("a slower, older status load never overwrites a newer one", async () => {
    const older = { at: "2026-11-09T14:01:00Z", outcome: "sent", count: 1 };
    const newer = { at: "2026-11-09T14:02:00Z", outcome: "sent", count: 3 };
    let release: (v: unknown) => void = () => {};
    getSyncStatus
      .mockReturnValueOnce(new Promise((r) => (release = r)))
      .mockResolvedValueOnce({ history: newer, library: null });
    const first = useSyncPrefsStore.getState().loadStatus();
    await useSyncPrefsStore.getState().loadStatus();
    release({ history: older, library: null });
    await first;
    expect(useSyncPrefsStore.getState().status.history).toEqual(newer);
  });
});

describe("syncPrefsStore — what the account holds (#1633)", () => {
  const held = (runs: number) => ({
    runs: { count: runs, details: runs, lastUpdatedAt: "2026-12-12T09:15:00.000Z" },
    library: { count: 2, lastUpdatedAt: null },
  });

  beforeEach(() => {
    useSyncPrefsStore.getState().closeSummary();
    useSyncPrefsStore.setState({ historySync: true, librarySync: false });
    getSyncSummary.mockReset();
  });

  it("with both syncs off, never reads it, even with the pane open", async () => {
    useSyncPrefsStore.setState({ historySync: false, librarySync: false });
    getSyncSummary.mockResolvedValue(held(3));
    await useSyncPrefsStore.getState().openSummary();
    await useSyncPrefsStore.getState().loadSummary();
    expect(getSyncSummary).not.toHaveBeenCalled();
    expect(useSyncPrefsStore.getState().summary).toBeNull();
  });

  it("either sync on is enough", async () => {
    getSyncSummary.mockResolvedValue(held(3));
    for (const [historySync, librarySync] of [
      [true, false],
      [false, true],
    ]) {
      useSyncPrefsStore.getState().closeSummary();
      useSyncPrefsStore.setState({ historySync, librarySync });
      await useSyncPrefsStore.getState().openSummary();
      expect(useSyncPrefsStore.getState().summary).toEqual(held(3));
    }
    expect(getSyncSummary).toHaveBeenCalledTimes(2);
  });

  it("turning the last sync off clears it and drops a read in flight", async () => {
    getSyncSummary.mockResolvedValueOnce(held(3));
    await useSyncPrefsStore.getState().openSummary();
    expect(useSyncPrefsStore.getState().summary).toEqual(held(3));
    let release: (v: unknown) => void = () => {};
    getSyncSummary.mockReturnValueOnce(new Promise((r) => (release = r)));
    const late = useSyncPrefsStore.getState().loadSummary();
    setSyncPref.mockResolvedValue({ historySync: false, librarySync: false });
    await useSyncPrefsStore.getState().setPref("history", false);
    await useSyncPrefsStore.getState().loadSummary(); // what a backfill's end calls
    release(held(4));
    await late;
    expect(useSyncPrefsStore.getState().summary).toBeNull();
    expect(getSyncSummary).toHaveBeenCalledTimes(2);
  });

  it("reads it when the pane opens, and forgets it when it closes", async () => {
    getSyncSummary.mockResolvedValue(held(3));
    await useSyncPrefsStore.getState().openSummary();
    expect(getSyncSummary).toHaveBeenCalledOnce();
    expect(useSyncPrefsStore.getState().summary).toEqual(held(3));
    useSyncPrefsStore.getState().closeSummary();
    expect(useSyncPrefsStore.getState().summary).toBeNull();
  });

  it("never reads while the pane is closed, so nothing polls", async () => {
    await useSyncPrefsStore.getState().loadSummary();
    expect(getSyncSummary).not.toHaveBeenCalled();
    expect(useSyncPrefsStore.getState().summary).toBeNull();
  });

  it("reads again after a sync while open", async () => {
    getSyncSummary.mockResolvedValueOnce(held(3)).mockResolvedValueOnce(held(4));
    await useSyncPrefsStore.getState().openSummary();
    await useSyncPrefsStore.getState().loadSummary();
    expect(getSyncSummary).toHaveBeenCalledTimes(2);
    expect(useSyncPrefsStore.getState().summary).toEqual(held(4));
  });

  it("an error or no answer (signed out, an older service) shows nothing", async () => {
    getSyncSummary.mockResolvedValueOnce(held(3)).mockRejectedValueOnce(new Error("boom"));
    await useSyncPrefsStore.getState().openSummary();
    await useSyncPrefsStore.getState().loadSummary();
    expect(useSyncPrefsStore.getState().summary).toBeNull();
    getSyncSummary.mockResolvedValueOnce(null);
    await useSyncPrefsStore.getState().loadSummary();
    expect(useSyncPrefsStore.getState().summary).toBeNull();
  });

  it("an answer that lands after the pane closed, or behind a newer one, is dropped", async () => {
    let release: (v: unknown) => void = () => {};
    getSyncSummary.mockReturnValueOnce(new Promise((r) => (release = r)));
    const first = useSyncPrefsStore.getState().openSummary();
    useSyncPrefsStore.getState().closeSummary();
    release(held(3));
    await first;
    expect(useSyncPrefsStore.getState().summary).toBeNull();

    getSyncSummary
      .mockReturnValueOnce(new Promise((r) => (release = r)))
      .mockResolvedValueOnce(held(5));
    const older = useSyncPrefsStore.getState().openSummary();
    await useSyncPrefsStore.getState().loadSummary();
    release(held(3));
    await older;
    expect(useSyncPrefsStore.getState().summary).toEqual(held(5));
  });
});
