/** Stacked missions (#1767): the store's merge check and the helpers the
 *  PR composer, Review and the PR chip read. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Stack } from "../lib/ipc";
import type { Pr } from "../lib/types";

const ipcMock = {
  getStack: vi.fn(),
  findPrForBranch: vi.fn(),
  markStackLanded: vi.fn(),
};
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));

const { useStackStore } = await import("./stackStore");
const { baseLabel, retargetTo, stackedPrBase } = await import("../lib/stack");

const ON: Stack = { on: { workspace: "auth", workspaceId: "w1", branch: "auth-flow" }, landed: false, startedFrom: "auth-flow", ownBase: "main" };
const LANDED: Stack = { ...ON, on: null, landed: true };
const ARCHIVED: Stack = { ...ON, on: null, landed: false };
const pr = (state: Pr["state"], base?: string): Pr => ({ number: 9, title: "t", url: "u", isDraft: state === "draft", state, base });
const worktreeOf = (id: string) => (id === "w1" ? "/wt/auth" : null);

beforeEach(() => {
  Object.values(ipcMock).forEach((m) => m.mockReset());
  useStackStore.setState({ byWs: {} });
});

describe("stackStore.check", () => {
  it("a merged PR on the lower layer ends the stack", async () => {
    ipcMock.getStack.mockResolvedValueOnce(ON).mockResolvedValueOnce(LANDED);
    ipcMock.findPrForBranch.mockResolvedValue(pr("merged"));
    await useStackStore.getState().check("w2", worktreeOf);
    expect(ipcMock.findPrForBranch).toHaveBeenCalledWith("/wt/auth");
    expect(ipcMock.markStackLanded).toHaveBeenCalledWith("w2");
    expect(useStackStore.getState().byWs.w2).toEqual(LANDED);
  });

  it("an open PR below keeps the stack", async () => {
    ipcMock.getStack.mockResolvedValue(ON);
    ipcMock.findPrForBranch.mockResolvedValue(pr("open"));
    await useStackStore.getState().check("w2", worktreeOf);
    expect(ipcMock.markStackLanded).not.toHaveBeenCalled();
    expect(useStackStore.getState().byWs.w2).toEqual(ON);
  });

  it("asks GitHub nothing for a mission that isn't stacked, or a lower layer with no worktree", async () => {
    ipcMock.getStack.mockResolvedValue(null);
    await useStackStore.getState().check("w3", worktreeOf);
    expect(useStackStore.getState().byWs.w3).toBeNull();
    ipcMock.getStack.mockResolvedValue(ON);
    await useStackStore.getState().check("w2", () => null);
    expect(ipcMock.findPrForBranch).not.toHaveBeenCalled();
  });

  it("an unreadable PR leaves the stack for the next poll", async () => {
    ipcMock.getStack.mockResolvedValue(ON);
    ipcMock.findPrForBranch.mockRejectedValue(new Error("offline"));
    await useStackStore.getState().check("w2", worktreeOf);
    expect(ipcMock.markStackLanded).not.toHaveBeenCalled();
    expect(useStackStore.getState().byWs.w2).toEqual(ON);
  });
});

describe("stack helpers", () => {
  it("the composer proposes the lower layer's branch and says why", () => {
    expect(stackedPrBase(ON)).toEqual({ base: "auth-flow", why: "auth isn't merged yet, so this PR stacks on its branch." });
    expect(stackedPrBase(LANDED)).toBeNull();
    expect(stackedPrBase(null)).toBeNull();
  });

  it("offers a retarget only for an open PR still on the merged layer's branch", () => {
    expect(retargetTo(LANDED, pr("open", "auth-flow"))).toBe("main");
    expect(retargetTo(LANDED, pr("draft", "auth-flow"))).toBe("main");
    expect(retargetTo(ON, pr("open", "auth-flow"))).toBeNull(); // Still stacked.
    expect(retargetTo(ARCHIVED, pr("open", "auth-flow"))).toBeNull(); // Ended without merging.
    expect(retargetTo(LANDED, pr("open", "main"))).toBeNull(); // Already moved.
    expect(retargetTo(LANDED, pr("merged", "auth-flow"))).toBeNull();
    expect(retargetTo(LANDED, pr("open"))).toBeNull(); // Base unknown.
    expect(retargetTo({ ...LANDED, ownBase: null }, pr("open", "auth-flow"))).toBeNull();
  });

  it("Review names a stacked base after its mission", () => {
    expect(baseLabel(ON, "auth-flow")).toBe("auth's branch");
    expect(baseLabel(ON, "main")).toBe("main");
    expect(baseLabel(LANDED, "auth-flow")).toBe("auth-flow");
  });
});
