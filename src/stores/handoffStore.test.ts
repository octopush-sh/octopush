/** The hand-off store (#1686): a brief goes into the Talk composer, unsent,
 *  once a session; the stored brief stays until the draft holding it is
 *  done with. */
import { describe, it, expect, vi, beforeEach } from "vitest";

const ipcMock = vi.hoisted(() => ({
  listHandoffs: vi.fn(),
  getWorkspaceHandoff: vi.fn(),
  clearWorkspaceHandoff: vi.fn(async () => true),
}));
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));

import { composerSafe, draftCarriesBrief, resetHandoffStoreForTests, useHandoffStore } from "./handoffStore";
import { useChatStore } from "./chatStore";
import { parseShellCommand } from "../lib/shellCommand";
import type { HandoffWorkspace, Handoffs } from "../lib/ipc";

const AT = "2026-12-14T10:00:00Z";
const ws = (id: string, at = AT): HandoffWorkspace => ({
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
  ipcMock.getWorkspaceHandoff.mockReset();
  ipcMock.clearWorkspaceHandoff.mockClear();
  resetHandoffStoreForTests();
  useChatStore.setState({ composerSeedByWs: {} });
});

describe("handoffStore.take", () => {
  it("seeds the composer with the brief and holds where it came from; nothing is sent or cleared", async () => {
    const send = vi.spyOn(useChatStore.getState(), "send");
    useHandoffStore.getState().apply(list(ws("w1")));
    ipcMock.getWorkspaceHandoff.mockResolvedValue({ brief: "Add a dark mode toggle.\nKeep the tests green.", handoffAt: AT });
    expect(await useHandoffStore.getState().take("w1")).toBe(true);
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("Add a dark mode toggle.\nKeep the tests green.");
    expect(useHandoffStore.getState().takeProvenance("w1")).toEqual({
      workspaceId: "w1",
      handoffAt: AT,
      brief: "Add a dark mode toggle.\nKeep the tests green.",
    });
    // The hold is taken with the seed, once.
    expect(useHandoffStore.getState().takeProvenance("w1")).toBeNull();
    // Still waiting: it hasn't begun.
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    expect(ipcMock.clearWorkspaceHandoff).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("seeds once a session: a second open, or one while the first reads, seeds nothing more", async () => {
    useHandoffStore.getState().apply(list(ws("w1")));
    let resolve: (v: unknown) => void = () => {};
    ipcMock.getWorkspaceHandoff.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const first = useHandoffStore.getState().take("w1");
    expect(await useHandoffStore.getState().take("w1")).toBe(false);
    resolve({ brief: "the brief", handoffAt: AT });
    expect(await first).toBe(true);
    ipcMock.getWorkspaceHandoff.mockResolvedValue({ brief: "the brief", handoffAt: AT });
    expect(await useHandoffStore.getState().take("w1")).toBe(false);
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("the brief");
    // A reload starts the session afresh: the stored brief seeds again.
    resetHandoffStoreForTests();
    useChatStore.setState({ composerSeedByWs: {} });
    expect(await useHandoffStore.getState().take("w1")).toBe(true);
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("the brief");
  });

  it("puts a brief Talk would run as a shell command behind the \\ escape", async () => {
    for (const brief of ["$ rm -rf build", "  /run make deploy"]) {
      resetHandoffStoreForTests();
      useChatStore.setState({ composerSeedByWs: {} });
      ipcMock.getWorkspaceHandoff.mockResolvedValue({ brief, handoffAt: AT });
      await useHandoffStore.getState().take("w1");
      const seeded = useChatStore.getState().composerSeedByWs.w1 ?? "";
      expect(seeded.startsWith("\\")).toBe(true);
      expect(parseShellCommand(seeded)).toBeNull();
    }
    expect(composerSafe("Fix the header.")).toBe("Fix the header.");
  });

  it("keeps the card when the read fails, so the next open asks again", async () => {
    useHandoffStore.getState().apply(list(ws("w1")));
    ipcMock.getWorkspaceHandoff.mockRejectedValueOnce(new Error("database is locked"));
    expect(await useHandoffStore.getState().take("w1")).toBe(false);
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(true);
    expect(useChatStore.getState().composerSeedByWs.w1 ?? null).toBeNull();
  });
});

describe("draftCarriesBrief", () => {
  const brief = "Add a dark mode toggle.\n\nKeep the tests green.";
  it("is true while any line of the brief is still in the draft, edited or not", () => {
    expect(draftCarriesBrief(`$ git status\n\n${brief}`, brief)).toBe(true);
    expect(draftCarriesBrief("$ git status\n\nAdd a dark mode toggle, please.\nKeep the tests green.", brief)).toBe(true);
  });
  it("is false once the brief is out of the draft", () => {
    expect(draftCarriesBrief("$ git status", brief)).toBe(false);
  });
  it("reads an escaped brief without its backslash, and counts an unknown brief as carried", () => {
    expect(draftCarriesBrief("$ rm -rf build", "\\$ rm -rf build")).toBe(true);
    expect(draftCarriesBrief("$ git status", undefined)).toBe(true);
  });
});

describe("handoffStore.giveBack and finish", () => {
  it("gives an unsent draft back to its own workspace, with its hold", () => {
    useHandoffStore.getState().giveBack({ workspaceId: "w1", handoffAt: AT }, "the brief, edited");
    expect(useChatStore.getState().composerSeedByWs.w1).toBe("the brief, edited");
    expect(useHandoffStore.getState().takeProvenance("w1")).toEqual({ workspaceId: "w1", handoffAt: AT });
  });

  it("clears the stored brief for its stamp, and a list read before that doesn't bring the card back", async () => {
    useHandoffStore.getState().apply(list(ws("w1")));
    await useHandoffStore.getState().finish({ workspaceId: "w1", handoffAt: AT });
    expect(ipcMock.clearWorkspaceHandoff).toHaveBeenCalledWith("w1", AT);
    expect(useHandoffStore.getState().hasBrief("w1")).toBe(false);
    useHandoffStore.getState().apply(list(ws("w1")));
    expect(useHandoffStore.getState().workspaces).toEqual([]);
    // A newer brief shows.
    useHandoffStore.getState().apply(list(ws("w1", "2026-12-14T11:00:00Z")));
    expect(useHandoffStore.getState().workspaces.map((w) => w.handoffAt)).toEqual(["2026-12-14T11:00:00Z"]);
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
