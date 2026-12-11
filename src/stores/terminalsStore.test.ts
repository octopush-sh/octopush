/**
 * Tests for terminalsStore.
 *
 * Invariants under test:
 * 1. loadTerminals populates state and sets activeId to the first terminal.
 * 2. createTerminal appends to the end and becomes active.
 * 3. renameTerminal applies an optimistic update that reverts on failure.
 * 4. deleteTerminal from the active position reassigns active to the neighbor.
 * 5. Cross-workspace isolation — two workspaces never share state.
 * 6. Empty selectors return stable references (no infinite re-render trap).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TerminalRecord } from "../lib/types";

// ─── Mocks ────────────────────────────────────────────────────────

let nextId = 0;
function makeRecord(
  workspaceId: string,
  label: string,
  position: number,
): TerminalRecord {
  return {
    id: `term-${++nextId}`,
    workspaceId,
    label,
    position,
    createdAt: Date.now(),
  };
}

import type { PtySession } from "../lib/types";

const mockIpc = {
  listTerminals: vi.fn<(workspaceId: string) => Promise<TerminalRecord[]>>(),
  createTerminal: vi.fn<
    (workspaceId: string, label: string) => Promise<TerminalRecord>
  >(),
  renameTerminal: vi.fn<(id: string, label: string) => Promise<void>>(),
  reorderTerminals: vi.fn<(workspaceId: string, ids: string[]) => Promise<void>>(),
  deleteTerminal: vi.fn<(id: string) => Promise<void>>(),
  listPtySessions: vi.fn<() => Promise<PtySession[]>>(),
};

vi.mock("../lib/ipc", () => ({
  ipc: mockIpc,
}));

// The store surfaces delete failures via toast; stub the toast API so the
// test doesn't pull the Tauri event layer in.
const mockPushToast = vi.fn();
vi.mock("../components/Toasts", () => ({
  pushToast: (t: unknown) => mockPushToast(t),
}));

// Whether a dialog owns the screen, for Talk's seat toggle.
let modalOpen = false;
vi.mock("../components/ModalShell", () => ({ isModalOpen: () => modalOpen }));

const { useTerminalsStore, runBuildEndedAt, sessionAgent } = await import("./terminalsStore");
const { useAttentionStore } = await import("./attentionStore");
const { useTerminalLayoutStore } = await import("./terminalLayoutStore");

// ─── Helpers ──────────────────────────────────────────────────────

function resetStore() {
  useTerminalsStore.setState({ terminalsByWs: {}, activeByWs: {}, setupByTerminal: {} });
  useTerminalLayoutStore.setState({
    runByWs: {},
    mruByWs: {},
    talkByWs: {},
    talkFocusedByWs: {},
    pickPaneByWs: {},
    resizing: false,
  });
  modalOpen = false;
  localStorage.removeItem("octopush.setupTerminals");
  nextId = 0;
  vi.clearAllMocks();
  // Default: daemon has no live sessions (cold start).
  mockIpc.listPtySessions.mockResolvedValue([]);
}

// ─── Tests ────────────────────────────────────────────────────────

describe("terminalsStore — setup runs", () => {
  beforeEach(() => resetStore());

  it("announces a failure of a run it saw start, with a way to the terminal", async () => {
    const { NAVIGATE_EVENT } = await import("../lib/tour/surfaces");
    const s = useTerminalsStore.getState();
    s.trackSetup("ws-s", "t-setup");
    expect(useTerminalsStore.getState().activeByWs["ws-s"]).toBe("t-setup");
    s.reportSetupExit("ws-s", "t-setup", 1);
    expect(useTerminalsStore.getState().setupByTerminal["t-setup"]).toEqual({
      workspaceId: "ws-s",
      status: "failed",
      exitCode: 1,
    });
    expect(mockPushToast).toHaveBeenCalledTimes(1);
    const toast = mockPushToast.mock.calls[0][0] as { title: string; action: { label: string; onClick: () => void } };
    expect(toast.title).toBe("Setup failed");
    expect(toast.action.label).toBe("Open the setup terminal");
    const seen: unknown[] = [];
    const onNav = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener(NAVIGATE_EVENT, onNav);
    toast.action.onClick();
    window.removeEventListener(NAVIGATE_EVENT, onNav);
    expect(seen).toEqual([{ kind: "terminal", workspaceId: "ws-s", terminalId: "t-setup" }]);
  });

  it("stays quiet on success and on a replayed marker after a restart", () => {
    const s = useTerminalsStore.getState();
    s.trackSetup("ws-s", "t-ok");
    s.reportSetupExit("ws-s", "t-ok", 0);
    expect(useTerminalsStore.getState().setupByTerminal["t-ok"].status).toBe("ok");
    // A setup terminal from before a restart (live state lost, the record
    // kept): restored silently.
    s.trackSetup("ws-s", "t-old");
    useTerminalsStore.setState({ setupByTerminal: {} });
    s.reportSetupExit("ws-s", "t-old", 3);
    expect(useTerminalsStore.getState().setupByTerminal["t-old"].status).toBe("failed");
    // Seen again (a remount replays it): no second announcement.
    s.reportSetupExit("ws-s", "t-old", 3);
    expect(mockPushToast).not.toHaveBeenCalled();
  });

  it("ignores the marker in a terminal that never ran a setup script", () => {
    const s = useTerminalsStore.getState();
    s.reportSetupExit("ws-s", "t-plain", 1);
    expect(useTerminalsStore.getState().setupByTerminal["t-plain"]).toBeUndefined();
    expect(mockPushToast).not.toHaveBeenCalled();
  });

  it("forgets a setup terminal once it is closed", async () => {
    const s = useTerminalsStore.getState();
    s.trackSetup("ws-s", "t-gone");
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await s.deleteTerminal("ws-s", "t-gone");
    s.reportSetupExit("ws-s", "t-gone", 1);
    expect(useTerminalsStore.getState().setupByTerminal["t-gone"]).toBeUndefined();
  });
});

describe("terminalsStore — loadTerminals", () => {
  beforeEach(() => resetStore());

  it("populates state and sets active to first terminal", async () => {
    const ws = "ws-load";
    mockIpc.listTerminals.mockResolvedValueOnce([
      makeRecord(ws, "Main", 0),
      makeRecord(ws, "Terminal 2", 1),
    ]);
    // Daemon has no live sessions (cold start).
    mockIpc.listPtySessions.mockResolvedValueOnce([]);

    await useTerminalsStore.getState().loadTerminals(ws);

    const terminals = useTerminalsStore.getState().getTerminals(ws);
    expect(terminals).toHaveLength(2);
    expect(terminals[0].label).toBe("Main");
    expect(terminals[1].label).toBe("Terminal 2");
    expect(terminals.every((t) => t.running === false)).toBe(true);
    expect(terminals.every((t) => t.restored === false)).toBe(true);

    const active = useTerminalsStore.getState().getActiveId(ws);
    expect(active).toBe(terminals[0].id);
  });

  it("marks running=true and restored=true when daemon has a live session", async () => {
    const ws = "ws-reattach";
    const rec0 = makeRecord(ws, "Main", 0);
    const rec1 = makeRecord(ws, "Secondary", 1);
    mockIpc.listTerminals.mockResolvedValueOnce([rec0, rec1]);
    // Daemon reports rec0 as alive (e.g. survived Octopush restart).
    mockIpc.listPtySessions.mockResolvedValueOnce([
      { id: rec0.id, running: true, startedAt: Date.now() },
    ]);

    await useTerminalsStore.getState().loadTerminals(ws);

    const terminals = useTerminalsStore.getState().getTerminals(ws);
    expect(terminals).toHaveLength(2);

    const t0 = terminals.find((t) => t.id === rec0.id)!;
    expect(t0.running).toBe(true);
    expect(t0.restored).toBe(true);

    const t1 = terminals.find((t) => t.id === rec1.id)!;
    expect(t1.running).toBe(false);
    expect(t1.restored).toBe(false);
  });

  it("a setup terminal spawned this session is running but not restored", async () => {
    const ws = "ws-setup-new";
    const rec = makeRecord(ws, "setup", 0);
    useTerminalsStore.getState().trackSetup(ws, rec.id);
    mockIpc.listTerminals.mockResolvedValueOnce([rec]);
    mockIpc.listPtySessions.mockResolvedValueOnce([
      { id: rec.id, running: true, startedAt: Date.now() },
    ]);

    await useTerminalsStore.getState().loadTerminals(ws);

    const [t] = useTerminalsStore.getState().getTerminals(ws);
    expect(t.running).toBe(true);
    expect(t.restored).toBe(false);
  });

  it("does not overwrite an already-selected active id on reload", async () => {
    const ws = "ws-reload";
    const records = [makeRecord(ws, "Main", 0), makeRecord(ws, "Secondary", 1)];
    mockIpc.listTerminals.mockResolvedValueOnce(records);
    mockIpc.listPtySessions.mockResolvedValueOnce([]);
    await useTerminalsStore.getState().loadTerminals(ws);

    // User switched to second terminal
    useTerminalsStore.getState().setActive(ws, records[1].id);

    // Reload (e.g., workspace re-focus)
    mockIpc.listTerminals.mockResolvedValueOnce(records);
    mockIpc.listPtySessions.mockResolvedValueOnce([]);
    await useTerminalsStore.getState().loadTerminals(ws);

    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(records[1].id);
  });

  it("sets active to null when workspace has no terminals", async () => {
    const ws = "ws-empty";
    mockIpc.listTerminals.mockResolvedValueOnce([]);
    mockIpc.listPtySessions.mockResolvedValueOnce([]);

    await useTerminalsStore.getState().loadTerminals(ws);

    expect(useTerminalsStore.getState().getTerminals(ws)).toHaveLength(0);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBeNull();
  });
});

describe("terminalsStore — createTerminal", () => {
  beforeEach(() => resetStore());

  it("first terminal gets label Main", async () => {
    const ws = "ws-create-first";
    const rec = makeRecord(ws, "Main", 0);
    mockIpc.createTerminal.mockResolvedValueOnce(rec);

    const t = await useTerminalsStore.getState().createTerminal(ws);
    expect(mockIpc.createTerminal).toHaveBeenCalledWith(ws, "Main");
    expect(t.label).toBe("Main");
  });

  it("subsequent terminals get numbered label", async () => {
    const ws = "ws-create-nth";
    // Pre-populate with one terminal
    const existing = makeRecord(ws, "Main", 0);
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [{ id: existing.id, label: existing.label, position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null }],
      },
      activeByWs: { [ws]: existing.id },
    });

    const rec2 = makeRecord(ws, "Terminal 2", 1);
    mockIpc.createTerminal.mockResolvedValueOnce(rec2);

    await useTerminalsStore.getState().createTerminal(ws);
    expect(mockIpc.createTerminal).toHaveBeenCalledWith(ws, "Terminal 2");
  });

  it("appends to the end and sets as active", async () => {
    const ws = "ws-create-append";
    const rec = makeRecord(ws, "Main", 0);
    mockIpc.createTerminal.mockResolvedValueOnce(rec);

    const t = await useTerminalsStore.getState().createTerminal(ws);

    const terminals = useTerminalsStore.getState().getTerminals(ws);
    expect(terminals).toHaveLength(1);
    expect(terminals[0].id).toBe(t.id);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(t.id);
  });

  it("respects explicit label override", async () => {
    const ws = "ws-create-label";
    const rec = makeRecord(ws, "Build", 0);
    mockIpc.createTerminal.mockResolvedValueOnce(rec);

    await useTerminalsStore.getState().createTerminal(ws, "Build");
    expect(mockIpc.createTerminal).toHaveBeenCalledWith(ws, "Build");
  });
});

describe("terminalsStore — renameTerminal", () => {
  beforeEach(() => resetStore());

  it("applies optimistic update immediately", async () => {
    const ws = "ws-rename";
    let resolveRename!: () => void;
    mockIpc.renameTerminal.mockReturnValueOnce(
      new Promise<void>((res) => {
        resolveRename = res;
      }),
    );

    const rec = makeRecord(ws, "Old", 0);
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [{ id: rec.id, label: "Old", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null }],
      },
      activeByWs: { [ws]: rec.id },
    });

    const promise = useTerminalsStore.getState().renameTerminal(ws, rec.id, "New");

    // Optimistic: label should already be updated before IPC resolves
    expect(useTerminalsStore.getState().getTerminals(ws)[0].label).toBe("New");

    resolveRename();
    await promise;
    expect(useTerminalsStore.getState().getTerminals(ws)[0].label).toBe("New");
  });

  it("reverts on IPC failure", async () => {
    const ws = "ws-rename-revert";
    mockIpc.renameTerminal.mockRejectedValueOnce(new Error("network error"));

    const rec = makeRecord(ws, "Original", 0);
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [{ id: rec.id, label: "Original", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null }],
      },
      activeByWs: { [ws]: rec.id },
    });

    await expect(
      useTerminalsStore.getState().renameTerminal(ws, rec.id, "Changed"),
    ).rejects.toThrow("network error");

    // Should have reverted back to "Original"
    expect(useTerminalsStore.getState().getTerminals(ws)[0].label).toBe("Original");
  });
});

describe("terminalsStore — reorderTerminals", () => {
  beforeEach(() => resetStore());

  const ws = "ws-order";
  const seedOrder = (ids: string[]) =>
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: ids.map((id, position) => ({
          id,
          label: id,
          position,
          running: true,
          busy: false,
          restored: false,
          role: "shell" as const,
          command: null,
        })),
      },
    });
  const order = () => useTerminalsStore.getState().getTerminals(ws).map((t) => t.id);

  it("puts the sessions in the new order at once, renumbered, and saves it", async () => {
    seedOrder(["a", "b", "c"]);
    mockIpc.reorderTerminals.mockResolvedValueOnce(undefined);
    const done = useTerminalsStore.getState().reorderTerminals(ws, ["c", "a", "b"]);
    expect(order()).toEqual(["c", "a", "b"]);
    expect(useTerminalsStore.getState().getTerminals(ws).map((t) => t.position)).toEqual([0, 1, 2]);
    await done;
    expect(mockIpc.reorderTerminals).toHaveBeenCalledWith(ws, ["c", "a", "b"]);
    expect(order()).toEqual(["c", "a", "b"]);
  });

  it("puts the old order back and says so when the save fails", async () => {
    seedOrder(["a", "b", "c"]);
    mockIpc.reorderTerminals.mockRejectedValueOnce(new Error("db locked"));
    await useTerminalsStore.getState().reorderTerminals(ws, ["b", "a", "c"]);
    expect(order()).toEqual(["a", "b", "c"]);
    expect(mockPushToast).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Couldn't reorder sessions" }),
    );
  });

  it("puts the old order back after a failed save even when a busy tick changed the list", async () => {
    seedOrder(["a", "b", "c"]);
    let fail!: (e: Error) => void;
    mockIpc.reorderTerminals.mockReturnValueOnce(new Promise<void>((_, reject) => (fail = reject)));
    const done = useTerminalsStore.getState().reorderTerminals(ws, ["c", "a", "b"]);
    useTerminalsStore.setState((s) => ({
      terminalsByWs: { [ws]: s.terminalsByWs[ws].map((t) => (t.id === "a" ? { ...t, busy: true } : t)) },
    }));
    fail(new Error("db locked"));
    await done;
    expect(order()).toEqual(["a", "b", "c"]);
    expect(useTerminalsStore.getState().getTerminals(ws).map((t) => t.position)).toEqual([0, 1, 2]);
    // The live change survives the rollback.
    expect(useTerminalsStore.getState().getTerminals(ws)[0].busy).toBe(true);
  });

  it("leaves a newer order alone when an older save fails", async () => {
    seedOrder(["a", "b", "c"]);
    let fail!: (e: Error) => void;
    mockIpc.reorderTerminals.mockReturnValueOnce(new Promise<void>((_, reject) => (fail = reject)));
    mockIpc.reorderTerminals.mockResolvedValueOnce(undefined);
    const first = useTerminalsStore.getState().reorderTerminals(ws, ["c", "a", "b"]);
    await useTerminalsStore.getState().reorderTerminals(ws, ["b", "c", "a"]);
    fail(new Error("db locked"));
    await first;
    expect(order()).toEqual(["b", "c", "a"]);
  });

  it("saves nothing when the order doesn't change", async () => {
    seedOrder(["a", "b"]);
    await useTerminalsStore.getState().reorderTerminals(ws, ["a", "b"]);
    expect(mockIpc.reorderTerminals).not.toHaveBeenCalled();
  });

  it("ignores unknown ids and keeps sessions left out after the listed ones", async () => {
    seedOrder(["a", "b", "c", "d"]);
    mockIpc.reorderTerminals.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().reorderTerminals(ws, ["c", "gone", "a", "c"]);
    expect(order()).toEqual(["c", "a", "b", "d"]);
    expect(mockIpc.reorderTerminals).toHaveBeenCalledWith(ws, ["c", "a", "b", "d"]);
  });

  it("leaves the panes as they are", async () => {
    seedOrder(["a", "b", "c"]);
    useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, slots: ["b", "c"], focused: 1, ratios: [0.5, 0.5] }));
    mockIpc.reorderTerminals.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().reorderTerminals(ws, ["c", "b", "a"]);
    expect(useTerminalLayoutStore.getState().getRun(ws).slots).toEqual(["b", "c"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("c");
  });
});

describe("moveSession", () => {
  it("moves a session to where the one it is dropped on stands", async () => {
    const { moveSession } = await import("./terminalsStore");
    expect(moveSession(["a", "b", "c", "d"], "a", "c")).toEqual(["b", "c", "a", "d"]);
    expect(moveSession(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
    expect(moveSession(["a", "b"], "a", "a")).toEqual(["a", "b"]);
    expect(moveSession(["a", "b"], "a", "zz")).toEqual(["a", "b"]);
  });
});

describe("terminalsStore — deleteTerminal", () => {
  beforeEach(() => resetStore());

  it("setBusy toggles the busy flag and markRunning(false) clears it", () => {
    const ws = "ws-busy";
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [{ id: "t1", label: "Main", position: 0, running: true, busy: false, restored: false, role: "shell" as const, command: null }],
      },
      activeByWs: { [ws]: "t1" },
    });

    useTerminalsStore.getState().setBusy(ws, "t1", true);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].busy).toBe(true);

    // A dead session can't be busy — stopping the PTY clears it.
    useTerminalsStore.getState().markRunning(ws, "t1", false);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].busy).toBe(false);
  });

  it("removes terminal from list", async () => {
    const ws = "ws-delete";
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);

    const rec = makeRecord(ws, "Main", 0);
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [{ id: rec.id, label: "Main", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null }],
      },
      activeByWs: { [ws]: rec.id },
    });

    await useTerminalsStore.getState().deleteTerminal(ws, rec.id);

    expect(useTerminalsStore.getState().getTerminals(ws)).toHaveLength(0);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBeNull();
  });

  it("deleting active terminal selects the next neighbor", async () => {
    const ws = "ws-delete-active";
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);

    const a = { id: "t-a", label: "A", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    const b = { id: "t-b", label: "B", position: 1, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    const c = { id: "t-c", label: "C", position: 2, running: false, busy: false, restored: false, role: "shell" as const, command: null };

    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [a, b, c] },
      activeByWs: { [ws]: b.id }, // active is B (index 1)
    });

    await useTerminalsStore.getState().deleteTerminal(ws, b.id);

    const remaining = useTerminalsStore.getState().getTerminals(ws);
    expect(remaining).toHaveLength(2);
    // Next neighbor (index 1 after removal) is C
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(c.id);
  });

  it("deleting active last terminal falls back to the previous one", async () => {
    const ws = "ws-delete-last";
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);

    const a = { id: "t-a2", label: "A", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    const b = { id: "t-b2", label: "B", position: 1, running: false, busy: false, restored: false, role: "shell" as const, command: null };

    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [a, b] },
      activeByWs: { [ws]: b.id }, // active is the last one
    });

    await useTerminalsStore.getState().deleteTerminal(ws, b.id);

    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(a.id);
  });

  it("deleting non-active terminal preserves active", async () => {
    const ws = "ws-delete-nonactive";
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);

    const a = { id: "t-na-a", label: "A", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    const b = { id: "t-na-b", label: "B", position: 1, running: false, busy: false, restored: false, role: "shell" as const, command: null };

    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [a, b] },
      activeByWs: { [ws]: a.id }, // A is active, deleting B
    });

    await useTerminalsStore.getState().deleteTerminal(ws, b.id);

    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(a.id);
  });

  it("IPC failure leaves the terminal in the store and surfaces a toast", async () => {
    const ws = "ws-delete-fail";
    mockIpc.deleteTerminal.mockRejectedValueOnce(new Error("daemon unreachable"));

    const t = { id: "t-fail", label: "Main", position: 0, running: true, busy: false, restored: false, role: "shell" as const, command: null };
    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [t] },
      activeByWs: { [ws]: t.id },
    });

    await useTerminalsStore.getState().deleteTerminal(ws, t.id);

    // State untouched: the terminal is still there and still active.
    expect(useTerminalsStore.getState().getTerminals(ws)).toHaveLength(1);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].id).toBe(t.id);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(t.id);

    expect(mockPushToast).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Couldn't close terminal" }),
    );
  });
});

describe("terminalsStore — load/mutation races", () => {
  beforeEach(() => resetStore());

  it("discards a stale loadTerminals result after an interleaved delete", async () => {
    const ws = "ws-stale-load";
    const a = { id: "t-stale-a", label: "A", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    const b = { id: "t-stale-b", label: "B", position: 1, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [a, b] },
      activeByWs: { [ws]: a.id },
    });

    // loadTerminals starts, but its DB fetch hangs on a deferred promise.
    let resolveList!: (records: TerminalRecord[]) => void;
    mockIpc.listTerminals.mockReturnValueOnce(
      new Promise<TerminalRecord[]>((res) => {
        resolveList = res;
      }),
    );
    mockIpc.listPtySessions.mockResolvedValueOnce([]);
    const loadPromise = useTerminalsStore.getState().loadTerminals(ws);

    // While the fetch is in flight, the user deletes B.
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, b.id);
    expect(useTerminalsStore.getState().getTerminals(ws)).toHaveLength(1);

    // The fetch finally resolves with the pre-delete snapshot (A and B).
    resolveList([
      { id: a.id, workspaceId: ws, label: "A", position: 0, createdAt: 0 },
      { id: b.id, workspaceId: ws, label: "B", position: 1, createdAt: 0 },
    ]);
    await loadPromise;

    // Stale snapshot discarded — B stays deleted.
    const terminals = useTerminalsStore.getState().getTerminals(ws);
    expect(terminals.map((t) => t.id)).toEqual([a.id]);
  });

  it("falls back to the first terminal when the preserved active id vanishes", async () => {
    const ws = "ws-active-fallback";
    // Active points at a terminal that the fresh DB list no longer contains.
    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [] },
      activeByWs: { [ws]: "t-ghost" },
    });

    const rec = makeRecord(ws, "Main", 0);
    mockIpc.listTerminals.mockResolvedValueOnce([rec]);
    mockIpc.listPtySessions.mockResolvedValueOnce([]);

    await useTerminalsStore.getState().loadTerminals(ws);

    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(rec.id);
  });
});

describe("terminalsStore — restored badge expiry", () => {
  beforeEach(() => resetStore());

  it("clears the restored flag 5 seconds after a reattach-load", async () => {
    vi.useFakeTimers();
    try {
      const ws = "ws-restored-expiry";
      const rec = makeRecord(ws, "Main", 0);
      mockIpc.listTerminals.mockResolvedValueOnce([rec]);
      // Daemon reports the session alive — a restore.
      mockIpc.listPtySessions.mockResolvedValueOnce([
        { id: rec.id, running: true, startedAt: Date.now() },
      ]);

      await useTerminalsStore.getState().loadTerminals(ws);
      expect(useTerminalsStore.getState().getTerminals(ws)[0].restored).toBe(true);

      vi.advanceTimersByTime(5001);

      const t = useTerminalsStore.getState().getTerminals(ws)[0];
      expect(t.restored).toBe(false);
      expect(t.running).toBe(true); // only the badge expires, not the state
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("terminalsStore — markRunning", () => {
  beforeEach(() => resetStore());

  it("marks a PTY that stops after it ran as exited, keeps it across a reload, and a spawn clears it", async () => {
    const ws = "ws-exit";
    const other = "ws-exit-other";
    const records = [makeRecord(ws, "Main", 0), makeRecord(ws, "logs", 1)];
    mockIpc.listTerminals.mockImplementation(async (w: string) => (w === ws ? records : []));
    mockIpc.listPtySessions.mockResolvedValue([]);
    const s = () => useTerminalsStore.getState();
    const logs = () => s().getTerminals(ws).find((t) => t.id === records[1].id)!;
    await s().loadTerminals(ws);
    // Never spawned yet: not running, and not exited either.
    expect(logs().exited).toBe(false);

    s().markRunning(ws, records[1].id, true);
    s().markRunning(ws, records[1].id, false);
    expect(logs().exited).toBe(true);

    // A switch to another workspace and back reloads this one.
    await s().loadTerminals(other);
    await s().loadTerminals(ws);
    expect(logs().running).toBe(false);
    expect(logs().exited).toBe(true);

    // The daemon reporting it alive on a reload means it is not exited.
    mockIpc.listPtySessions.mockResolvedValueOnce([{ id: records[1].id, running: true, startedAt: Date.now() }]);
    await s().loadTerminals(ws);
    expect(logs().exited).toBe(false);

    // And a respawn after an exit clears it.
    s().markRunning(ws, records[1].id, false);
    expect(logs().exited).toBe(true);
    s().markRunning(ws, records[1].id, true);
    expect(logs().exited).toBe(false);
    mockIpc.listTerminals.mockReset();
  });

  it("sets running true/false on the targeted terminal", () => {
    const ws = "ws-running";
    const t = { id: "t-run", label: "Main", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };

    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [t] },
      activeByWs: { [ws]: t.id },
    });

    useTerminalsStore.getState().markRunning(ws, t.id, true);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].running).toBe(true);

    useTerminalsStore.getState().markRunning(ws, t.id, false);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].running).toBe(false);
  });
});

describe("terminalsStore — markFailed", () => {
  beforeEach(() => resetStore());

  it("marks a session failed (never running) until a spawn succeeds", () => {
    const ws = "ws-failed";
    const t = { id: "t-fail", label: "Main", position: 0, running: true, busy: true, restored: false, role: "shell" as const, command: "ls" };
    useTerminalsStore.setState({
      terminalsByWs: { [ws]: [t] },
      activeByWs: { [ws]: t.id },
    });

    useTerminalsStore.getState().markFailed(ws, t.id, true);
    let s = useTerminalsStore.getState().getTerminals(ws)[0];
    expect(s.failed).toBe(true);
    expect(s.running).toBe(false);
    expect(s.busy).toBe(false);
    expect(s.command).toBeNull();

    // "Try the shell again" succeeded → onSpawn → markRunning(true).
    useTerminalsStore.getState().markRunning(ws, t.id, true);
    s = useTerminalsStore.getState().getTerminals(ws)[0];
    expect(s.failed).toBe(false);
    expect(s.running).toBe(true);
  });

  it("keeps the failure across a workspace reload", async () => {
    const ws = "ws-failed-reload";
    const rec = makeRecord(ws, "Main", 0);
    mockIpc.listTerminals.mockResolvedValue([rec]);
    mockIpc.listPtySessions.mockResolvedValue([]);
    await useTerminalsStore.getState().loadTerminals(ws);
    useTerminalsStore.getState().markFailed(ws, rec.id, true);

    await useTerminalsStore.getState().loadTerminals(ws);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].failed).toBe(true);
  });
});

describe("terminalsStore — markStarted", () => {
  beforeEach(() => resetStore());

  it("a loaded session is starting until its pane's first output, across reloads", async () => {
    const ws = "ws-starting";
    const rec = makeRecord(ws, "Main", 0);
    mockIpc.listTerminals.mockResolvedValue([rec]);
    mockIpc.listPtySessions.mockResolvedValue([]);
    await useTerminalsStore.getState().loadTerminals(ws);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].starting).toBe(true);

    // The PTY spawned, but nothing is drawn yet: still starting.
    useTerminalsStore.getState().markRunning(ws, rec.id, true);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].starting).toBe(true);

    useTerminalsStore.getState().markStarted(ws, rec.id);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].starting).toBe(false);

    // A reload keeps it started: the prompt is still on the canvas.
    await useTerminalsStore.getState().loadTerminals(ws);
    expect(useTerminalsStore.getState().getTerminals(ws)[0].starting).toBe(false);
  });

  it("a created session is starting", async () => {
    const ws = "ws-starting-new";
    mockIpc.createTerminal.mockResolvedValue(makeRecord(ws, "Main", 0));
    const t = await useTerminalsStore.getState().createTerminal(ws);
    expect(t.starting).toBe(true);
  });
});

describe("terminalsStore — workspace isolation", () => {
  beforeEach(() => resetStore());

  it("two workspaces have independent terminal lists", async () => {
    const wsA = "ws-iso-a";
    const wsB = "ws-iso-b";

    const recA = makeRecord(wsA, "Main-A", 0);
    const recB = makeRecord(wsB, "Main-B", 0);
    mockIpc.listTerminals
      .mockResolvedValueOnce([recA])
      .mockResolvedValueOnce([recB]);
    mockIpc.listPtySessions
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await useTerminalsStore.getState().loadTerminals(wsA);
    await useTerminalsStore.getState().loadTerminals(wsB);

    expect(useTerminalsStore.getState().getTerminals(wsA)).toHaveLength(1);
    expect(useTerminalsStore.getState().getTerminals(wsA)[0].label).toBe("Main-A");
    expect(useTerminalsStore.getState().getTerminals(wsB)).toHaveLength(1);
    expect(useTerminalsStore.getState().getTerminals(wsB)[0].label).toBe("Main-B");

    expect(useTerminalsStore.getState().getActiveId(wsA)).toBe(recA.id);
    expect(useTerminalsStore.getState().getActiveId(wsB)).toBe(recB.id);
  });

  it("renaming in ws-A does not affect ws-B", async () => {
    const wsA = "ws-iso-rename-a";
    const wsB = "ws-iso-rename-b";

    const tA = { id: "ti-a", label: "A", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };
    const tB = { id: "ti-b", label: "B", position: 0, running: false, busy: false, restored: false, role: "shell" as const, command: null };

    useTerminalsStore.setState({
      terminalsByWs: { [wsA]: [tA], [wsB]: [tB] },
      activeByWs: { [wsA]: tA.id, [wsB]: tB.id },
    });

    mockIpc.renameTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().renameTerminal(wsA, tA.id, "Renamed");

    expect(useTerminalsStore.getState().getTerminals(wsA)[0].label).toBe("Renamed");
    expect(useTerminalsStore.getState().getTerminals(wsB)[0].label).toBe("B");
  });

  it("empty selectors return stable references", () => {
    const ws = "ws-iso-never-seen";
    const t1 = useTerminalsStore.getState().getTerminals(ws);
    const t2 = useTerminalsStore.getState().getTerminals(ws);
    expect(t1).toBe(t2);

    expect(useTerminalsStore.getState().getActiveId(ws)).toBeNull();
  });
});

// ─── Session roles (Run rail / switcher iconography) ──────────────

describe("session roles", () => {
  const ws = "ws-roles";
  const seed = () =>
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [
          {
            id: "t1",
            label: "dev",
            position: 0,
            running: true,
            busy: false,
            restored: false,
            role: "shell" as const,
            command: null,
          },
        ],
      },
      activeByWs: { [ws]: "t1" },
    });

  it("derives the role and the live command when a command takes the foreground", () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "npm run dev");
    const t = useTerminalsStore.getState().getTerminals(ws)[0];
    expect(t.busy).toBe(true);
    expect(t.role).toBe("dev");
    expect(t.command).toBe("npm run dev");
  });

  it("records which agent CLI set an agent role, and replaces it with the role", () => {
    seed();
    const cli = () => useTerminalsStore.getState().getTerminals(ws)[0].agentCli ?? null;
    expect(cli()).toBeNull();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "claude --resume");
    expect([useTerminalsStore.getState().getTerminals(ws)[0].role, cli()]).toEqual(["agent", "claude"]);
    // Sticky with the role: back at the prompt, or under a command we can't
    // place, it is still the terminal that ran Claude Code.
    useTerminalsStore.getState().setBusy(ws, "t1", false);
    useTerminalsStore.getState().setBusy(ws, "t1", true, "./script.sh");
    expect(cli()).toBe("claude");
    // Another agent CLI in the same terminal: the role stays, the CLI doesn't.
    useTerminalsStore.getState().setBusy(ws, "t1", true, "codex");
    expect([useTerminalsStore.getState().getTerminals(ws)[0].role, cli()]).toEqual(["agent", "codex"]);
    // A placeable non-agent command takes both.
    useTerminalsStore.getState().setBusy(ws, "t1", true, "npm run dev");
    expect([useTerminalsStore.getState().getTerminals(ws)[0].role, cli()]).toEqual(["dev", null]);
  });

  it("keeps the role but drops the command when the shell returns", () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "npm run dev");
    useTerminalsStore.getState().setBusy(ws, "t1", false);
    const t = useTerminalsStore.getState().getTerminals(ws)[0];
    // Sticky: a dev server that finished a rebuild is still the dev server.
    expect(t.role).toBe("dev");
    expect(t.busy).toBe(false);
    expect(t.command).toBeNull();
  });

  it("does not let an unplaceable command overwrite a known role", () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "npm run dev");
    useTerminalsStore.getState().setBusy(ws, "t1", false);
    useTerminalsStore.getState().setBusy(ws, "t1", true, "./scripts/mystery.sh");
    expect(useTerminalsStore.getState().getTerminals(ws)[0].role).toBe("dev");
  });

  it("replaces the role when a different significant command runs", () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "npm run dev");
    useTerminalsStore.getState().setBusy(ws, "t1", true, "cargo test");
    expect(useTerminalsStore.getState().getTerminals(ws)[0].role).toBe("test");
  });

  it("survives a workspace reload — role and command are live state, not DB state", async () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "cargo build --release");
    mockIpc.listTerminals.mockResolvedValueOnce([
      { id: "t1", workspaceId: ws, label: "dev", position: 0, createdAt: 0 },
    ]);
    mockIpc.listPtySessions.mockResolvedValueOnce([]);

    await useTerminalsStore.getState().loadTerminals(ws);

    const t = useTerminalsStore.getState().getTerminals(ws)[0];
    expect(t.role).toBe("build");
    expect(t.command).toBe("cargo build --release");
  });

  it("clears the running command when the PTY dies", () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "cargo test");
    useTerminalsStore.getState().markRunning(ws, "t1", false);
    const t = useTerminalsStore.getState().getTerminals(ws)[0];
    expect(t.busy).toBe(false);
    expect(t.command).toBeNull();
    expect(t.role).toBe("test"); // identity outlives the process
  });

  it("keeps the command it already knows when a later busy tick can't name one", () => {
    seed();
    useTerminalsStore.getState().setBusy(ws, "t1", true, "npm run dev");
    // An older daemon (or a platform that can't resolve argv) reports busy
    // with no command; wiping the one we have would blank the Companion.
    useTerminalsStore.getState().setBusy(ws, "t1", true, null);
    const t = useTerminalsStore.getState().getTerminals(ws)[0];
    expect(t.command).toBe("npm run dev");
    expect(t.role).toBe("dev");
  });
});

// ─── The agent holding a session (the session header) ─────────────

describe("the agent holding a session", () => {
  const ws = "ws-hold";
  const seed = () =>
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [{ id: "t1", label: "agent", position: 0, running: true, busy: false, restored: false, role: "shell" as const, command: null }],
      },
      activeByWs: { [ws]: "t1" },
    });
  const store = () => useTerminalsStore.getState();
  const agent = () => sessionAgent(store().getTerminals(ws)[0]);

  it("is the foreground job while it is an agent CLI, whatever busy says", () => {
    seed();
    store().setJobReported(ws, "t1", true);
    store().setBusy(ws, "t1", true, "claude");
    store().setJob(ws, "t1", "claude");
    expect(agent()).toBe("claude");
    // The agent waits at its prompt: no output, so the daemon calls it idle.
    store().setBusy(ws, "t1", false);
    expect(agent()).toBe("claude");
    // Back at the shell's prompt.
    store().setJob(ws, "t1", null);
    expect(agent()).toBeNull();
  });

  it("follows a nested shell: quitting the agent gives the terminal to the shell it ran from", () => {
    seed();
    store().setJobReported(ws, "t1", true);
    store().setJob(ws, "t1", "bash");
    expect(agent()).toBeNull();
    store().setJob(ws, "t1", "claude");
    expect(agent()).toBe("claude");
    store().setBusy(ws, "t1", true, "bash");
    store().setJob(ws, "t1", "bash");
    expect(agent()).toBeNull();
  });

  it("follows chained commands: claude; npm run dev", () => {
    seed();
    store().setJobReported(ws, "t1", true);
    store().setJob(ws, "t1", "claude");
    expect(agent()).toBe("claude");
    store().setJob(ws, "t1", "npm run dev");
    expect(agent()).toBeNull();
  });

  it("is never named under a daemon that doesn't report the foreground job", () => {
    seed();
    store().setBusy(ws, "t1", true, "claude");
    store().setJob(ws, "t1", "claude");
    expect(agent()).toBeNull();
    store().setJobReported(ws, "t1", false);
    expect(agent()).toBeNull();
    store().setJobReported(ws, "t1", true);
    expect(agent()).toBe("claude");
  });

  it("ends with the session, and outlives a workspace reload while it lives", async () => {
    seed();
    store().setJobReported(ws, "t1", true);
    store().setBusy(ws, "t1", true, "claude");
    store().setJob(ws, "t1", "claude");
    mockIpc.listTerminals.mockResolvedValueOnce([{ id: "t1", workspaceId: ws, label: "agent", position: 0, createdAt: 0 }]);
    mockIpc.listPtySessions.mockResolvedValueOnce([]);
    await store().loadTerminals(ws);
    const t = store().getTerminals(ws)[0];
    // The reload drops `busy`; the job is not `busy`.
    expect([t.busy, t.job, t.jobReported]).toEqual([false, "claude", true]);
    store().markRunning(ws, "t1", false);
    expect(store().getTerminals(ws)[0].job).toBeNull();
    expect(agent()).toBeNull();
  });

  it("decides purely", () => {
    expect(sessionAgent(undefined)).toBeNull();
    expect(sessionAgent({ jobReported: true, job: "claude --resume" })).toBe("claude --resume");
    expect(sessionAgent({ jobReported: true, job: "npx codex" })).toBe("npx codex");
    expect(sessionAgent({ jobReported: true, job: "npm run dev" })).toBeNull();
    expect(sessionAgent({ jobReported: true, job: null })).toBeNull();
    expect(sessionAgent({ jobReported: false, job: "claude" })).toBeNull();
    expect(sessionAgent({ job: "claude" })).toBeNull();
  });
});

// ─── When a Run session ends a build (#1321) ──────────────────────

describe("a Run session ending a build", () => {
  const ws = "ws-ended";
  const seed = (running = true) =>
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [
          { id: "t1", label: "agent", position: 0, running, busy: false, restored: false, role: "shell" as const, command: null },
          { id: "t2", label: "dev", position: 1, running: true, busy: false, restored: false, role: "shell" as const, command: null },
        ],
      },
      activeByWs: { [ws]: "t1" },
    });
  const ended = () => runBuildEndedAt(useTerminalsStore.getState().getTerminals(ws));

  it("is marked when an agent CLI leaves the foreground, and not while it works", () => {
    seed();
    const s = useTerminalsStore.getState;
    s().setJobReported(ws, "t1", true);
    s().setJobReported(ws, "t2", true);
    expect(ended()).toBeNull();
    s().setJob(ws, "t1", "claude");
    s().setBusy(ws, "t1", true, "claude");
    expect(ended()).toBeNull();
    s().setJob(ws, "t1", null);
    s().setBusy(ws, "t1", false);
    const at = ended();
    expect(at).not.toBeNull();
    // Another agent at work hides it again; a dev server doesn't.
    s().setJob(ws, "t2", "npm run dev");
    s().setBusy(ws, "t2", true, "npm run dev");
    expect(ended()).toBe(at);
    s().setJob(ws, "t1", "claude");
    expect(ended()).toBeNull();
  });

  it("is not marked while an agent waits at its own prompt: a turn ended, not the build (#1428)", () => {
    seed();
    const s = useTerminalsStore.getState;
    s().setJobReported(ws, "t1", true);
    s().setJob(ws, "t1", "claude");
    s().setBusy(ws, "t1", true, "claude");
    // The agent stops writing at its prompt: the daemon reports it idle, but
    // it still holds the terminal.
    s().setBusy(ws, "t1", false);
    expect(s().getTerminals(ws)[0].endedAt).toBeUndefined();
    expect(ended()).toBeNull();
    // It leaves for the next job of `claude; npm run dev`: the build ended.
    s().setJob(ws, "t1", "npm run dev");
    expect(ended()).not.toBeNull();
  });

  it("is marked only by an exit under a daemon that doesn't report the foreground job", () => {
    seed();
    const s = useTerminalsStore.getState;
    s().setBusy(ws, "t1", true, "claude");
    expect(ended()).toBeNull();
    s().setBusy(ws, "t1", false);
    expect(ended()).toBeNull();
    s().markRunning(ws, "t1", false);
    expect(ended()).not.toBeNull();
    // An agent at work in another session still hides it.
    s().setBusy(ws, "t2", true, "codex");
    expect(ended()).toBeNull();
  });

  it("is marked when a session that ran exits, never by one that never ran", () => {
    seed(false);
    useTerminalsStore.getState().markRunning(ws, "t1", false);
    expect(ended()).toBeNull();
    useTerminalsStore.getState().markRunning(ws, "t1", true);
    useTerminalsStore.getState().markRunning(ws, "t1", false);
    expect(ended()).not.toBeNull();
    // A command that isn't an agent finishing doesn't end a build.
    seed();
    useTerminalsStore.getState().setBusy(ws, "t2", true, "npm test");
    useTerminalsStore.getState().setBusy(ws, "t2", false);
    expect(ended()).toBeNull();
    expect(runBuildEndedAt(undefined)).toBeNull();
  });
});

// ─── Attention markers can't outlive their session ────────────────

describe("closing a session", () => {
  const ws = "ws-attn";

  it("clears an attention marker pointing at it", async () => {
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [
          {
            id: "t1",
            label: "dev",
            position: 0,
            running: true,
            busy: false,
            restored: false,
            role: "shell" as const,
            command: null,
          },
        ],
      },
      activeByWs: { [ws]: "t1" },
    });
    useAttentionStore.getState().ping(ws, "terminal", "t1");
    expect(useAttentionStore.getState().flagsByWs[ws]).toBeTruthy();

    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "t1");

    // Nothing left to point at: without this the workspace would sit in
    // Mission Control's needs-you band and pulse on the rail forever.
    expect(useAttentionStore.getState().flagsByWs[ws]).toBeUndefined();
  });

  it("leaves a marker that points at a different session alone", async () => {
    useTerminalsStore.setState({
      terminalsByWs: {
        [ws]: [
          { id: "t1", label: "a", position: 0, running: true, busy: false, restored: false, role: "shell" as const, command: null },
          { id: "t2", label: "b", position: 1, running: true, busy: false, restored: false, role: "shell" as const, command: null },
        ],
      },
      activeByWs: { [ws]: "t1" },
    });
    useAttentionStore.getState().ping(ws, "terminal", "t2");

    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "t1");

    expect(useAttentionStore.getState().flagsByWs[ws]?.terminalId).toBe("t2");
  });
});

describe("the single setActive path", () => {
  const ws = "ws-layout";
  const session = (id: string, position: number) => ({
    id, label: id, position, running: true, busy: false, restored: false, role: "shell" as const, command: null,
  });
  const run = () => useTerminalLayoutStore.getState().getRun(ws);

  /** Seed `ids` as sessions and put `slots` on screen, focusing `focused`. */
  function seed(ids: string[], slots: (string | null)[], focused = 0) {
    useTerminalsStore.setState({ terminalsByWs: { [ws]: ids.map(session) } });
    useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, slots, focused, ratios: [] }));
  }

  beforeEach(() => resetStore());

  it("derives activeByWs from the focused slot", () => {
    seed(["a", "b", "c"], ["a", "b"], 1);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
  });

  it("setActive focuses a shown session's pane without moving it", () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    useTerminalsStore.getState().setActive(ws, "b");
    expect(run().slots).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
  });

  it("setActive shows a session off the grid on its own, and the grid keeps its slots", () => {
    seed(["a", "b", "c"], ["a", "b"], 1);
    useTerminalsStore.getState().setActive(ws, "c");
    expect(run().slots).toEqual(["a", "b"]);
    expect(run().focused).toBe(1);
    expect(run().solo).toBe("c");
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("c");
  });

  it("with one pane, setActive puts the session in it, as before", () => {
    seed(["a", "b"], ["a"]);
    useTerminalsStore.getState().setActive(ws, "b");
    expect(run().slots).toEqual(["b"]);
    expect(run().solo).toBeUndefined();
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
  });

  describe("the grid stays put", () => {
    const grid4 = ["a", "b", "c", "d"];
    const all = ["a", "b", "c", "d", "e", "f"];

    it("a session off a four-pane grid is shown on its own; the slots don't change", () => {
      seed(all, grid4, 2);
      const before = run();
      useTerminalsStore.getState().setActive(ws, "e");
      expect(run().slots).toEqual(grid4);
      expect(run().ratios).toBe(before.ratios);
      expect(run().focused).toBe(2);
      expect(run().solo).toBe("e");
      // From solo, another one off the grid changes only the solo view.
      useTerminalsStore.getState().setActive(ws, "f");
      expect(run().slots).toEqual(grid4);
      expect(run().solo).toBe("f");
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("f");
    });

    it("a session of the grid, picked from solo, brings the grid back with its pane focused", () => {
      seed(all, grid4, 2);
      useTerminalsStore.getState().setActive(ws, "e");
      useTerminalsStore.getState().setActive(ws, "b");
      expect(run().solo).toBeUndefined();
      expect(run().slots).toEqual(grid4);
      expect(run().focused).toBe(1);
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
    });

    it("Back to the grid restores the pane that had the focus", () => {
      seed(all, grid4, 3);
      useTerminalsStore.getState().setActive(ws, "e");
      useTerminalsStore.getState().backToGrid(ws);
      expect(run().solo).toBeUndefined();
      expect(run().slots).toEqual(grid4);
      expect(run().focused).toBe(3);
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("d");
    });

    it("+ from the grid opens the new session on its own", async () => {
      seed(all, grid4, 0);
      mockIpc.createTerminal.mockResolvedValueOnce(makeRecord(ws, "Terminal 7", 6));
      const t = await useTerminalsStore.getState().createTerminal(ws);
      expect(run().slots).toEqual(grid4);
      expect(run().solo).toBe(t.id);
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe(t.id);
    });

    it("closing the solo session returns to the grid, focused where it was", async () => {
      seed(all, grid4, 1);
      useTerminalsStore.getState().setActive(ws, "e");
      mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
      await useTerminalsStore.getState().deleteTerminal(ws, "e");
      expect(run().solo).toBeUndefined();
      expect(run().slots).toEqual(grid4);
      expect(run().focused).toBe(1);
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
    });

    it("closing a session of the grid while another is shown on its own keeps the solo view", async () => {
      seed(all, grid4, 1);
      useTerminalsStore.getState().setActive(ws, "e");
      mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
      await useTerminalsStore.getState().deleteTerminal(ws, "a");
      expect(run().slots).toEqual(["b", "c", "d"]);
      expect(run().solo).toBe("e");
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("e");
    });

    it("Show in pane puts the session in exactly that slot; the one it replaces keeps running", () => {
      seed(all, grid4, 0);
      useTerminalsStore.getState().setActive(ws, "e");
      useTerminalsStore.getState().showInPane(ws, "e", 2);
      expect(run().slots).toEqual(["a", "b", "e", "d"]);
      expect(run().focused).toBe(2);
      expect(run().solo).toBeUndefined();
      expect(useTerminalsStore.getState().getTerminals(ws).map((t) => t.id)).toContain("c");
      expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
      // A slot that isn't one changes nothing.
      const before = run();
      useTerminalsStore.getState().showInPane(ws, "f", 7);
      expect(run()).toBe(before);
    });

    it("Show in pane only takes a slot of the grid: never one past its end", () => {
      seed(["a", "b", "c"], ["a", "b"], 0);
      const before = run();
      useTerminalsStore.getState().showInPane(ws, "c", 2);
      expect(run()).toBe(before);
      useTerminalsStore.getState().showInPane(ws, "c", -1);
      expect(run()).toBe(before);
      useTerminalsStore.getState().showInPane(ws, "c", 1);
      expect(run().slots).toEqual(["a", "c"]);
    });

    it("backToGrid says whether there was a solo view to leave", () => {
      seed(all, grid4, 2);
      expect(useTerminalsStore.getState().backToGrid(ws)).toBe(false);
      useTerminalsStore.getState().setActive(ws, "e");
      expect(useTerminalsStore.getState().backToGrid(ws)).toBe(true);
      expect(run().solo).toBeUndefined();
    });

    it("getPaneId is the grid's focused pane, also behind a solo view", () => {
      seed(all, grid4, 2);
      expect(useTerminalsStore.getState().getPaneId(ws)).toBe("c");
      useTerminalsStore.getState().setActive(ws, "e");
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("e");
      expect(useTerminalsStore.getState().getPaneId(ws)).toBe("c");
    });

    it("⌘D on a solo view puts that session beside: the empty seat, else a new pane", () => {
      seed(all, ["a", "b", null], 0);
      useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, solo: "e" }));
      expect(useTerminalsStore.getState().openSoloBeside(ws)).toBe(true);
      expect(run().slots).toEqual(["a", "b", "e"]);
      expect(run().solo).toBeUndefined();
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("e");

      seed(all, ["a", "b"], 1);
      useTerminalsStore.getState().setActive(ws, "f");
      expect(useTerminalsStore.getState().openSoloBeside(ws)).toBe(true);
      expect(run().slots).toEqual(["a", "b", "f"]);
      expect(run().focused).toBe(2);
    });

    it("⌘D on a solo view with four panes full asks for the Show in pane picker, and changes nothing", () => {
      seed(all, grid4, 1);
      useTerminalsStore.getState().setActive(ws, "e");
      const before = run();
      expect(useTerminalsStore.getState().openSoloBeside(ws)).toBe(true);
      expect(run()).toBe(before);
      expect(useTerminalLayoutStore.getState().pickPaneByWs[ws]).toBe("e");
      useTerminalLayoutStore.getState().clearPickPane(ws);
      expect(ws in useTerminalLayoutStore.getState().pickPaneByWs).toBe(false);
    });

    it("⌘D without a solo view is left to Open beside as before", () => {
      seed(all, ["a", "b"], 0);
      expect(useTerminalsStore.getState().openSoloBeside(ws)).toBe(false);
      expect(run().slots).toEqual(["a", "b"]);
    });

    it("a setup terminal never replaces the session shown on its own", () => {
      seed(["a", "b", "c"], ["a"], 0);
      useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, solo: "b" }));
      useTerminalsStore.getState().trackSetup(ws, "setup");
      expect(run().slots).toEqual(["a"]);
      expect(run().solo).toBe("b");
    });

    it("a reload drops a solo view whose session is gone and keeps the grid", async () => {
      seed(["a", "b", "c"], ["a", "b"], 1);
      useTerminalsStore.getState().setActive(ws, "c");
      mockIpc.listTerminals.mockResolvedValueOnce([
        { id: "a", workspaceId: ws, label: "a", position: 0, createdAt: 0 },
        { id: "b", workspaceId: ws, label: "b", position: 1, createdAt: 0 },
      ]);
      await useTerminalsStore.getState().loadTerminals(ws);
      expect(run().solo).toBeUndefined();
      expect(run().slots).toEqual(["a", "b"]);
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
    });
  });

  it("tracks the most recently used sessions", () => {
    seed(["a", "b", "c"], ["a"]);
    useTerminalsStore.getState().setActive(ws, "b");
    useTerminalsStore.getState().setActive(ws, "c");
    expect(useTerminalLayoutStore.getState().getMru(ws)).toEqual(["c", "b", "a"]);
    expect(useTerminalLayoutStore.getState().recentNotShown(ws, () => true)).toBe("b");
  });

  it("createTerminal seats a new session in its target slot, not the focused pane", async () => {
    seed(["a", "b"], ["a", "b"], 0);
    mockIpc.createTerminal.mockResolvedValueOnce(makeRecord(ws, "Terminal 3", 2));
    const t = await useTerminalsStore.getState().createTerminal(ws, undefined, (l) => l.slots.length);
    expect(run().slots).toEqual(["a", "b", t.id]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(t.id);
  });

  it("createTerminal fills an empty seat", async () => {
    seed(["a"], ["a", null], 0);
    mockIpc.createTerminal.mockResolvedValueOnce(makeRecord(ws, "Terminal 2", 1));
    const t = await useTerminalsStore.getState().createTerminal(ws, undefined, () => 1);
    expect(run().slots).toEqual(["a", t.id]);
  });

  it("createTerminal picks its slot from the layout once the session exists", async () => {
    seed(["a", "b"], ["a"], 0);
    let resolve!: (r: ReturnType<typeof makeRecord>) => void;
    mockIpc.createTerminal.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = useTerminalsStore.getState().createTerminal(ws, undefined, (l) => l.slots.length);
    useTerminalsStore.getState().openBeside(ws, "b");
    resolve(makeRecord(ws, "Terminal 3", 2));
    const t = await pending;
    expect(run().slots).toEqual(["a", "b", t.id]);
  });

  it("a setup terminal never replaces a shown session while paired", () => {
    seed(["a", "b"], ["a", "b"], 0);
    useTerminalsStore.getState().trackSetup(ws, "setup");
    expect(run().slots).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
    expect(useTerminalsStore.getState().setupByTerminal["setup"].status).toBe("running");
  });

  it("deleting a shown session removes its slot and focuses the next pane", async () => {
    seed(["a", "b", "c"], ["a", "b", "c"], 1);
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "b");
    expect(run().slots).toEqual(["a", "c"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("c");
  });

  it("deleting a session that is not shown leaves the panes alone", async () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "c");
    expect(run().slots).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
  });

  it("a reload prunes panes whose sessions are gone", async () => {
    seed(["a", "b", "c"], ["a", "b"], 1);
    mockIpc.listTerminals.mockResolvedValueOnce([
      { id: "a", workspaceId: ws, label: "a", position: 0, createdAt: 0 },
      { id: "c", workspaceId: ws, label: "c", position: 1, createdAt: 0 },
    ]);
    await useTerminalsStore.getState().loadTerminals(ws);
    expect(run().slots).toEqual(["a"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
  });

  it("a reload empties Talk's seat when its session is gone", async () => {
    seed(["a", "b"], ["a"]);
    useTerminalLayoutStore.getState().seatTalkSession(ws, "b");
    mockIpc.listTerminals.mockResolvedValueOnce([{ id: "a", workspaceId: ws, label: "a", position: 0, createdAt: 0 }]);
    await useTerminalsStore.getState().loadTerminals(ws);
    expect(useTerminalLayoutStore.getState().getTalk(ws)).toMatchObject({ terminalId: null, open: true });
  });

  it("deleting the seat's session empties Talk's seat", async () => {
    seed(["a", "b"], ["a"]);
    useTerminalLayoutStore.getState().seatTalkSession(ws, "b");
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "b");
    expect(useTerminalLayoutStore.getState().getTalk(ws).terminalId).toBeNull();
    expect(run().slots).toEqual(["a"]);
  });

  it("deleting a shown session the list doesn't know leaves its pane empty", async () => {
    // A restored layout can name a session the list no longer has: no
    // neighbour to fall back to, exactly as before.
    seed(["a", "b"], ["x"]);
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "x");
    expect(run().slots).toEqual([null]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBeNull();
  });

  it("Talk's seat never changes activeByWs or Run's focused slot", async () => {
    seed(["a", "b", "c"], ["a", "b"], 1);
    const before = run();
    useTerminalLayoutStore.getState().seatTalkSession(ws, "c");
    useTerminalLayoutStore.getState().seatTalkSession(ws, "a");
    useTerminalLayoutStore.getState().setTalkFocused(ws, true);
    mockIpc.createTerminal.mockResolvedValueOnce(makeRecord(ws, "Terminal 4", 3));
    const t = await useTerminalsStore.getState().createInTalkSeat(ws);
    expect(run()).toBe(before);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
    expect(useTerminalLayoutStore.getState().getTalk(ws)).toMatchObject({ terminalId: t.id, open: true });
    expect(useTerminalLayoutStore.getState().talkFocusedByWs[ws]).toBe(true);
  });

  describe("Talk's seat toggle", () => {
    const talk = () => useTerminalLayoutStore.getState().getTalk(ws);
    const toggle = () => useTerminalsStore.getState().toggleTalkSeat(ws);
    const setSeat = (terminalId: string | null, open: boolean) =>
      useTerminalLayoutStore.setState({ talkByWs: { [ws]: { terminalId, width: 0.5, open } } });

    it("closes an open seat, keeping its session and dropping its focus", () => {
      seed(["a", "b"], ["a"]);
      useTerminalLayoutStore.getState().seatTalkSession(ws, "b");
      const before = run();
      expect(toggle()).toBe("closed");
      expect(talk()).toMatchObject({ terminalId: "b", open: false });
      expect(useTerminalLayoutStore.getState().talkFocusedByWs[ws]).toBe(false);
      expect(run()).toBe(before);
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
    });

    it("reopens on its last session while it still exists", () => {
      seed(["a", "b"], ["a"]);
      setSeat("b", false);
      expect(toggle()).toBe("opened");
      expect(talk()).toMatchObject({ terminalId: "b", open: true });
      expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
    });

    it("opens empty, asking for the switcher, when its session is gone", () => {
      seed(["a"], ["a"]);
      setSeat("gone", false);
      expect(toggle()).toBe("pick");
      expect(talk()).toMatchObject({ terminalId: null, open: true });
      setSeat(null, false);
      expect(toggle()).toBe("pick");
    });

    it("keeps a restored session before the list has loaded", () => {
      setSeat("b", false);
      expect(toggle()).toBe("opened");
      expect(talk()).toMatchObject({ terminalId: "b", open: true });
    });

    it("does nothing while a dialog owns the screen", () => {
      seed(["a", "b"], ["a"]);
      setSeat("b", false);
      modalOpen = true;
      expect(toggle()).toBeNull();
      expect(talk().open).toBe(false);
      setSeat("b", true);
      expect(toggle()).toBeNull();
      expect(talk().open).toBe(true);
    });
  });

  it("Open beside puts the picked session in a new pane and focuses it", () => {
    seed(["a", "b", "c"], ["a"]);
    expect(useTerminalsStore.getState().besideAction(ws)).toBe("pair");
    expect(useTerminalsStore.getState().besideReplaces(ws)).toBe(false);
    useTerminalsStore.getState().openBeside(ws, "c");
    expect(run().slots).toEqual(["a", "c"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("c");
  });

  it("Open beside appends a third and a fourth pane, then replaces the focused one", () => {
    seed(["a", "b", "c", "d", "e"], ["a", "b"], 1);
    useTerminalsStore.getState().openBeside(ws, "c");
    expect(run().slots).toEqual(["a", "b", "c"]);
    expect(useTerminalsStore.getState().besideReplaces(ws)).toBe(false);
    useTerminalsStore.getState().openBeside(ws, "d");
    expect(run().slots).toEqual(["a", "b", "c", "d"]);
    expect(run().ratios).toEqual([0.5, 0.5]);
    expect(useTerminalsStore.getState().besideReplaces(ws)).toBe(true);
    useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, focused: 1 }));
    useTerminalsStore.getState().openBeside(ws, "e");
    expect(run().slots).toEqual(["a", "e", "c", "d"]);
  });

  it("with every session on screen, Open beside leaves one empty seat", () => {
    seed(["a"], ["a"]);
    expect(useTerminalsStore.getState().besideAction(ws)).toBe("seat");
    useTerminalsStore.getState().openBeside(ws, null);
    useTerminalsStore.getState().openBeside(ws, null);
    expect(run().slots).toEqual(["a", null]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
    // Now the seat is there, Open beside opens the switcher for it.
    expect(useTerminalsStore.getState().besideAction(ws)).toBe("pair");

    seed(["a", "b"], ["a", "b"]);
    expect(useTerminalsStore.getState().besideAction(ws)).toBe("seat");
    seed(["a", "b", "c", "d"], ["a", "b", "c", "d"]);
    expect(useTerminalsStore.getState().besideAction(ws)).toBeNull();
  });

  it("a new session beside goes straight into the empty seat", async () => {
    seed(["a"], ["a", null], 0);
    mockIpc.createTerminal.mockResolvedValueOnce(makeRecord(ws, "Terminal 2", 1));
    const t = await useTerminalsStore.getState().createBeside(ws);
    expect(run().slots).toEqual(["a", t.id]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe(t.id);
  });

  it("a new session beside never lands on a session that filled the seat meanwhile", async () => {
    seed(["a", "b", "c", "d"], ["a", "b", "c", null], 0);
    let resolve!: (r: ReturnType<typeof makeRecord>) => void;
    mockIpc.createTerminal.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = useTerminalsStore.getState().createBeside(ws);
    // The seat is filled, and focus moves back to "a", before the IPC resolves.
    useTerminalsStore.getState().openBeside(ws, "d");
    useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, focused: 0 }));
    resolve(makeRecord(ws, "Terminal 5", 4));
    const t = await pending;
    expect(run().slots).toEqual(["a", "b", "c", "d"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("a");
    expect(useTerminalsStore.getState().getTerminals(ws).map((x) => x.id)).toContain(t.id);
  });

  it("a new session beside follows the seat when it moved meanwhile", async () => {
    seed(["a", "b"], ["a", null], 0);
    let resolve!: (r: ReturnType<typeof makeRecord>) => void;
    mockIpc.createTerminal.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = useTerminalsStore.getState().createBeside(ws);
    // The seat is left, then a new one is opened before "a".
    useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, slots: [null, "a"], focused: 1 }));
    resolve(makeRecord(ws, "Terminal 3", 2));
    const t = await pending;
    expect(run().slots).toEqual([t.id, "a"]);
  });

  it("a new session beside replaces the focused pane only when that was asked for", async () => {
    seed(["a", "b", "c", "d", "e"], ["a", "b", "c", "d"], 0);
    let resolve!: (r: ReturnType<typeof makeRecord>) => void;
    mockIpc.createTerminal.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const pending = useTerminalsStore.getState().createBeside(ws);
    useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, focused: 1 }));
    resolve(makeRecord(ws, "Terminal 6", 5));
    const t = await pending;
    expect(run().slots).toEqual(["a", t.id, "c", "d"]);
  });

  it("deleting the last shown session beside an empty seat takes a neighbour", async () => {
    seed(["a", "b"], ["a", null], 1);
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "a");
    expect(run().slots).toEqual(["b"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
  });

  it("deleting a focused shown session never picks one already on screen", async () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    mockIpc.deleteTerminal.mockResolvedValueOnce(undefined);
    await useTerminalsStore.getState().deleteTerminal(ws, "a");
    expect(run().slots).toEqual(["b"]);
    expect(useTerminalsStore.getState().getActiveId(ws)).toBe("b");
  });
});
