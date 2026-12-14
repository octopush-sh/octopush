/** The hand-off store (#1686): a brief goes into the Talk composer, unsent,
 *  once. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const ipcMock = vi.hoisted(() => ({
  listHandoffs: vi.fn(),
  takeWorkspaceHandoff: vi.fn(),
}));
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));

import { resetHandoffStoreForTests, useHandoffStore } from "./handoffStore";
import { useChatStore } from "./chatStore";
import type { HandoffWorkspace, Handoffs } from "../lib/ipc";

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
const list = (...workspaces: HandoffWorkspace[]): Handoffs => ({ workspaces, runs: [] });

beforeEach(() => {
  ipcMock.listHandoffs.mockReset();
  ipcMock.takeWorkspaceHandoff.mockReset();
  resetHandoffStoreForTests();
  useChatStore.setState({ composerSeedByWs: {} });
});

describe("handoffStore.take", () => {
  it("seeds the composer with the brief and marks where it came from; nothing is sent", async () => {
    const send = vi.spyOn(useChatStore.getState(), "send");
    useHandoffStore.getState().apply(list(ws("w1")));
    ipcMock.takeWorkspaceHandoff.mockResolvedValueOnce("Add a dark mode toggle.\nKeep the tests green.");
    expect(await useHandoffStore.getState().take("w1")).toBe(true);
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("Add a dark mode toggle.\nKeep the tests green.");
    expect(useHandoffStore.getState().workspaces).toEqual([]);
    expect(useHandoffStore.getState().takeProvenance("w1")).toBe(true);
    // The flag is taken with the seed, once.
    expect(useHandoffStore.getState().takeProvenance("w1")).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("seeds once: a second open (another window took it, or a double click) seeds nothing", async () => {
    useHandoffStore.getState().apply(list(ws("w1")));
    let resolve: (v: string | null) => void = () => {};
    ipcMock.takeWorkspaceHandoff.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const first = useHandoffStore.getState().take("w1");
    // While the first take is in flight, a second asks nothing.
    expect(await useHandoffStore.getState().take("w1")).toBe(false);
    resolve("the brief");
    expect(await first).toBe(true);
    // The backend hands it out once: a later take gets null and seeds nothing more.
    ipcMock.takeWorkspaceHandoff.mockResolvedValueOnce(null);
    expect(await useHandoffStore.getState().take("w1")).toBe(false);
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("the brief");
    expect(ipcMock.takeWorkspaceHandoff).toHaveBeenCalledTimes(2);
  });

  it("a list read before the take committed doesn't bring the card back; a newer brief does", async () => {
    useHandoffStore.getState().apply(list(ws("w1")));
    ipcMock.takeWorkspaceHandoff.mockResolvedValueOnce("the brief");
    await useHandoffStore.getState().take("w1");
    useHandoffStore.getState().apply(list(ws("w1")));
    expect(useHandoffStore.getState().workspaces).toEqual([]);
    useHandoffStore.getState().apply(list(ws("w1", "2026-12-14T11:00:00Z")));
    expect(useHandoffStore.getState().workspaces.map((w) => w.handoffAt)).toEqual(["2026-12-14T11:00:00Z"]);
  });

  it("keeps the card when the take fails, so the next open asks again", async () => {
    useHandoffStore.getState().apply(list(ws("w1")));
    ipcMock.takeWorkspaceHandoff.mockRejectedValueOnce(new Error("database is locked"));
    expect(await useHandoffStore.getState().take("w1")).toBe(false);
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    expect(useChatStore.getState().composerSeedByWs.w1 ?? null).toBeNull();
  });
});

describe("handoffStore.load", () => {
  it("reads the list, and an answer of another shape changes nothing", async () => {
    ipcMock.listHandoffs.mockResolvedValueOnce(list(ws("w1")));
    await useHandoffStore.getState().load();
    expect(useHandoffStore.getState().loaded).toBe(true);
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    ipcMock.listHandoffs.mockResolvedValueOnce([]);
    await useHandoffStore.getState().load();
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
  });
});
