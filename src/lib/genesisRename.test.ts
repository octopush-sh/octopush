import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Run } from "./ipc";

vi.mock("./ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ipc")>();
  return {
    ...actual,
    ipc: {
      claimGenesisRename: vi.fn(),
      aiComplete: vi.fn(),
      updateProjectCustomization: vi.fn(),
      clearProjectTint: vi.fn(),
      suggestModel: vi.fn(),
    },
  };
});

const pushToastMock = vi.fn();
vi.mock("../components/Toasts", () => ({ pushToast: (t: unknown) => pushToastMock(t) }));
vi.mock("../stores/projectStore", () => ({
  useProjectStore: { getState: () => ({ current: null, loadRecent: vi.fn() }), setState: vi.fn() },
}));

import { ipc } from "./ipc";
import { maybeOffer } from "./genesisRename";

const m = {
  candidate: vi.mocked(ipc.claimGenesisRename),
  ai: vi.mocked(ipc.aiComplete),
  rename: vi.mocked(ipc.updateProjectCustomization),
  clearTint: vi.mocked(ipc.clearProjectTint),
};

const run = (over: Partial<Run> = {}): Run => ({
  id: "r1", workspaceId: "w1", pipelineId: "p", task: "t", status: "completed",
  costUsd: 0, baselineUsd: 0, referenceModel: null, linkedIssueKey: null,
  createdAt: "", finishedAt: null, budgetUsd: null, detached: false, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.rename.mockResolvedValue(undefined);
});

describe("genesis post-build rename", () => {
  it("offers a rename for a genesis project, marks it one-shot, and the action renames", async () => {
    m.candidate.mockResolvedValue({ projectId: "proj1", prompt: "a CLI to track daily tasks" });
    m.ai.mockResolvedValue({ text: "task-tracker", inputTokens: 1, outputTokens: 1, costUsd: 0 });
    await maybeOffer(run());
    // The claim itself is the one-shot mark (atomic, backend).
    expect(m.candidate).toHaveBeenCalledWith("w1");
    const toast = pushToastMock.mock.calls[0][0];
    expect(toast.body).toContain("task-tracker");
    // Named with the fast tier of the builtin lineup (no backend here → its fallback).
    expect(m.ai.mock.calls[0][0]).toBe("claude-haiku-5-5");
    // The action performs the rename.
    toast.action.onClick();
    expect(m.rename).toHaveBeenCalledWith("proj1", "task-tracker", null);
  });

  it("keeps a tint the project already has (#1352)", async () => {
    // The backend's contract: a null field is left as it is; only
    // `clear_project_tint` clears the tint.
    const row = { name: "untitled", tint: "rouge" as string | null };
    m.rename.mockImplementation(async (_id, name, tint) => {
      if (name !== null) row.name = name;
      if (tint !== null) row.tint = tint;
    });
    m.clearTint.mockImplementation(async () => {
      row.tint = null;
    });
    m.candidate.mockResolvedValue({ projectId: "proj1", prompt: "a CLI to track daily tasks" });
    m.ai.mockResolvedValue({ text: "task-tracker", inputTokens: 1, outputTokens: 1, costUsd: 0 });
    await maybeOffer(run());
    pushToastMock.mock.calls[0][0].action.onClick();
    await vi.waitFor(() => expect(row.name).toBe("task-tracker"));
    expect(row.tint).toBe("rouge");
    expect(m.clearTint).not.toHaveBeenCalled();
  });

  it("does nothing for a non-genesis (or already-offered) project", async () => {
    m.candidate.mockResolvedValue(null);
    await maybeOffer(run());
    expect(m.ai).not.toHaveBeenCalled();
    expect(pushToastMock).not.toHaveBeenCalled();
  });

  it("falls back to the heuristic slug when the naming call fails", async () => {
    m.candidate.mockResolvedValue({ projectId: "proj1", prompt: "Build me an iOS habit tracker app" });
    m.ai.mockRejectedValue(new Error("no key"));
    await maybeOffer(run());
    const toast = pushToastMock.mock.calls[0][0];
    // deriveProjectName("Build me an iOS habit tracker app") → "ios-habit-tracker"
    expect(toast.body).toContain("ios-habit-tracker");
  });
});
