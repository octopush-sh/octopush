import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
// Companion reads the crew focus from the chat store, whose module-level
// listeners need the Tauri event bridge stubbed under jsdom.
const { heard } = vi.hoisted(() => ({ heard: [] as [string, (event: unknown) => void][] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, hear: (event: unknown) => void) => {
    heard.push([event, hear]);
    return Promise.resolve(() => {});
  }),
}));

import { Companion } from "./Companion";
import { ModalShell } from "./ModalShell";
import { ipc } from "../lib/ipc";
import { useChatStore } from "../stores/chatStore";
import { useSketchOfferStore } from "../stores/sketchOfferStore";

// Minimal stubs for child components so the test focuses on structure.
vi.mock("./CompanionContext",   () => ({ CompanionContext:   () => <div data-testid="ctx" />   }));
vi.mock("./CompanionHistory",   () => ({ CompanionHistory:   () => <div data-testid="hist" />  }));
vi.mock("./CompanionCrewJournal", () => ({ CompanionCrewJournal: () => null }));
vi.mock("./CompanionRun", () => ({ CompanionRun: () => <div data-testid="run" /> }));
vi.mock("./CompanionFileTree",  () => ({ CompanionFileTree:  () => <div data-testid="tree" />  }));
vi.mock("./review/AiReviewPanel", () => ({ AiReviewPanel: () => <div data-testid="ai-review" /> }));
vi.mock("./WorkContextPanel",   () => ({ WorkContextPanel:   () => <div data-testid="backlog" /> }));
vi.mock("./ElsewhereFooter",    () => ({ ElsewhereFooter:    () => <div data-testid="else" />  }));
vi.mock("./CompanionRuns",      () => ({ CompanionRuns:      () => <div data-testid="runs" />  }));
vi.mock("./CompanionReview",    () => ({ CompanionReview:    () => <div data-testid="review" /> }));
// The mission foot reads the mission's Logbook slice: a mission with work.
vi.mock("../hooks/useMissionLogbook", () => ({
  useMissionLogbook: () => ({
    missionId: "m1",
    loaded: true,
    row: { missionId: "m1", hoursSecs: 7800, costUsd: 3.93, savingsUsd: 1.1, runsCount: 1, messagesCount: 2 },
  }),
}));

// Base props with a workspace whose branch encodes a Jira key so
// resolveJiraProjectKey returns a non-null value → the Jira block renders.
const baseProps = {
  workspaceId: "w1",
  contextProps: { tokensUsed: 0, tokensLimit: 0, unstaged: 0, toolCalls: 0 },
  historyProps: { chats: [], activeChatId: null, onSelectChat: vi.fn(), onNewChat: vi.fn() },
  issueTrackerConfigured: true,
  workspace: {
    id: "w1", projectId: "p1", name: "x", task: "", branch: "feat/CLPNSNS-1",
    worktreePath: null, setupScript: "", status: "active",
    createdAt: "", lastActive: "", glyph: null, tint: null, testCommand: null,
    linkedIssueKey: null,
    fromBranch: null,
  },
  // jiraProjectKey drives resolveJiraProjectKey — set it so projectKey != null
  project: { id: "p1", name: "Test", path: "/tmp/repo", jiraProjectKey: "CLPNSNS", pinned: false, tint: null },
  collapsed: false,
};

