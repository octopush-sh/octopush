/** Hand-offs, app side (#1686): opening a workspace whose brief waits lands
 *  on Talk with the brief; the backend's watch updates the list and
 *  announces each new hand-off once. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { HandoffChanged, HandoffWorkspace } from "../lib/ipc";

const bus = vi.hoisted(() => ({ handler: null as null | ((c: HandoffChanged) => void) }));
const ipcMock = vi.hoisted(() => ({
  listHandoffs: vi.fn(),
  getWorkspaceHandoff: vi.fn(),
  pokeEpikuHandoffs: vi.fn(async () => {}),
  onHandoffsChanged: vi.fn(async (h: (c: HandoffChanged) => void) => {
    bus.handler = h;
    return () => {
      bus.handler = null;
    };
  }),
}));
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));
const notify = vi.hoisted(() => ({ sendNotification: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => notify);

import { useHandoffOnOpen, useHandoffWatch } from "./useHandoffs";
import { resetHandoffStoreForTests, useHandoffStore } from "../stores/handoffStore";
import { useChatStore } from "../stores/chatStore";
import { resetAnnouncedForTests } from "../lib/handoffs";
import { useNotifyPrefs } from "../stores/notifyPrefsStore";

const ws = (id: string, at = "2026-12-14T10:00:00Z"): HandoffWorkspace => ({
  workspaceId: id,
  projectId: "p1",
  projectName: "sample-project",
  projectPath: "/tmp/sample-project",
  name: `mission-${id}`,
  branch: `branch-${id}`,
  preview: "Add a dark mode toggle.",
  handoffAt: at,
});

beforeEach(() => {
  resetHandoffStoreForTests();
  resetAnnouncedForTests();
  ipcMock.listHandoffs.mockReset();
  ipcMock.getWorkspaceHandoff.mockReset();
  notify.sendNotification.mockClear();
  useNotifyPrefs.setState({ crewNotifications: true });
  useChatStore.setState({ composerSeedByWs: {} });
});

describe("useHandoffOnOpen", () => {
  it("opening a workspace whose brief waits lands on Talk and seeds the brief once", async () => {
    useHandoffStore.getState().apply({ workspaces: [ws("w1")], runs: [] });
    ipcMock.getWorkspaceHandoff.mockResolvedValue({ brief: "the brief", handoffAt: "2026-12-14T10:00:00Z" });
    const toTalk = vi.fn();
    const { rerender } = renderHook(({ id }) => useHandoffOnOpen(id, toTalk), { initialProps: { id: "w0" as string | null } });
    expect(toTalk).not.toHaveBeenCalled();
    await act(async () => rerender({ id: "w1" }));
    expect(toTalk).toHaveBeenCalledWith("w1");
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("the brief");
    // Leaving and coming back seeds nothing more and doesn't pull to Talk again.
    await act(async () => rerender({ id: "w0" }));
    await act(async () => rerender({ id: "w1" }));
    expect(toTalk).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("the brief");
  });

  it("waits for the list on launch, then looks once", async () => {
    ipcMock.getWorkspaceHandoff.mockResolvedValue({ brief: "the brief", handoffAt: "2026-12-14T10:00:00Z" });
    const toTalk = vi.fn();
    renderHook(() => useHandoffOnOpen("w1", toTalk));
    expect(toTalk).not.toHaveBeenCalled();
    await act(async () => useHandoffStore.getState().apply({ workspaces: [ws("w1")], runs: [] }));
    expect(toTalk).toHaveBeenCalledWith("w1");
  });

  it("a brief that arrives for the workspace already open doesn't pull the person away", async () => {
    useHandoffStore.getState().apply({ workspaces: [], runs: [] });
    const toTalk = vi.fn();
    renderHook(() => useHandoffOnOpen("w1", toTalk));
    await act(async () => useHandoffStore.getState().apply({ workspaces: [ws("w1")], runs: [] }));
    expect(toTalk).not.toHaveBeenCalled();
    expect(ipcMock.getWorkspaceHandoff).not.toHaveBeenCalled();
  });
});

describe("useHandoffWatch", () => {
  // #1698: window focus reads the list and asks Epiku for hand-offs at once.
  it("on window focus, reads the list again and wakes the Epiku reader", async () => {
    ipcMock.listHandoffs.mockResolvedValue({ workspaces: [], runs: [], epiku: [] });
    ipcMock.pokeEpikuHandoffs.mockClear();
    renderHook(() => useHandoffWatch(vi.fn()));
    await act(async () => {});
    expect(ipcMock.pokeEpikuHandoffs).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(ipcMock.listHandoffs).toHaveBeenCalledTimes(2);
    expect(ipcMock.pokeEpikuHandoffs).toHaveBeenCalledTimes(1);
  });

  it("replaces the list, announces each new hand-off once and refreshes for it", async () => {
    ipcMock.listHandoffs.mockResolvedValue({ workspaces: [], runs: [] });
    const refresh = vi.fn();
    renderHook(() => useHandoffWatch(refresh));
    await act(async () => {});
    expect(ipcMock.listHandoffs).toHaveBeenCalledTimes(1);
    expect(bus.handler).not.toBeNull();

    const event: HandoffChanged = { handoffs: { workspaces: [ws("w1")], runs: [] }, added: ["workspace:w1@2026-12-14T10:00:00Z"] };
    act(() => bus.handler!(event));
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    // The same hand-off again is not news.
    act(() => bus.handler!(event));
    expect(notify.sendNotification).toHaveBeenCalledTimes(1);
    // A change that adds nothing (a brief taken elsewhere) refreshes nothing.
    act(() => bus.handler!({ handoffs: { workspaces: [], runs: [] }, added: [] }));
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("re-reads the list when the window regains focus", async () => {
    ipcMock.listHandoffs.mockResolvedValue({ workspaces: [], runs: [] });
    renderHook(() => useHandoffWatch(() => {}));
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(ipcMock.listHandoffs).toHaveBeenCalledTimes(2);
  });
});
