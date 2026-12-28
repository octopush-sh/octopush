/**
 * The agent's background processes (#1160) reach the live process panel:
 * listed for a workspace and kept current by the backend's events, stopped
 * from their row, read in their output view chunk by chunk, their port
 * opened, and a mode switch's stops leave a notice.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BackgroundProcess } from "../lib/ipc";

type EventHandler = (ev: { payload: unknown }) => void;
const handlers: Record<string, EventHandler> = {};

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((eventName: string, handler: EventHandler) => {
    handlers[eventName] = handler;
    return Promise.resolve(() => {});
  }),
}));

vi.mock("../lib/ipc", () => ({
  ipc: {
    listBackgroundProcesses: vi.fn(),
    listWorkspaceBackgroundProcesses: vi.fn(),
    readBackgroundOutput: vi.fn(),
    stopBackgroundProcess: vi.fn(),
    openFileInSystem: vi.fn(),
  },
}));

const store = await import("./backgroundProcessStore");
const {
  useBackgroundProcessStore,
  listedProcesses,
  processStatus,
  formatUptime,
  selectBackgroundProcesses,
  workspaceProcesses,
  procKey,
  BACKGROUND_PROCESSES_EVENT,
  BACKGROUND_OUTPUT_EVENT,
  BACKGROUND_STOPPED_EVENT,
  ENDED_SHOWN_SECS,
  OUTPUT_CAP,
} = store;
const { ipc } = await import("../lib/ipc");

function proc(over: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    id: "proc-1",
    kind: "background",
    command: "npm run dev",
    cwd: "/ws",
    startedAt: 1_000,
    running: true,
    exitCode: null,
    stopped: false,
    lost: false,
    unknown: false,
    threadId: "t-1",
    workspaceId: "w-1",
    endedAt: null,
    port: null,
    ...over,
  };
}

const chunk = (start: number, text: string, over: Record<string, unknown> = {}) => ({
  workspaceId: "w-1",
  threadId: "t-1",
  id: "proc-1",
  chunk: text,
  start,
  total: start + text.length,
  ...over,
});

const state = () => useBackgroundProcessStore.getState();

beforeEach(() => {
  useBackgroundProcessStore.setState({ byThread: {}, loadErrorByWs: {}, stopping: {}, errorByProc: {}, outputs: {}, noticeByWs: {} });
  for (const fn of Object.values(ipc)) vi.mocked(fn as (...a: unknown[]) => unknown).mockReset();
});

describe("backgroundProcessStore", () => {
  it("loads a workspace's processes, every conversation's, and follows the backend's event", async () => {
    useBackgroundProcessStore.setState({ byThread: { "t-old": [proc({ threadId: "t-old" })], "t-x": [proc({ threadId: "t-x", workspaceId: "w-2" })] } });
    vi.mocked(ipc.listWorkspaceBackgroundProcesses).mockResolvedValue([
      proc(),
      proc({ id: "proc-2", threadId: "t-2", startedAt: 900 }),
    ]);
    await state().loadWorkspace("w-1");
    expect(ipc.listWorkspaceBackgroundProcesses).toHaveBeenCalledWith("w-1");
    expect(workspaceProcesses(state().byThread, "w-1").map((p) => `${p.threadId}/${p.id}`)).toEqual(["t-2/proc-2", "t-1/proc-1"]);
    expect(state().byThread["t-old"]).toEqual([]);
    expect(state().byThread["t-x"]).toHaveLength(1);

    handlers[BACKGROUND_PROCESSES_EVENT]({ payload: { workspaceId: "w-1", threadId: "t-1", processes: [proc({ running: false, stopped: true })] } });
    expect(selectBackgroundProcesses("t-1")(state())[0].stopped).toBe(true);
    expect(selectBackgroundProcesses(undefined)(state())).toEqual([]);
  });

  it("a workspace list that can't be read says so, and a later read clears it", async () => {
    vi.mocked(ipc.listWorkspaceBackgroundProcesses).mockRejectedValueOnce(new Error("daemon gone"));
    await state().loadWorkspace("w-1");
    expect(state().loadErrorByWs["w-1"]).toContain("daemon gone");
    vi.mocked(ipc.listWorkspaceBackgroundProcesses).mockResolvedValueOnce([proc()]);
    await state().loadWorkspace("w-1");
    expect(state().loadErrorByWs["w-1"]).toBeUndefined();
  });

  it("stops a process once, however often its Stop is pressed, and says when it couldn't", async () => {
    let finish: (v: BackgroundProcess) => void = () => {};
    vi.mocked(ipc.stopBackgroundProcess).mockReturnValueOnce(new Promise((r) => (finish = r)));
    const first = state().stop("t-1", "proc-1");
    expect(state().stopping[procKey("t-1", "proc-1")]).toBe(true);
    await state().stop("t-1", "proc-1");
    expect(ipc.stopBackgroundProcess).toHaveBeenCalledTimes(1);
    finish(proc({ running: false, stopped: true }));
    await first;
    expect(state().stopping["t-1/proc-1"]).toBeUndefined();
    expect(state().errorByProc["t-1/proc-1"]).toBeUndefined();

    vi.mocked(ipc.stopBackgroundProcess).mockRejectedValueOnce(new Error("No background process `proc-1`"));
    await state().stop("t-1", "proc-1");
    expect(state().errorByProc["t-1/proc-1"]).toBe("Couldn't stop it: No background process `proc-1`");
    vi.mocked(ipc.stopBackgroundProcess).mockResolvedValueOnce(proc());
    await state().stop("t-1", "proc-1");
    expect(state().errorByProc["t-1/proc-1"]).toBe("It is still running: it didn't end when told to stop.");
  });

  it("a stop's returned view replaces the row at once, and a list read before it doesn't bring it back", async () => {
    useBackgroundProcessStore.setState({ byThread: { "t-1": [proc(), proc({ id: "proc-2" })] } });
    // A list load starts while the process still runs, and answers after the stop.
    let listed: (v: BackgroundProcess[]) => void = () => {};
    vi.mocked(ipc.listWorkspaceBackgroundProcesses).mockReturnValueOnce(new Promise((r) => (listed = r)));
    const loading = state().loadWorkspace("w-1");
    vi.mocked(ipc.stopBackgroundProcess).mockResolvedValueOnce(proc({ running: false, stopped: true, endedAt: 2_000 }));
    await state().stop("t-1", "proc-1");
    expect(state().byThread["t-1"].map((p) => [p.id, processStatus(p)])).toEqual([["proc-1", "stopped"], ["proc-2", "running"]]);

    listed([proc(), proc({ id: "proc-2" })]);
    await loading;
    expect(state().byThread["t-1"].map((p) => [p.id, processStatus(p)])).toEqual([["proc-1", "stopped"], ["proc-2", "running"]]);
    expect(listedProcesses(state().byThread["t-1"], { nowSecs: 2_000 + ENDED_SHOWN_SECS + 1 }).map((p) => p.id)).toEqual(["proc-2"]);
  });

  it("an output view reads what was kept, then each new chunk once, by its byte cursor", async () => {
    let read: (v: { text: string; total: number }) => void = () => {};
    vi.mocked(ipc.readBackgroundOutput).mockReturnValueOnce(new Promise((r) => (read = r)));
    const watching = state().watch("t-1", "proc-1");
    // Not watched: nothing is kept.
    state().appendOutput(chunk(0, "x", { id: "proc-9" }));
    expect(state().outputs["t-1/proc-9"]).toBeUndefined();
    // While the kept output is read, chunks wait; one it holds is dropped.
    state().appendOutput(chunk(3, "def"));
    state().appendOutput(chunk(6, "ghi"));
    read({ text: "abcdef", total: 6 });
    await watching;
    expect(state().outputs["t-1/proc-1"]).toMatchObject({ text: "abcdefghi", total: 9, bytes: 9, loading: false });
    state().appendOutput(chunk(6, "ghi"));
    expect(state().outputs["t-1/proc-1"].total).toBe(9);
    state().appendOutput(chunk(9, "\u001b[32mready\u001b[0m"));
    expect(state().outputs["t-1/proc-1"].text).toBe("abcdefghi\u001b[32mready\u001b[0m");
    // Capped to its tail; `total` keeps counting.
    state().appendOutput(chunk(30, "y".repeat(OUTPUT_CAP)));
    expect(state().outputs["t-1/proc-1"].text).toHaveLength(OUTPUT_CAP);
    expect(state().outputs["t-1/proc-1"].total).toBe(9 + 14 + OUTPUT_CAP);
    state().unwatch("t-1", "proc-1");
    expect(state().outputs["t-1/proc-1"]).toBeUndefined();

    vi.mocked(ipc.readBackgroundOutput).mockRejectedValueOnce(new Error("gone"));
    await state().watch("t-1", "proc-2");
    expect(state().outputs["t-1/proc-2"]).toMatchObject({ loading: false, error: "Couldn't read what it printed." });
  });

  it("the backend's output event reaches a watched view", async () => {
    vi.mocked(ipc.readBackgroundOutput).mockResolvedValueOnce({ text: "", total: 0 });
    await state().watch("t-1", "proc-1");
    handlers[BACKGROUND_OUTPUT_EVENT]({ payload: chunk(0, "hello") });
    expect(state().outputs["t-1/proc-1"].text).toBe("hello");
  });

  it("opens a process's port in the browser, and says when it couldn't", async () => {
    vi.mocked(ipc.openFileInSystem).mockResolvedValueOnce(undefined);
    await state().openPort("t-1", "proc-1", 5173);
    expect(ipc.openFileInSystem).toHaveBeenCalledWith("http://localhost:5173");
    vi.mocked(ipc.openFileInSystem).mockRejectedValueOnce(new Error("no"));
    await state().openPort("t-1", "proc-1", 5173);
    expect(state().errorByProc["t-1/proc-1"]).toBe("Couldn't open http://localhost:5173.");
  });

  it("a mode switch's stops leave one notice per workspace, until dismissed", () => {
    handlers[BACKGROUND_STOPPED_EVENT]({
      payload: { workspaceId: "w-1", threadId: "t-1", ids: ["proc-1"], notice: "Switching to Ask first stopped background process proc-1, which the agent can start again if you ask." },
    });
    const first = state().noticeByWs["w-1"];
    expect(first.text).toBe("Switching to Ask first stopped background process proc-1, which the agent can start again if you ask.");
    handlers[BACKGROUND_STOPPED_EVENT]({ payload: { workspaceId: "w-1", threadId: "t-1", ids: ["proc-1"], notice: first.text } });
    expect(state().noticeByWs["w-1"].n).not.toBe(first.n);
    state().dismissNotice("w-1");
    expect(state().noticeByWs["w-1"]).toBeUndefined();
  });

  it("the panel lists running processes and recently ended ones, not the one its terminal streams", () => {
    const now = 10_000;
    const all = [
      proc(),
      proc({ id: "proc-2", kind: "promoted" }),
      proc({ id: "proc-3", running: false, exitCode: 1, endedAt: now - 30 }),
      proc({ id: "proc-4", running: false, stopped: true, endedAt: now - ENDED_SHOWN_SECS - 1 }),
      proc({ id: "proc-2", threadId: "t-2" }),
    ];
    const ids = (ps: BackgroundProcess[]) => ps.map((p) => `${p.threadId}/${p.id}`);
    expect(ids(listedProcesses(all, { nowSecs: now }))).toEqual(["t-1/proc-1", "t-1/proc-2", "t-1/proc-3", "t-2/proc-2"]);
    expect(ids(listedProcesses(all, { liveProcId: "proc-2", liveThreadId: "t-1", nowSecs: now }))).toEqual(["t-1/proc-1", "t-1/proc-3", "t-2/proc-2"]);
  });

  it("says how a process stands and how long it ran", () => {
    expect(processStatus(proc())).toBe("running");
    expect(processStatus(proc({ running: false, stopped: true }))).toBe("stopped");
    expect(processStatus(proc({ running: false, lost: true }))).toBe("lost");
    expect(processStatus(proc({ running: false, unknown: true }))).toBe("unknown");
    expect(processStatus(proc({ running: false, exitCode: 2 }))).toBe("exit 2");
    expect(processStatus(proc({ running: false }))).toBe("ended");
    expect(formatUptime(1_000, null, 1_030)).toBe("<1m");
    expect(formatUptime(1_000, null, 1_000 + 12 * 60)).toBe("12m");
    expect(formatUptime(1_000, null, 1_000 + 3 * 3600 + 5 * 60)).toBe("3h 05m");
    expect(formatUptime(1_000, 1_000 + 2 * 86400 + 4 * 3600, 99_999_999)).toBe("2d 4h");
  });
});