describe("Companion cross-mode visibility of issue tracker block", () => {
  it("renders BacklogPanel in TALK when projectKey is resolved", () => {
    render(<Companion mode="talk" {...baseProps} />);
    expect(screen.getByTestId("backlog")).toBeInTheDocument();
  });

  it("renders BacklogPanel in RUN when projectKey is resolved", () => {
    render(<Companion mode="run" {...baseProps} />);
    expect(screen.getByTestId("backlog")).toBeInTheDocument();
  });

  it("renders BacklogPanel in REVIEW when projectKey is resolved", () => {
    render(<Companion mode="review" {...baseProps} />);
    expect(screen.getByTestId("backlog")).toBeInTheDocument();
  });

  it("shows 'Make it a project' in TALK only when onMakeProject is wired (a sketch)", () => {
    const { rerender } = render(<Companion mode="talk" {...baseProps} />);
    expect(screen.queryByText("Make it a project")).not.toBeInTheDocument();
    rerender(<Companion mode="talk" {...baseProps} onMakeProject={vi.fn()} />);
    expect(screen.getByText("Make it a project")).toBeInTheDocument();
  });

  it("hides all Jira panels when projectKey is null", () => {
    const propsWithNoKey = {
      ...baseProps,
      // No jiraProjectKey and branch has no Jira key → projectKey resolves to null
      workspace: {
        ...baseProps.workspace,
        branch: "main",
        linkedIssueKey: null,
        fromBranch: null,
      },
      project: { id: "p1", name: "Test", path: "/tmp/repo", jiraProjectKey: null, pinned: false, tint: null },
    };
    render(<Companion mode="talk" {...propsWithNoKey} />);
    expect(screen.queryByTestId("active")).not.toBeInTheDocument();
    expect(screen.queryByTestId("backlog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("else")).not.toBeInTheDocument();
  });
});

describe("Companion in Run", () => {
  it("shows Run's own content, not Talk's or a session inspector", async () => {
    render(<Companion mode="run" {...baseProps} />);
    // FadeSwap mounts the mode's content once the previous one has left.
    expect(await screen.findByTestId("run")).toBeInTheDocument();
    expect(screen.queryByTestId("ctx")).not.toBeInTheDocument();
    expect(screen.queryByTestId("hist")).not.toBeInTheDocument();
  });
});

describe("Companion chrome (Atelier, refined, #1352)", () => {
  it("sits on the window's ground under a header in the label voice, with no toggle of its own", () => {
    render(<Companion mode="talk" {...baseProps} />);
    const aside = screen.getByRole("complementary", { name: "Companion" });
    // Its own step of the surface ladder: a hair from the chrome toward the well.
    expect(aside).toHaveClass("bg-octo-companion", "border-l", "border-octo-hairline-soft");
    expect(aside.className).not.toMatch(/bg-octo-panel\b/);
    const label = screen.getByText("Companion");
    expect(label).toHaveClass("octo-label");
    // The toggle is the window bar's (and ⌘\): none here.
    expect(screen.queryByRole("button", { name: /collapse companion|hide the companion/i })).toBeNull();
  });

  it("folds to nothing: no strip, no expand control", () => {
    const { container } = render(<Companion mode="review" {...baseProps} collapsed />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("button", { name: /expand companion/i })).toBeNull();
  });

  it("scrolls its sections and keeps the mission foot pinned after them", () => {
    render(<Companion mode="talk" {...baseProps} />);
    const body = screen.getByTestId("companion-body");
    expect(body).toHaveClass("overflow-y-auto", "flex-1");
    expect(body).toContainElement(screen.getByTestId("hist"));
  });

  it("casts 'Make it a project' as the ceremonial CTA", () => {
    render(<Companion mode="talk" {...baseProps} onMakeProject={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Make it a project" })).toHaveAttribute("data-variant", "ceremonial");
  });
});

describe("Companion · the mission foot (#1352)", () => {
  for (const mode of ["talk", "run", "review", "direct"] as const) {
    it(`pins the foot in ${mode}, outside the scrolling sections, and opens the Logbook from it`, () => {
      const onOpenLogbook = vi.fn();
      render(<Companion mode={mode} {...baseProps} onOpenLogbook={onOpenLogbook} />);
      const foot = screen.getByTestId("companion-foot");
      expect(foot).toHaveTextContent("Worked 2h 10m");
      expect(foot).toHaveTextContent("$3.93");
      // A sibling of the scrolling body, after it: it stays put while the
      // sections scroll.
      const body = screen.getByTestId("companion-body");
      expect(body).not.toContainElement(foot);
      expect(foot.parentElement).toBe(screen.getByRole("complementary", { name: "Companion" }));
      expect(body.compareDocumentPosition(foot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(foot);
      expect(onOpenLogbook).toHaveBeenCalledTimes(1);
    });
  }

  it("draws no foot without a workspace", () => {
    render(<Companion mode="talk" {...baseProps} workspaceId={null} />);
    expect(screen.queryByTestId("companion-foot")).toBeNull();
  });
});

describe("the offer to make a sketch a project (#1950)", () => {
  const LINE = "This sketch is becoming a project. Nothing moves.";
  const turnEnded = (workspaceId: string, done = true) =>
    act(async () => heard.filter(([event]) => event === "chat://stream").forEach(([, hear]) => hear({ payload: { workspaceId, done, delta: "" } })));
  const ctas = () => screen.getAllByRole("button", { name: "Make it a project" });
  const inOffer = (el: HTMLElement) => !!el.closest('[data-tour="sketch-offer"]');

  let offered: ReturnType<typeof vi.spyOn>;
  let ask: ReturnType<typeof vi.spyOn>;
  const talk = (over: object = {}) => <Companion mode="talk" {...baseProps} onMakeProject={vi.fn()} {...over} />;
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useSketchOfferStore.setState({ waiting: {}, answered: {} });
    ask = vi.spyOn(ipc, "sketchToOffer").mockResolvedValue("p1");
    offered = vi.spyOn(ipc, "sketchOffered").mockResolvedValue(undefined as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const later = () => act(async () => void vi.advanceTimersByTime(1_100));
  /** A click as a browser does it: the press takes the focus, unless it is
   *  told not to. */
  const clickOn = (el: HTMLElement) => {
    if (fireEvent.mouseDown(el)) el.focus();
    fireEvent.click(el, { detail: 1 });
  };

  it("comes up at the top when a turn ends, the button with it, and is noted as made", async () => {
    render(<><input aria-label="composer" />{talk()}</>);
    screen.getByLabelText("composer").focus();
    // The live region is there before its words are, so they are read out.
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    await turnEnded("w1", false);
    expect(ask).not.toHaveBeenCalled();
    await turnEnded("w1");
    expect(ask).toHaveBeenCalledWith("w1");
    expect(region).toHaveTextContent(LINE);
    expect(screen.getByRole("status")).toBe(region);
    expect(ctas().map(inOffer)).toEqual([true]);
    expect(ctas()[0].compareDocumentPosition(screen.getByTestId("hist")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(offered.mock.calls).toEqual([["p1"]]);
    // It takes nothing from the person.
    expect(screen.getByLabelText("composer")).toHaveFocus();
  });

  it("goes for good on Not now, the button and the keyboard back at the foot", async () => {
    render(talk());
    await turnEnded("w1");
    const no = screen.getByRole("button", { name: "Not now" });
    no.focus();
    fireEvent.click(no);
    expect(ctas().map(inOffer)).toEqual([false]);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    await waitFor(() => expect(ctas()[0]).toHaveFocus());
    // The Enter that said no, still held, doesn't press what it moved to.
    expect(fireEvent.keyDown(ctas()[0], { key: "Enter", repeat: true })).toBe(false);
    for (const key of [{ key: "Enter" }, { key: "Tab", repeat: true }]) expect(fireEvent.keyDown(ctas()[0], key)).toBe(true);
    // The backend has it noted, so the next turn asks for nothing.
    ask.mockResolvedValue(null);
    await turnEnded("w1");
    await later();
    expect(ctas().map(inOffer)).toEqual([false]);
  });

  it("Not now by mouse leaves the keyboard where the person types", async () => {
    const onMakeProject = vi.fn();
    render(<><input aria-label="composer" />{talk({ onMakeProject })}</>);
    const composer = screen.getByLabelText("composer");
    composer.focus();
    await turnEnded("w1");
    clickOn(screen.getByRole("button", { name: "Not now" }));
    expect(ctas().map(inOffer)).toEqual([false]);
    await later();
    expect(composer).toHaveFocus();
    // Nor from the offer's own button, which has it after the dialog is cancelled.
    act(() => useSketchOfferStore.setState({ waiting: { p1: true } }));
    ctas()[0].focus();
    clickOn(screen.getByRole("button", { name: "Not now" }));
    await later();
    expect(ctas()[0]).not.toHaveFocus();
    expect(onMakeProject).not.toHaveBeenCalled();
  });

  it("isn't made again after an answer, though it couldn't be noted when it came up", async () => {
    offered.mockRejectedValueOnce("other: database is locked");
    render(talk());
    await turnEnded("w1");
    expect(offered).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(offered.mock.calls).toEqual([["p1"], ["p1"]]);
    // The backend still says it is time, as it would had both failed.
    await turnEnded("w1");
    await later();
    expect(ctas().map(inOffer)).toEqual([false]);
  });

  it("opens the same dialog the foot does, and stays until it is answered", async () => {
    const onMakeProject = vi.fn();
    const { rerender } = render(talk({ onMakeProject }));
    await turnEnded("w1");
    fireEvent.click(ctas()[0]);
    expect(onMakeProject).toHaveBeenCalledTimes(1);
    expect(ctas().map(inOffer)).toEqual([true]);
    // Made a project, there is nothing left to offer: it glides shut, as after
    // Not now, with its words still in it.
    rerender(talk({ onMakeProject: undefined }));
    expect(screen.queryByRole("button", { name: "Make it a project" })).toBeNull();
    const closing = document.querySelector('[data-tour="sketch-offer"]')!;
    expect(closing.closest<HTMLElement>("[aria-hidden=true]")!.style.gridTemplateRows).toBe("0fr");
    rerender(talk({ onMakeProject: undefined, project: { ...baseProps.project, id: "p2" } }));
    expect(document.querySelector('[data-tour="sketch-offer"]')).toBeNull();
  });

  it("waits, unseen and not noted, while the pointer, the keyboard or a dialog is there, or what it would come up over is scrolled away", async () => {
    render(talk());
    const aside = screen.getByRole("complementary", { name: "Companion" });
    const matches = vi.spyOn(aside, "matches").mockReturnValue(true);
    await turnEnded("w1");
    await later();
    expect(ctas().map(inOffer)).toEqual([false]);
    matches.mockReturnValue(false);
    ctas()[0].focus();
    await later();
    expect(ctas().map(inOffer)).toEqual([false]);
    ctas()[0].blur();
    const dialog = render(<ModalShell onClose={vi.fn()}><p>A dialog</p></ModalShell>);
    await later();
    expect(ctas().map(inOffer)).toEqual([false]);
    expect(offered).not.toHaveBeenCalled();
    dialog.unmount();
    const body = screen.getByTestId("companion-body");
    body.scrollTop = 40;
    await later();
    expect(ctas().map(inOffer)).toEqual([false]);
    expect(offered).not.toHaveBeenCalled();
    body.scrollTop = 0;
    await later();
    expect(ctas().map(inOffer)).toEqual([true]);
    expect(offered).toHaveBeenCalledTimes(1);
  });

  it("leaves a folded Companion folded, and is there when it opens", async () => {
    const { rerender, container } = render(talk({ collapsed: true }));
    await turnEnded("w1");
    await later();
    expect(container).toBeEmptyDOMElement();
    expect(offered).not.toHaveBeenCalled();
    rerender(talk());
    expect(ctas().map(inOffer)).toEqual([true]);
  });

  it("waits for its own sketch's Talk", async () => {
    const { rerender } = render(<Companion mode="run" {...baseProps} onMakeProject={vi.fn()} />);
    await turnEnded("w1");
    rerender(<Companion mode="run" {...baseProps} onMakeProject={vi.fn()} />);
    await later();
    rerender(talk({ project: { ...baseProps.project, id: "p2" } }));
    await later();
    // A sub-agent's journal takes the whole panel, this offer's place too.
    const row = { id: 1, workspaceId: "w1", role: "tool", content: JSON.stringify({ callId: "c1", toolName: "Agent", toolInput: { description: "Look" }, output: "", success: true }) };
    useChatStore.setState({ crewFocusByWs: { w1: "c1" }, messagesByWs: { w1: [row as never] } });
    rerender(talk());
    await later();
    expect(offered).not.toHaveBeenCalled();
    act(() => useChatStore.setState({ crewFocusByWs: {}, messagesByWs: {} }));
    await waitFor(() => expect(ctas().map(inOffer)).toEqual([true]));
    expect(offered.mock.calls).toEqual([["p1"]]);
  });
});
