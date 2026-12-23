/**
 * Mission Control's "Waiting to begin" for hand-offs through Epiku (#1698):
 * an assistant elsewhere handed a mission to the person; it waits here with
 * no workspace until they open it. Open makes the workspace (the app does the
 * rest), Not now keeps it, Dismiss removes it from this Mac. When two
 * projects read its Epiku project, the card asks which. Nothing is sent,
 * started or approved from the card.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import type { EpikuHandoff, Handoffs } from "../lib/ipc";

const listed = vi.hoisted(() => ({ value: { workspaces: [], runs: [], epiku: [] } as unknown }));
const ipcCalls = vi.hoisted(() => ({
  open: vi.fn(),
  dismiss: vi.fn(),
}));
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
      openEpikuHandoff: ipcCalls.open,
      dismissEpikuHandoff: ipcCalls.dismiss,
    },
  };
});

const { MissionControl } = await import("./MissionControl");
const { useRunsStore } = await import("../stores/runsStore");
const { useAttentionStore } = await import("../stores/attentionStore");
const { useHandoffStore, resetHandoffStoreForTests } = await import("../stores/handoffStore");

const P1 = { projectId: "p1", projectName: "sample-app", projectPath: "/tmp/sample-app" };
const P2 = { projectId: "p2", projectName: "sample-api", projectPath: "/tmp/sample-api" };

const handoff = (id: string, at: string, over: Partial<EpikuHandoff> = {}): EpikuHandoff => ({
  baseUrl: "https://epiku.example.com",
  epikuProject: "sample-project",
  handoffId: id,
  title: `Fix the sample header ${id}`,
  preview: "The sample header wraps on narrow windows.",
  intent: "fix",
  story: "ST-1.1",
  by: "Sample assistant",
  receivedAt: at,
  projects: [P1],
  ...over,
});

function setHandoffs(h: Handoffs) {
  listed.value = h;
  useHandoffStore.getState().apply(h);
}

function renderRoom(onOpenEpikuHandoff?: (h: EpikuHandoff, projectId: string) => Promise<void>) {
  const onOpenHandoff = vi.fn();
  render(
    <MissionControl
      open
      onClose={() => {}}
      onJumpToRun={() => {}}
      onJumpToAttention={() => {}}
      onDispatch={() => {}}
      onOpenHandoff={onOpenHandoff}
      onOpenEpikuHandoff={onOpenEpikuHandoff}
    />,
  );
  return onOpenHandoff;
}

function cards(): HTMLElement[] {
  return screen.queryAllByTestId("mission-control-epiku-card");
}

beforeEach(() => {
  resetHandoffStoreForTests();
  ipcCalls.open.mockReset();
  ipcCalls.dismiss.mockReset();
  useRunsStore.setState({ runsByWs: {}, detailByRun: {}, settledAt: {}, statusSince: {}, awayRunIds: [] });
  useAttentionStore.setState({ flagsByWs: {} });
});

describe("Mission Control — hand-offs through Epiku", () => {
  it("lists them in Waiting to begin with where they came from, and the board is not quiet", () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    renderRoom(vi.fn());
    const [card] = cards();
    expect(card).toHaveAttribute("data-tour", "mission-control-epiku-card");
    expect(card).toHaveTextContent("handed off through Epiku");
    expect(card).toHaveTextContent("sample-app");
    expect(card).toHaveTextContent("Fix the sample header ho-1");
    expect(card).toHaveTextContent("ST-1.1");
    expect(card).toHaveTextContent("The sample header wraps on narrow windows.");
    expect(card.getAttribute("title")).toBe(
      "Handed off through Epiku by Sample assistant. Opening it makes a workspace and puts the brief in Talk; nothing is sent until you send it.",
    );
    expect(card.className).not.toContain("octo-stage-pulse");
    expect(card.className).not.toContain("border-octo-brass");
    expect(screen.getByTestId("mission-control-counts")).toHaveTextContent("1 waiting");
    expect(screen.queryByText("The floor is quiet.")).toBeNull();
  });

  it("Open opens it in its one project; nothing else is called", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    const onOpen = vi.fn(async () => {});
    const start = vi.spyOn(useRunsStore.getState(), "start");
    const onOpenHandoff = renderRoom(onOpen);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ handoffId: "ho-1" }), "p1");
    expect(onOpenHandoff).not.toHaveBeenCalled();
    expect(ipcCalls.dismiss).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("asks which project when two read its Epiku project, and opens only once one is chosen", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2] })] });
    const onOpen = vi.fn(async () => {});
    renderRoom(onOpen);
    const [card] = cards();
    expect(card).toHaveTextContent("sample-project");
    const openBtn = screen.getByRole("button", { name: "Open" });
    expect(openBtn).toHaveAttribute("aria-disabled", "true");
    expect(openBtn).toHaveAttribute("title", "Choose the project to open it in");
    fireEvent.click(openBtn);
    expect(onOpen).not.toHaveBeenCalled();
    const choice = screen.getByRole("radiogroup", { name: "Project to open Fix the sample header ho-1 in" });
    expect(choice.closest('[data-tour="mission-control-epiku-project"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "sample-api" }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ handoffId: "ho-1" }), "p2"));
  });

  it("from one project to two, it asks again instead of keeping the first one chosen", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    const onOpen = vi.fn(async () => {});
    renderRoom(onOpen);
    expect(screen.getByRole("button", { name: "Open" })).not.toHaveAttribute("aria-disabled", "true");
    act(() => setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2] })] }));
    const openBtn = screen.getByRole("button", { name: "Open" });
    expect(openBtn).toHaveAttribute("aria-disabled", "true");
    expect(openBtn).toHaveAttribute("title", "Choose the project to open it in");
    expect(screen.getByRole("radio", { name: "sample-app" })).toHaveAttribute("aria-checked", "false");
    fireEvent.click(openBtn);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("from two projects to one, it opens in the one left, chosen or not", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2] })] });
    const onOpen = vi.fn(async () => {});
    renderRoom(onOpen);
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("aria-disabled", "true");
    act(() => setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P2] })] }));
    expect(screen.queryByRole("radiogroup")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ handoffId: "ho-1" }), "p2"));
  });

  it("a choice whose project stops receiving it is dropped", () => {
    const P3 = { projectId: "p3", projectName: "sample-web", projectPath: "/tmp/sample-web" };
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2] })] });
    renderRoom(vi.fn(async () => {}));
    fireEvent.click(screen.getByRole("radio", { name: "sample-api" }));
    expect(screen.getByRole("button", { name: "Open" })).not.toHaveAttribute("aria-disabled", "true");
    act(() => setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P3] })] }));
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("aria-disabled", "true");
  });

  it("a dropped choice doesn't come back when its project receives it again", () => {
    const both = () => setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2] })] });
    both();
    renderRoom(vi.fn(async () => {}));
    fireEvent.click(screen.getByRole("radio", { name: "sample-api" }));
    act(() => setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1] })] }));
    act(() => both());
    expect(screen.getByRole("button", { name: "Open" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("radio", { name: "sample-api" })).toHaveAttribute("aria-checked", "false");
  });

  it("a choice that stays among the projects is kept", () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2] })] });
    renderRoom(vi.fn(async () => {}));
    fireEvent.click(screen.getByRole("radio", { name: "sample-api" }));
    const P3 = { projectId: "p3", projectName: "sample-web", projectPath: "/tmp/sample-web" };
    act(() => setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z", { projects: [P1, P2, P3] })] }));
    expect(screen.getByRole("radio", { name: "sample-api" })).toHaveAttribute("aria-checked", "true");
  });

  it("says quietly why Open failed, on the card", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    renderRoom(vi.fn(async () => {
      throw "other: This hand-off isn't waiting any more.";
    }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByText("Couldn't open it: This hand-off isn't waiting any more.")).toHaveAttribute("role", "status");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cards()).toHaveLength(1);
  });

  it("Not now keeps it waiting, set aside after the others", () => {
    setHandoffs({
      workspaces: [],
      runs: [],
      epiku: [handoff("ho-1", "2026-12-14T09:00:00Z"), handoff("ho-2", "2026-12-14T09:30:00Z")],
    });
    renderRoom(vi.fn());
    const [first] = cards();
    expect(first).toHaveTextContent("ho-1");
    fireEvent.click(screen.getAllByRole("button", { name: "Not now" })[0]);
    const [top, last] = cards();
    expect(top).toHaveTextContent("ho-2");
    expect(last).toHaveTextContent("ho-1");
    expect(last).toHaveTextContent("Set aside · The sample header wraps on narrow windows.");
    expect(last.className).toContain("opacity-45");
    expect(ipcCalls.dismiss).not.toHaveBeenCalled();
    expect(ipcCalls.open).not.toHaveBeenCalled();
    expect(screen.getByTestId("mission-control-counts")).toHaveTextContent("2 waiting");
  });

  it("Dismiss asks once more, then removes it from this Mac", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    ipcCalls.dismiss.mockResolvedValue(true);
    renderRoom(vi.fn());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(ipcCalls.dismiss).not.toHaveBeenCalled();
    const sure = screen.getByRole("button", { name: "Dismiss for good" });
    expect(sure).toHaveAttribute("title", "Click again: it's removed from this Mac and won't come back");
    await act(async () => {
      fireEvent.click(sure);
    });
    expect(ipcCalls.dismiss).toHaveBeenCalledWith(expect.objectContaining({ handoffId: "ho-1", epikuProject: "sample-project" }));
    await waitFor(() => expect(cards()).toHaveLength(0));
    // A list read that raced the dismissal doesn't bring it back.
    useHandoffStore.getState().apply({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    expect(cards()).toHaveLength(0);
  });
});

describe("handoffStore — opening an Epiku hand-off", () => {
  it("asks the backend to open it in the chosen project, drops the card and reads the list again", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    const opened = { workspaceId: "w1", projectId: "p1", projectPath: "/tmp/sample-app", handoffAt: "2026-12-15T10:00:00Z" };
    ipcCalls.open.mockResolvedValue(opened);
    listed.value = {
      workspaces: [
        {
          workspaceId: "w1",
          projectId: "p1",
          projectName: "sample-app",
          projectPath: "/tmp/sample-app",
          name: "fix-sample-header",
          branch: "fix-sample-header",
          preview: "The sample header wraps on narrow windows.",
          handoffAt: opened.handoffAt,
          via: { source: "epiku", by: "Sample assistant" },
        },
      ],
      runs: [],
      epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")],
    };
    const result = await useHandoffStore.getState().openEpiku(handoff("ho-1", "2026-12-14T09:00:00Z"), "p1");
    expect(result).toEqual(opened);
    expect(ipcCalls.open).toHaveBeenCalledWith(expect.objectContaining({ handoffId: "ho-1" }), "p1");
    // The brief now waits on the workspace; the stale Epiku entry stays gone.
    const state = useHandoffStore.getState();
    expect(state.epiku).toEqual([]);
    expect(state.hasBrief("w1")).toBe(true);
  });

  it("keeps the card when the backend refuses", async () => {
    setHandoffs({ workspaces: [], runs: [], epiku: [handoff("ho-1", "2026-12-14T09:00:00Z")] });
    ipcCalls.open.mockRejectedValue("other: That project doesn't receive this hand-off.");
    await expect(useHandoffStore.getState().openEpiku(handoff("ho-1", "2026-12-14T09:00:00Z"), "p9")).rejects.toBeTruthy();
    expect(useHandoffStore.getState().epiku).toHaveLength(1);
  });
});
