import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
// Companion reads the crew focus from the chat store, whose module-level
// listeners need the Tauri event bridge stubbed under jsdom.
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

import { Companion } from "./Companion";

// Minimal stubs for child components so the test focuses on structure.
vi.mock("./CompanionContext",   () => ({ CompanionContext:   () => <div data-testid="ctx" />   }));
vi.mock("./CompanionHistory",   () => ({ CompanionHistory:   () => <div data-testid="hist" />  }));
vi.mock("./CompanionCrewJournal", () => ({ CompanionCrewJournal: () => null }));
vi.mock("./CompanionRun", () => ({ CompanionRun: () => <div data-testid="run" /> }));
vi.mock("./CompanionFileTree",  () => ({ CompanionFileTree:  () => <div data-testid="tree" />  }));
vi.mock("./review/AiReviewPanel", () => ({ AiReviewPanel: () => <div data-testid="ai-review" /> }));
vi.mock("./WorkContextPanel",   () => ({ WorkContextPanel:   () => <div data-testid="backlog" /> }));
vi.mock("./ElsewhereFooter",    () => ({ ElsewhereFooter:    () => <div data-testid="else" />  }));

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

  it("shows 'Make it a project' in TALK only when onMakeProject is wired (Sketchbook)", () => {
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
    expect(aside).toHaveClass("bg-octo-bg", "border-l", "border-octo-hairline-soft");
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
