import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { Run } from "../lib/ipc";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("../lib/ipc", async (orig) => {
  const actual = await orig<any>();
  return {
    ...actual,
    ipc: { ...actual.ipc, listRunsSettledSince: vi.fn() },
  };
});

const { RunsTray } = await import("./RunsTray");
const { useRunsStore } = await import("../stores/runsStore");
const { ipc } = await import("../lib/ipc");
const { useHandoffStore, resetHandoffStoreForTests } = await import("../stores/handoffStore");

const OVERNIGHT: Run = {
  id: "r9", workspaceId: "w9", pipelineId: "p", task: "overnight", status: "completed",
  costUsd: 0.1, baselineUsd: 0.5, referenceModel: null, linkedIssueKey: null,
  createdAt: "2026-10-30T23:00:00+00:00", finishedAt: "2026-10-31T03:10:00+00:00",
  budgetUsd: null, detached: true,
};

beforeEach(() => {
  useRunsStore.setState({ runsByWs: {}, settledAt: {}, awayRunIds: [], awayStatus: "idle" });
  resetHandoffStoreForTests();
});

describe("RunsTray", () => {
  it("shows '✓ n done' for runs that settled while the app was closed", async () => {
    (ipc.listRunsSettledSince as any).mockResolvedValue([OVERNIGHT]);
    const { container, rerender } = render(<RunsTray onOpen={() => {}} />);
    expect(container.firstChild).toBeNull(); // still loading: nothing to show
    await useRunsStore.getState().loadSettledWhileAway();
    rerender(<RunsTray onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "1 run done — open Mission Control" }).textContent).toBe(
      "1 done",
    );
  });

  it("never counts an aborted run as done (#845)", () => {
    const aborted: Run = { ...OVERNIGHT, id: "r10", task: "stopped", status: "aborted" };
    useRunsStore.setState({ runsByWs: { w9: [OVERNIGHT, aborted] }, settledAt: { r9: 1, r10: 2 } });
    const { rerender } = render(<RunsTray onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "1 run done, 1 ended — open Mission Control" }).textContent).toBe(
      "1 done",
    );
    useRunsStore.setState({ runsByWs: { w9: [aborted] }, settledAt: { r10: 2 } });
    rerender(<RunsTray onOpen={() => {}} />);
    expect(
      screen.getByRole("button", { name: "1 run ended without completing — open Mission Control" }).textContent,
    ).toBe("1 ended");
    // The square is filled, like the aborted ■ everywhere else (#891).
    const square = screen.getByRole("button", { name: /ended without completing/ }).querySelector("svg");
    expect(square?.getAttribute("fill")).toBe("currentColor");
  });

  it("says what an outside agent handed over waits to begin, quietly (#1686)", () => {
    const handoff = (id: string) => ({
      workspaceId: id, projectId: "p1", projectName: "sample-project", projectPath: "/tmp/sample-project",
      name: `mission-${id}`, branch: `branch-${id}`, preview: "a brief", handoffAt: "2026-12-14T10:00:00Z",
    });
    useHandoffStore.getState().apply({ workspaces: [handoff("w1"), handoff("w2")], runs: [] });
    render(<RunsTray onOpen={() => {}} />);
    const chip = screen.getByRole("button", { name: "2 hand-offs waiting to begin — open Mission Control" });
    expect(chip.textContent).toBe("2 waiting");
    expect(chip.querySelector(".octo-stage-pulse")).toBeNull();
  });

  it("a crew that needs you outranks a hand-off in the chip", () => {
    useHandoffStore.getState().apply({
      workspaces: [{
        workspaceId: "w1", projectId: "p1", projectName: "sample-project", projectPath: "/tmp/sample-project",
        name: "mission-w1", branch: "branch-w1", preview: "a brief", handoffAt: "2026-12-14T10:00:00Z",
      }],
      runs: [],
    });
    useRunsStore.setState({ runsByWs: { w9: [{ ...OVERNIGHT, id: "r1", status: "paused", finishedAt: null }] } });
    render(<RunsTray onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: /needs you/ }).textContent).toBe("1 needs you");
  });
});
