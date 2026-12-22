/**
 * Mission Control's "Waiting to begin" (#1686): what an outside agent handed
 * over through octopush-mcp that nobody has begun, one click from opening.
 * A hand-off never takes the fleet's beacon.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import type { HandoffRun, HandoffWorkspace, Handoffs, Run } from "../lib/ipc";

const listed = vi.hoisted(() => ({ value: { workspaces: [], runs: [] } as unknown }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("../lib/ipc", async (orig) => {
  const actual = await orig<any>();
  return {
    ...actual,
    ipc: {
      ...actual.ipc,
      getRun: vi.fn().mockResolvedValue({ run: null, stages: [] }),
      workspaceDiffSize: vi.fn().mockResolvedValue(null),
      listHandoffs: vi.fn(async () => listed.value),
    },
  };
});

const { MissionControl } = await import("./MissionControl");
const { useRunsStore } = await import("../stores/runsStore");
const { useAttentionStore } = await import("../stores/attentionStore");
const { useHandoffStore, resetHandoffStoreForTests } = await import("../stores/handoffStore");

const ws = (id: string, at: string): HandoffWorkspace => ({
  workspaceId: id,
  projectId: "p1",
  projectName: "sample-project",
  projectPath: "/tmp/sample-project",
  name: `mission-${id}`,
  branch: `branch-${id}`,
  preview: "Add a dark mode toggle.",
  handoffAt: at,
});
const run = (id: string, at: string): HandoffRun => ({
  runId: id,
  workspaceId: "w9",
  projectId: "p1",
  projectName: "sample-project",
  projectPath: "/tmp/sample-project",
  workspaceName: "mission-w9",
  task: "Sample staged task",
  pipelineName: "Sample crew",
  handoffAt: at,
});
const mkRun = (id: string, status: Run["status"], over: Partial<Run> = {}): Run => ({
  id,
  workspaceId: "w9",
  pipelineId: "p",
  task: `task ${id}`,
  status,
  costUsd: 0,
  baselineUsd: 0,
  referenceModel: null,
  linkedIssueKey: null,
  createdAt: "2026-12-14T09:00:00Z",
  finishedAt: null,
  budgetUsd: null,
  detached: false,
  ...over,
});

function setHandoffs(h: Handoffs) {
  listed.value = h;
  useHandoffStore.getState().apply(h);
}

function renderRoom(onOpenHandoff = vi.fn()) {
  render(
    <MissionControl open onClose={() => {}} onJumpToRun={() => {}} onJumpToAttention={() => {}} onDispatch={() => {}} onOpenHandoff={onOpenHandoff} />,
  );
  return onOpenHandoff;
}

function cards(): HTMLElement[] {
  return Array.from(document.querySelectorAll('[data-tour="mission-control-waiting-card"]')) as HTMLElement[];
}

beforeEach(() => {
  resetHandoffStoreForTests();
  useRunsStore.setState({ runsByWs: {}, detailByRun: {}, settledAt: {}, statusSince: {}, awayRunIds: [] });
  useAttentionStore.setState({ flagsByWs: {} });
});

describe("Mission Control — Waiting to begin", () => {
  it("lists briefs and staged runs, oldest first, and the board is not quiet", async () => {
    setHandoffs({ workspaces: [ws("w2", "2026-12-14T10:05:00Z")], runs: [run("r1", "2026-12-14T10:00:00Z")] });
    renderRoom();
    const section = document.querySelector('[data-tour="mission-control-waiting"]') as HTMLElement;
    expect(section).toBeTruthy();
    expect(within(section).getByText("Waiting to begin")).toHaveClass("octo-label");
    expect(screen.queryByText("The floor is quiet.")).toBeNull();
    const [first, second] = cards();
    expect(first).toHaveTextContent("run staged in Direct");
    expect(first).toHaveTextContent("Sample staged task");
    expect(first).toHaveTextContent("Sample crew · staged by an agent, nothing has run yet");
    expect(second).toHaveTextContent("brief waiting in Talk");
    expect(second).toHaveTextContent("mission-w2");
    expect(second).toHaveTextContent("Add a dark mode toggle.");
    expect(screen.getByTestId("mission-control-counts")).toHaveTextContent("2 waiting");
  });

  it("one click opens the hand-off; nothing is begun from the card", async () => {
    setHandoffs({ workspaces: [ws("w1", "2026-12-14T10:00:00Z")], runs: [run("r1", "2026-12-14T10:01:00Z")] });
    const start = vi.spyOn(useRunsStore.getState(), "start");
    const onOpen = renderRoom();
    fireEvent.click(screen.getByRole("button", { name: "Open mission-w1: a brief from an agent waits in Talk" }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "brief", key: "workspace:w1@2026-12-14T10:00:00Z" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Open the staged run in Direct: Sample staged task" }), { key: "Enter" });
    expect(onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "run", key: "run:r1" }));
    expect(start).not.toHaveBeenCalled();
  });

  it("a held key (its repeats) never opens a hand-off; a key from inside the card doesn't either", () => {
    setHandoffs({ workspaces: [ws("w1", "2026-12-14T10:00:00Z")], runs: [] });
    const onOpen = renderRoom();
    const card = screen.getByRole("button", { name: "Open mission-w1: a brief from an agent waits in Talk" });
    fireEvent.keyDown(card, { key: "Enter", repeat: true });
    fireEvent.keyDown(card, { key: " ", repeat: true });
    expect(onOpen).not.toHaveBeenCalled();
    const inner = card.querySelector("*");
    if (inner) fireEvent.keyDown(inner, { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(card, { key: " " });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("a hand-off never pulses: the fleet's one beacon stays with needs-you", () => {
    setHandoffs({ workspaces: [ws("w1", "2026-12-14T10:00:00Z"), ws("w2", "2026-12-14T10:05:00Z")], runs: [] });
    const { unmount } = render(
      <MissionControl open onClose={() => {}} onJumpToRun={() => {}} onJumpToAttention={() => {}} onDispatch={() => {}} />,
    );
    for (const card of cards()) {
      expect(card.className).not.toContain("octo-stage-pulse");
      expect(card.className).not.toContain("border-octo-brass");
      expect(card.className).toContain("border-octo-hairline-soft");
    }
    expect(document.querySelectorAll(".octo-stage-pulse")).toHaveLength(0);
    unmount();

    useRunsStore.setState({ runsByWs: { w8: [mkRun("p1", "paused", { workspaceId: "w8" })] } });
    renderRoom();
    expect(cards()[0].className).not.toContain("octo-stage-pulse");
    expect(document.querySelectorAll(".octo-stage-pulse")).toHaveLength(1);
  });

  it("drops a staged run the app has seen begin", () => {
    setHandoffs({ workspaces: [], runs: [run("r1", "2026-12-14T10:00:00Z")] });
    useRunsStore.setState({ runsByWs: { w9: [mkRun("r1", "running")] } });
    renderRoom();
    expect(cards()).toHaveLength(0);
    expect(document.querySelector('[data-tour="mission-control-waiting"]')).toBeNull();
  });
});
