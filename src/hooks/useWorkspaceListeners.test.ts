// @vitest-environment jsdom
/**
 * The gated poll of what the workspace on screen serves (#1599): it asks
 * `workspace_listeners` only while the window has focus and the workspace has
 * a server-like process, every 3 seconds, one request at a time.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { WorkspaceListener } from "../lib/ipc";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("../lib/ipc", () => ({ ipc: { workspaceListeners: vi.fn(), openFileInSystem: vi.fn() } }));
vi.mock("../components/Toasts", () => ({ pushToast: vi.fn() }));
vi.mock("../stores/terminalsStore", async () => {
  const { create } = await import("zustand");
  const useTerminalsStore = create<{ byWs: Record<string, { id: string; running: boolean; role: string }[]>; getTerminals: (ws: string) => unknown[] }>(
    (_set, get) => ({ byWs: {}, getTerminals: (ws) => get().byWs[ws] ?? [] }),
  );
  return { useTerminalsStore };
});
vi.mock("../stores/runsStore", async () => {
  const { create } = await import("zustand");
  const useRunsStore = create<{ byWs: Record<string, { id: string; status: string }[]>; getRuns: (ws: string) => { status: string }[] }>(
    (_set, get) => ({ byWs: {}, getRuns: (ws) => get().byWs[ws] ?? [] }),
  );
  return { useRunsStore };
});

const { ipc } = await import("../lib/ipc");
const { useWorkspaceListeners, LISTENERS_POLL_MS } = await import("./useWorkspaceListeners");
const { useTerminalsStore } = await import("../stores/terminalsStore");
const { useRunsStore } = await import("../stores/runsStore");
const { useBackgroundProcessStore } = await import("../stores/backgroundProcessStore");
const { useWorkspaceListenersStore } = await import("../stores/workspaceListenersStore");
const { openServed } = await import("../lib/served");

const asked = vi.mocked(ipc.workspaceListeners);
const SERVING: WorkspaceListener[] = [{ port: 40021, pid: 42, process: "node", inBlock: true, terminal: "t1" }];

/* eslint-disable @typescript-eslint/no-explicit-any */
const setTerminals = (list: { id: string; running: boolean; role: string }[]) =>
  act(() => (useTerminalsStore as any).setState({ byWs: { w1: list } }));
const setRuns = (list: { id: string; status: string }[]) => act(() => (useRunsStore as any).setState({ byWs: { w1: list } }));

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

let focused = true;

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  asked.mockReset().mockResolvedValue(SERVING);
  (useTerminalsStore as any).setState({ byWs: {} });
  (useRunsStore as any).setState({ byWs: {} });
  useBackgroundProcessStore.setState({ byThread: {} });
  useWorkspaceListenersStore.setState({ byWs: {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useWorkspaceListeners", () => {
  it("never asks while the workspace has no server-like process", async () => {
    setTerminals([{ id: "t1", running: true, role: "shell" }, { id: "t2", running: false, role: "dev" }]);
    setRuns([{ id: "r1", status: "awaiting_checkpoint" }]);
    const { result } = renderHook(() => useWorkspaceListeners("w1"));
    await tick(LISTENERS_POLL_MS * 4);
    expect(asked).not.toHaveBeenCalled();
    expect(result.current).toEqual([]);
  });

  it("asks every 3 seconds while a server-role Run session runs, and keeps the answer", async () => {
    setTerminals([{ id: "t1", running: true, role: "dev" }]);
    const { result } = renderHook(() => useWorkspaceListeners("w1"));
    await tick(0);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(asked).toHaveBeenCalledWith("w1");
    expect(result.current).toEqual(SERVING);
    await tick(LISTENERS_POLL_MS);
    expect(asked).toHaveBeenCalledTimes(2);
    await tick(LISTENERS_POLL_MS);
    expect(asked).toHaveBeenCalledTimes(3);
  });

  it("keeps at most one request in flight", async () => {
    setTerminals([{ id: "t1", running: true, role: "dev" }]);
    let answer: (v: WorkspaceListener[]) => void = () => {};
    asked.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    renderHook(() => useWorkspaceListeners("w1"));
    await tick(LISTENERS_POLL_MS * 3);
    expect(asked).toHaveBeenCalledTimes(1);
    await act(async () => answer(SERVING));
    await tick(LISTENERS_POLL_MS);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("stops on blur and starts again on focus", async () => {
    setTerminals([{ id: "t1", running: true, role: "dev" }]);
    const { result } = renderHook(() => useWorkspaceListeners("w1"));
    await tick(0);
    expect(asked).toHaveBeenCalledTimes(1);
    act(() => {
      focused = false;
      window.dispatchEvent(new Event("blur"));
    });
    await tick(LISTENERS_POLL_MS * 4);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual(SERVING);
    act(() => {
      focused = true;
      window.dispatchEvent(new Event("focus"));
    });
    await tick(0);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("doesn't ask while the window starts without focus", async () => {
    focused = false;
    setTerminals([{ id: "t1", running: true, role: "dev" }]);
    renderHook(() => useWorkspaceListeners("w1"));
    await tick(LISTENERS_POLL_MS * 2);
    expect(asked).not.toHaveBeenCalled();
  });

  it("polls for a running Talk background process or a running Direct stage", async () => {
    act(() =>
      useBackgroundProcessStore.setState({
        byThread: { th: [{ id: "1", threadId: "th", workspaceId: "w1", running: true, startedAt: 1 } as any] },
      }),
    );
    const { unmount } = renderHook(() => useWorkspaceListeners("w1"));
    await tick(0);
    expect(asked).toHaveBeenCalledTimes(1);
    unmount();

    asked.mockClear();
    act(() => useBackgroundProcessStore.setState({ byThread: {} }));
    setRuns([{ id: "r1", status: "running" }]);
    renderHook(() => useWorkspaceListeners("w1"));
    await tick(0);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("stops and clears what it served once the server-like process is gone", async () => {
    setTerminals([{ id: "t1", running: true, role: "dev" }]);
    const { result } = renderHook(() => useWorkspaceListeners("w1"));
    await tick(0);
    expect(result.current).toEqual(SERVING);
    setTerminals([{ id: "t1", running: false, role: "dev" }]);
    await tick(LISTENERS_POLL_MS * 3);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual([]);
  });

  it("keeps the last answer when an ask fails, and asks again on the next tick", async () => {
    setTerminals([{ id: "t1", running: true, role: "dev" }]);
    const { result } = renderHook(() => useWorkspaceListeners("w1"));
    await tick(0);
    expect(result.current).toEqual(SERVING);
    asked.mockRejectedValueOnce(new Error("lsof failed"));
    await tick(LISTENERS_POLL_MS);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(result.current).toEqual(SERVING);
    // The failed ask released the in-flight guard: the next tick asks again.
    await tick(LISTENERS_POLL_MS);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual(SERVING);
  });
});

describe("openServed", () => {
  it("opens http://localhost:<port> through the opener", async () => {
    await openServed(40021);
    expect(vi.mocked(ipc.openFileInSystem)).toHaveBeenCalledWith("http://localhost:40021");
  });

  it("says so in a toast, without throwing, when the opener fails", async () => {
    const { pushToast } = await import("../components/Toasts");
    vi.mocked(pushToast).mockClear();
    vi.mocked(ipc.openFileInSystem).mockRejectedValueOnce(new Error("no browser"));
    await expect(openServed(40021)).resolves.toBeUndefined();
    expect(vi.mocked(pushToast)).toHaveBeenCalledWith({ level: "error", title: "Couldn't open http://localhost:40021" });
  });
});
