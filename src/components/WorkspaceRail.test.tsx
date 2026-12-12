import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { WorkspaceRail, resolveAttention, shedsGitMeta, type ProjectGroup } from "./WorkspaceRail";
import { useCollisionStore } from "../stores/collisionStore";
import { collisionsByWorkspace } from "../lib/collisions";
import { useAttentionStore } from "../stores/attentionStore";
import { useMissionsStore } from "../stores/missionsStore";
import type { Workspace, Mission } from "../lib/types";
import { readable } from "../test-utils/readable";

function makeMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: "m-1",
    workspaceId: "ws-1",
    projectId: "proj-1",
    intent: "build",
    title: "t",
    status: "active",
    linkedIssueKey: null,
    gitIsolation: "worktree",
    execIsolation: "none",
    payload: "{}",
    createdAt: "2026-05-16T00:00:00Z",
    updatedAt: "2026-05-16T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    projectId: "proj-1",
    name: "Auth refactor",
    task: "",
    branch: "feat/auth",
    worktreePath: null,
    setupScript: "",
    status: "active",
    createdAt: "2026-05-16T00:00:00Z",
    lastActive: "2026-05-16T00:00:00Z",
    glyph: null,
    tint: null,
    linkedIssueKey: null,
    fromBranch: null,
    ...overrides,
  };
}

afterEach(() => {
  useAttentionStore.setState({ flagsByWs: {} });
  useMissionsStore.setState({ missionsByProjectId: {}, missionByWorkspaceId: {} });
  // Per-project fold state persists in localStorage; a folded project hides
  // its rows from the accessibility tree, so never let one test fold the next.
  localStorage.removeItem("railProjectCollapsed");
});

describe("WorkspaceRail", () => {
  it("renders one button per workspace", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
      makeWorkspace({ id: "c", name: "Gamma" }),
    ];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    const workspaceButtons = screen
      .getAllByRole("button")
      .filter((b) =>
        workspaces.some((ws) => ws.name === b.getAttribute("aria-label")),
      );
    expect(workspaceButtons).toHaveLength(workspaces.length);
  });

  it("renders the workspace monogram glyph", () => {
    const workspaces = [makeWorkspace({ name: "Hyperion" })];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="ws-1"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    expect(screen.getByText("H")).toBeInTheDocument();
  });

  it("calls onSelect with the workspace id on click", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
    ];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    const onSelect = vi.fn();
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={onSelect}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("B"));
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("calls onCustomize with the workspace id on right-click when no onContextMenu provided", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    const onCustomize = vi.fn();
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={onCustomize}
      />,
    );
    fireEvent.contextMenu(screen.getByText("A"));
    expect(onCustomize).toHaveBeenCalledWith("a");
  });

  it("calls onContextMenu with workspace id and coords on right-click when provided", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    const onContextMenu = vi.fn();
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        onContextMenu={onContextMenu}
      />,
    );
    fireEvent.contextMenu(screen.getByText("A"), { clientX: 50, clientY: 80 });
    expect(onContextMenu).toHaveBeenCalledWith("a", 50, 80);
  });

  it("renders at 280px expanded and at the slim rail's 44px when collapsed", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    const { container, rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    const aside = container.querySelector("aside");
    expect(aside).toHaveClass("w-[280px]");

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
      />,
    );
    expect(aside).toHaveClass("w-[44px]");
  });

  it("renders project headers as sans 13/500 index lines of 32px in expanded mode", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
    ];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Frontend", workspaces: [workspaces[0]] },
      { id: "proj-2", name: "Backend", workspaces: [workspaces[1]] },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );

    expect(screen.getByText("Frontend")).toBeInTheDocument();
    expect(screen.getByText("Backend")).toBeInTheDocument();

    const headers = screen.getAllByTestId("project-header");
    expect(headers).toHaveLength(2);

    // The project name is sans 13/500 (Atelier, refined: serif is for
    // headlines) — never a mono eyebrow, never uppercase. Ivory marks the
    // project holding the active workspace; every other project reads in sage.
    const frontend = headers.find((h) => h.textContent === "Frontend");
    expect(frontend).toHaveClass("text-[13px]", "font-medium");
    expect(frontend).not.toHaveClass("font-serif");
    expect(frontend).not.toHaveClass("uppercase");
    expect(frontend).toHaveClass("text-octo-ivory");
    const backend = headers.find((h) => h.textContent === "Backend");
    expect(backend).toHaveClass("font-medium");
    expect(backend).not.toHaveClass("font-serif");
    expect(backend).toHaveClass("text-octo-sage");
    // The line is 32px, a 6px card that takes `panel-2` under the pointer.
    for (const line of screen.getAllByTestId("project-line")) {
      expect(line).toHaveClass("h-8", "rounded-control", "hover:bg-octo-panel-2");
      expect(line.className).not.toMatch(/border/);
    }
  });

  it("middle-truncates a long project name and lets it take the line while the actions are hidden (E1)", () => {
    const name = "octopush-enterprise-monorepo";
    const projects: ProjectGroup[] = [
      { id: "proj-1", name, workspaces: [makeWorkspace({ id: "a", name: "Alpha" })] },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        onNewWorkspaceForProject={vi.fn()}
      />,
    );
    const header = screen.getByTestId("project-header");
    // A definite width for the MidTruncate box, never end-truncation.
    expect(header).toHaveClass("flex", "min-w-0", "flex-1");
    expect(header).not.toHaveClass("truncate");
    expect(header.querySelector(".octo-midtrunc-tail")).toHaveTextContent("prise-monorepo");
    // Full name in the DOM; the only extra glyph is the aria-hidden `…`.
    expect(readable(header)).toBe(name);
    // The fold control carries the full name as its tooltip.
    expect(screen.getByRole("button", { name, expanded: true })).toHaveAttribute(
      "title",
      `Collapse ${name}`,
    );
    // The hover actions and the open project's chevron take no width until
    // hover/focus reveals them.
    expect(screen.getByTestId("project-header-actions")).toHaveClass(
      "max-w-0",
      "group-hover/head:max-w-[60px]",
      "group-focus-within/head:max-w-[60px]",
    );
    expect(screen.getByTestId("project-header-chevron")).toHaveClass(
      "max-w-0",
      "group-hover/head:max-w-5",
    );
  });

  it("should hide project headers when collapsed", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
    ];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Frontend", workspaces: [workspaces[0]] },
      { id: "proj-2", name: "Backend", workspaces: [workspaces[1]] },
    ];
    const { rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );

    expect(screen.getByText("Frontend")).toBeInTheDocument();
    expect(screen.getByText("Backend")).toBeInTheDocument();

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
      />,
    );

    expect(screen.queryByText("Frontend")).not.toBeInTheDocument();
    expect(screen.queryByText("Backend")).not.toBeInTheDocument();
    // Collapsed, each cluster is headed by the project's mark, named for AT.
    expect(screen.getByRole("img", { name: "Frontend" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Backend" })).toBeInTheDocument();
  });

  it("shows a bare 20px glyph expanded and a 32px cell collapsed — no bordered tile in either", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Hyperion" })];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    const { rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );

    const expanded = screen.getByLabelText("Hyperion");
    expect(expanded.textContent).toBe("H");
    expect(expanded).toHaveClass("h-5", "w-5");
    expect(expanded.className).not.toMatch(/border/);

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
      />,
    );

    const cell = screen.getByLabelText("Hyperion");
    expect(cell.textContent).toBe("H");
    expect(cell).toHaveClass("h-8");
    expect(cell.className).not.toMatch(/border/);
  });

  it("should render workspace names only in expanded mode", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    const { rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );

    expect(screen.getByText("Alpha")).toBeInTheDocument();

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
      />,
    );

    // Collapsed, the name lives in the cell's accessible name (and the hover
    // flyout) — there is no visible text and no native title to double it.
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    const cell = screen.getByLabelText("Alpha");
    expect(cell).not.toHaveAttribute("title");
  });

  it("renders unboxed meta for ticket, ahead count, open PR and uncommitted changes", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha", linkedIssueKey: "GUIDE-42" }),
    ];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z" /* not active, so the dirty glyph can show */
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        gitSummaryByWs={{ a: { dirty: true, ahead: 90, behind: 0 } as never }}
        prByWs={{ a: { number: 7 } as never }}
      />,
    );
    expect(screen.getByText("GUIDE-42")).toBeInTheDocument();
    expect(screen.getByText("90")).toBeInTheDocument();
    expect(screen.getByTitle(/open pull request/i)).toBeInTheDocument();
    expect(screen.getByTitle("Uncommitted changes")).toBeInTheDocument();
    // No chip boxes anywhere in the row: the meta is plain mono ink.
    const row = screen.getByText("GUIDE-42").closest("div");
    expect(row?.className).not.toMatch(/border/);
  });

  it("middle-truncates mission names so names that differ only at the end stay apart", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Production deploy (octopush-api)" }),
      makeWorkspace({ id: "b", name: "Production deploy (octopush-web)" }),
    ];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    const { container } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    const tails = [...container.querySelectorAll(".octo-midtrunc-tail")].map((t) => t.textContent);
    // The seam's space starts the tail (kept by its `white-space: pre`).
    expect(tails).toEqual([" (octopush-api)", " (octopush-web)"]);
    // The full name stays the tooltip.
    expect(screen.getByTitle("Production deploy (octopush-api)")).toBeInTheDocument();
    // Short names take the plain path — no split.
    expect(container.querySelectorAll(".octo-midtrunc")).toHaveLength(2);
  });

  it("leaves every long rail name on its head's own ellipsis after a layout pass (#865)", () => {
    // The audit's stress names, plus one whose text the engine can't measure:
    // its throw must not strand the other heads at `text-overflow: clip`.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.classList.contains("octo-midtrunc-head") ? 80 : 0;
      return { left: 0, right: width, top: 0, bottom: 0, width, height: 0 } as DOMRect;
    });
    const realRangeRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = function (this: Range) {
      if (this.startContainer.textContent?.startsWith("Ü/ñ")) throw new Error("no layout");
      const w = (this.endOffset - this.startOffset) * 7;
      return { left: 0, right: w, top: 0, bottom: 0, width: w, height: 0 } as DOMRect;
    };
    try {
      const names = [
        "Production deploy (octopush-api)-1",
        "Ü/ñ émojis 🐙 and CJK 長い名前のパイプライン-5",
        "New Model Rollout with staged canaries and rollback-3",
      ];
      const workspaces = names.map((name, i) => makeWorkspace({ id: `w${i}`, name }));
      const projects: ProjectGroup[] = [
        { id: "proj-1", name: "octopush-enterprise-monorepo-with-a-very-long-name", workspaces },
      ];
      const { container } = render(
        <WorkspaceRail projects={projects} activeWorkspaceId="w0" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />,
      );
      act(() => frames.splice(0).forEach((cb) => cb(0)));
      const boxes = [...container.querySelectorAll(".octo-midtrunc")];
      expect(boxes).toHaveLength(4); // the project name and the three missions
      for (const box of boxes) {
        expect(box).not.toHaveAttribute("data-measuring");
        // The head is the one clipping span, and it clips with an ellipsis.
        expect(box.querySelector(".octo-midtrunc-head")).toBeInTheDocument();
        expect(box.querySelector(".octo-midtrunc-head")).not.toHaveClass("truncate");
      }
      expect(container.querySelectorAll(".octo-midtrunc[data-elided]")).toHaveLength(3);
    } finally {
      Range.prototype.getBoundingClientRect = realRangeRect;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("sheds the ahead/behind counts into the tooltip before a long name loses its tail", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "refactor-the-entire-authentication-flow-9" }),
      makeWorkspace({ id: "b", name: "Alpha" }),
    ];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        gitSummaryByWs={{
          a: { dirty: false, ahead: 3, behind: 1 } as never,
          b: { dirty: false, ahead: 2, behind: 0 } as never,
        }}
      />,
    );
    const [long, short] = screen.getAllByTestId("rail-git-rung");
    expect(long.className).toMatch(/octo-demote-shed/);
    expect(
      screen.getByTitle(
        "refactor-the-entire-authentication-flow-9 · 3 commits ahead · 1 commit behind",
      ),
    ).toBeInTheDocument();
    // A short name keeps its counts on the row and out of its tooltip.
    expect(short.className).not.toMatch(/octo-demote-shed/);
    expect(screen.getByTitle("Alpha")).toBeInTheDocument();
  });

  it("hides the dirty glyph on the active row (the ContextHeader carries it there)", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        gitSummaryByWs={{ a: { dirty: true, ahead: 0, behind: 0 } as never }}
      />,
    );
    expect(screen.queryByTitle("Uncommitted changes")).not.toBeInTheDocument();
  });

  it("shows project aggregates only while the project is folded", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
    ];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        gitSummaryByWs={{ a: { dirty: true } as never, b: { dirty: true } as never }}
        prByWs={{ a: { number: 1 } as never }}
      />,
    );
    // Expanded: the rows already show it, so the header stays quiet (the
    // aggregate line is mounted for the fade but hidden from everyone).
    const dirtyAgg = screen.getByTitle(/2 missions with uncommitted changes/i);
    const prAgg = screen.getByTitle(/1 open pr/i);
    const line = dirtyAgg.parentElement!;
    expect(line).toHaveAttribute("aria-hidden", "true");
    expect(line).toHaveClass("opacity-0", "max-w-0"); // takes no width while open
    expect(line.textContent).toContain("2 missions");
    expect(prAgg.parentElement).toBe(line);

    // Fold the project from its name — the one keyboard-reachable control
    // (the chevron is pointer decoration): the aggregates are what remains of
    // the hidden rows.
    const nameToggle = screen.getByRole("button", { name: "Project", expanded: true });
    fireEvent.click(nameToggle);
    expect(nameToggle).toHaveAttribute("aria-expanded", "false");
    expect(nameToggle).toHaveAttribute("title", "Expand Project");
    expect(line).toHaveAttribute("aria-hidden", "false");
    expect(line).toHaveClass("opacity-100");
    // Exactly one tab stop folds a project: the chevron is aria-hidden and not a button.
    expect(screen.queryByRole("button", { name: /Collapse Project|Expand Project/ })).not.toBeInTheDocument();
  });

  it("does not offer folding while a filter holds every project open, and never flips stored state", () => {
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces: [makeWorkspace({ id: "a", name: "Alpha" })] },
    ];
    render(
      <WorkspaceRail projects={projects} activeWorkspaceId="a" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />,
    );
    // Fold, then filter: the project is forced open for the hits.
    fireEvent.click(screen.getByRole("button", { name: "Project", expanded: true }));
    expect(screen.getByRole("button", { name: "Project", expanded: false })).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Find a project, group or mission" });
    fireEvent.change(input, { target: { value: "al" } });
    const header = screen.getByRole("button", { name: "Project" });
    expect(header).not.toHaveAttribute("aria-expanded");
    expect(header).not.toHaveAttribute("title");
    expect(screen.getByLabelText("Alpha")).toBeInTheDocument(); // the row is shown (its name is split by the wash)
    expect(screen.queryByTitle(/Collapse Project|Expand Project/)).not.toBeInTheDocument();
    // Clicking the name while filtering is a no-op on the stored fold state…
    fireEvent.click(header);
    fireEvent.change(input, { target: { value: "" } });
    // …so clearing the filter restores the fold exactly as it was left.
    expect(screen.getByRole("button", { name: "Project", expanded: false })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("railProjectCollapsed") ?? "{}")).toEqual({ "proj-1": true });
  });

  it("marks the active row with the brass edge, the raised panel card and aria-current", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
    ];
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );

    const alpha = screen.getByLabelText("Alpha");
    expect(alpha).toHaveAttribute("aria-current", "location");
    const row = alpha.parentElement!;
    // The rail's one raised card (Atelier, refined): `panel`, `--lift-soft`,
    // a 6px corner, and no border.
    expect(row).toHaveClass("bg-octo-panel", "shadow-[var(--lift-soft)]", "rounded-control");
    expect(row.className).not.toMatch(/brass-ghost|border/);
    expect(row.querySelector(".bg-octo-brass")).not.toBeNull();

    // A non-active row carries neither brass nor its tint on the edge.
    const beta = screen.getByLabelText("Beta");
    expect(beta).not.toHaveAttribute("aria-current");
    const betaRow = beta.parentElement!;
    expect(betaRow).not.toHaveClass("bg-octo-panel");
    expect(betaRow).toHaveClass("hover:bg-octo-panel-2");
    expect(betaRow.querySelector(".bg-octo-brass")).toBeNull();
    expect(betaRow.querySelector(".bg-transparent")).not.toBeNull();
  });

  it("shows the marching processing bar when a workspace is running", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    const { container, rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        runningByWs={{}}
      />,
    );
    // Not running → no processing bar.
    expect(container.querySelector("[data-running-bar]")).toBeNull();

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        runningByWs={{ a: true }}
      />,
    );
    // Running → the marching bar appears, and the tooltip reflects it.
    expect(container.querySelector("[data-running-bar]")).not.toBeNull();
    expect(screen.getByTitle(/Alpha — working/i)).toBeInTheDocument();
  });

  it("suppresses the attention pulse while a workspace is running (mutually exclusive)", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    useAttentionStore.setState({ flagsByWs: { a: { kind: "chat", at: Date.now() } } });

    const { container, rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        runningByWs={{}}
      />,
    );
    // Flag present, not running → the monogram pulses.
    expect(container.querySelector(".animate-attention-pulse")).not.toBeNull();

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        runningByWs={{ a: true }}
      />,
    );
    // Running wins: the bar marches, the pulse is gone.
    expect(container.querySelector("[data-running-bar]")).not.toBeNull();
    expect(container.querySelector(".animate-attention-pulse")).toBeNull();
  });

  it("marches in the collapsed rail too, so running suppresses the pulse there as well", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    useAttentionStore.setState({ flagsByWs: { a: { kind: "chat", at: Date.now() } } });

    const { container } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
        runningByWs={{ a: true }}
      />,
    );
    // The collapsed cell has the same identity edge, so the same rule holds.
    expect(container.querySelector("[data-running-bar]")).not.toBeNull();
    expect(container.querySelector(".animate-attention-pulse")).toBeNull();
  });

  it("pulses exactly one workspace — the one waiting longest — and dots the rest", () => {
    const workspaces = [
      makeWorkspace({ id: "a", name: "Alpha" }),
      makeWorkspace({ id: "b", name: "Beta" }),
      makeWorkspace({ id: "c", name: "Gamma" }),
    ];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    useAttentionStore.setState({
      flagsByWs: {
        a: { kind: "chat", at: 2_000 },
        b: { kind: "terminal", at: 1_000 }, // oldest → the beacon
        c: { kind: "chat", at: 3_000 },
      },
    });
    const { container } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    const pulsing = container.querySelectorAll(".animate-attention-pulse");
    expect(pulsing).toHaveLength(1);
    expect(pulsing[0]).toHaveAttribute("aria-label", "Beta — needs attention");
    // The other two carry the static brass dot, never a second pulse.
    expect(screen.getAllByRole("img", { name: "Needs your attention" })).toHaveLength(2);
    expect(screen.getByLabelText("Alpha — needs attention")).toBeInTheDocument();
    expect(screen.getByTitle(/Gamma — needs your attention \(chat\)/)).toBeInTheDocument();
  });

  it("never signals attention on the active workspace", () => {
    const workspaces = [makeWorkspace({ id: "a", name: "Alpha" })];
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces }];
    useAttentionStore.setState({ flagsByWs: { a: { kind: "chat", at: 1 } } });
    const { container } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    expect(container.querySelector(".animate-attention-pulse")).toBeNull();
    expect(screen.queryByRole("img", { name: "Needs your attention" })).not.toBeInTheDocument();
  });

  it("carries the mission posture in the monogram's tooltip — no glyph slot", () => {
    useMissionsStore.setState({
      missionsByProjectId: {},
      missionByWorkspaceId: {
        "ws-1": makeMission({
          workspaceId: "ws-1",
          intent: "probe",
          gitIsolation: "readonly",
          execIsolation: "sandbox",
        }),
      },
    });
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces: [makeWorkspace({ id: "ws-1", name: "Alpha" })] },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="ws-1"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    // A probe reads as a spike; the stored intent stays `probe`.
    const monogram = screen.getByTitle("spike mission · read-only · sandboxed");
    expect(monogram).toBe(screen.getByLabelText("Alpha"));
    expect(monogram.textContent).toBe("A");
    expect(monogram.querySelectorAll("svg")).toHaveLength(0);
  });

  it("folds the qualifiers into the posture only when they apply", () => {
    useMissionsStore.setState({
      missionsByProjectId: {},
      missionByWorkspaceId: {
        "ws-1": makeMission({ workspaceId: "ws-1", intent: "fix" }),
        "ws-2": makeMission({ id: "m-2", workspaceId: "ws-2", intent: "build", execIsolation: "sandbox" }),
      },
    });
    const projects: ProjectGroup[] = [
      {
        id: "proj-1",
        name: "Project",
        workspaces: [
          makeWorkspace({ id: "ws-1", name: "Alpha" }),
          makeWorkspace({ id: "ws-2", name: "Beta" }),
          makeWorkspace({ id: "ws-3", name: "Gamma" }),
        ],
      },
    ];
    render(
      <WorkspaceRail projects={projects} activeWorkspaceId="ws-1" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />,
    );
    expect(screen.getByTitle("fix mission")).toBe(screen.getByLabelText("Alpha"));
    expect(screen.getByTitle("build mission · sandboxed")).toBe(screen.getByLabelText("Beta"));
    // No mission → no tooltip at all on the glyph (the name sits right beside it).
    expect(screen.getByLabelText("Gamma")).not.toHaveAttribute("title");
  });

  it("shows the 'No missions yet' empty state for a project with no rows", () => {
    const projects: ProjectGroup[] = [{ id: "proj-1", name: "Project", workspaces: [] }];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId={null}
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    expect(screen.getByText("No missions yet")).toBeInTheDocument();
  });

  it("puts 'Add a project' in the head line as the one icon action, expanded and collapsed", () => {
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Project", workspaces: [makeWorkspace({ id: "a", name: "Alpha" })] },
    ];
    const onAddProject = vi.fn();
    const { rerender } = render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        onAddProject={onAddProject}
      />,
    );
    const add = screen.getByLabelText("Add a project");
    expect(add).toHaveAttribute("title", "Add a project");
    expect(add).toHaveAttribute("data-tour", "rail-add-project");
    expect(add.textContent).toBe(""); // icon only — no "Add a project" label text
    fireEvent.click(add);
    expect(onAddProject).toHaveBeenCalledTimes(1);

    rerender(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
        onAddProject={onAddProject}
      />,
    );
    fireEvent.click(screen.getByLabelText("Add a project"));
    expect(onAddProject).toHaveBeenCalledTimes(2);
  });

  it("filters projects and missions from the search line, washing the hit", () => {
    const projects: ProjectGroup[] = [
      {
        id: "proj-1",
        name: "Frontend",
        workspaces: [
          makeWorkspace({ id: "a", name: "Alpha" }),
          makeWorkspace({ id: "b", name: "Gamma" }),
        ],
      },
      { id: "proj-2", name: "Backend", workspaces: [makeWorkspace({ id: "c", name: "Delta" })] },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Find a project, group or mission" });
    expect(input).toHaveAttribute("placeholder", "Find a project or mission");

    fireEvent.change(input, { target: { value: "amm" } });
    // Only Gamma survives; Backend (no hit anywhere) leaves the rail.
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
    expect(screen.queryByText("Backend")).not.toBeInTheDocument();
    expect(screen.getByText("Frontend")).toBeInTheDocument();
    const hit = screen.getByTestId("rail-hit");
    expect(hit.textContent).toBe("amm");
    expect(screen.getByLabelText("Gamma")).toBeInTheDocument();

    // A project-name hit keeps all of that project's missions.
    fireEvent.change(input, { target: { value: "back" } });
    expect(screen.getByText("Delta")).toBeInTheDocument();
    expect(screen.queryByText("Frontend")).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.getByText("Nothing matches")).toBeInTheDocument();

    // Regex metacharacters are literal, and the hit is located on the name
    // itself (never on a lowercased copy whose length can differ).
    fireEvent.change(input, { target: { value: "c++ (" } });
    expect(screen.getByText("Nothing matches")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "ALPH" } });
    expect(screen.getByTestId("rail-hit").textContent).toBe("Alph");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("");
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Delta")).toBeInTheDocument();
  });

  it("names the ⌘N jump in the row tooltip only for rows the owner mapped", () => {
    const projects: ProjectGroup[] = [
      {
        id: "proj-1",
        name: "Project",
        workspaces: [makeWorkspace({ id: "a", name: "Alpha" }), makeWorkspace({ id: "b", name: "Beta" })],
      },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="a"
        onSelect={vi.fn()}
        isCollapsed={false}
        onCustomize={vi.fn()}
        shortcutByWs={{ a: "⌘1" }}
      />,
    );
    expect(screen.getByTitle("Alpha (⌘1)")).toBeInTheDocument();
    expect(screen.getByTitle("Beta")).toBeInTheDocument();
  });

  it("opens a flyout with project · name · status · ⌘N on a collapsed cell, and lets it go on leave", () => {
    vi.useFakeTimers();
    try {
      const projects: ProjectGroup[] = [
        {
          id: "proj-1",
          name: "Frontend",
          workspaces: [makeWorkspace({ id: "a", name: "Alpha", linkedIssueKey: "GUIDE-7" })],
        },
      ];
      render(
        <WorkspaceRail
          projects={projects}
          activeWorkspaceId="z"
          onSelect={vi.fn()}
          isCollapsed={true}
          onCustomize={vi.fn()}
          gitSummaryByWs={{ a: { dirty: true, ahead: 2, behind: 0 } as never }}
          prByWs={{ a: { number: 3 } as never }}
          shortcutByWs={{ a: "⌘1" }}
        />,
      );
      expect(screen.queryByTestId("rail-flyout-a")).not.toBeInTheDocument();

      const cell = screen.getByLabelText("Alpha");
      fireEvent.mouseEnter(cell.parentElement!);
      const fly = screen.getByTestId("rail-flyout-a");
      expect(fly).toHaveClass("octo-menu-enter");
      expect(fly.textContent).toContain("Frontend");
      expect(fly.textContent).toContain("Alpha");
      expect(fly.textContent).toContain("GUIDE-7 · ↑2 · PR open · uncommitted changes");
      expect(fly.textContent).toContain("⌘1");

      // Leaving starts a short grace period; re-entering the flyout cancels it.
      fireEvent.mouseLeave(cell.parentElement!);
      fireEvent.mouseEnter(fly);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.getByTestId("rail-flyout-a")).toBeInTheDocument();

      fireEvent.mouseLeave(fly);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.queryByTestId("rail-flyout-a")).not.toBeInTheDocument();

      // Keyboard focus opens it too; blurring out of the cell closes it at once.
      fireEvent.focus(cell);
      expect(screen.getByTestId("rail-flyout-a")).toBeInTheDocument();
      fireEvent.blur(cell.parentElement!, { relatedTarget: document.body });
      expect(screen.queryByTestId("rail-flyout-a")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a keyboard-opened flyout while the pointer wanders, until the cell blurs", () => {
    vi.useFakeTimers();
    try {
      const projects: ProjectGroup[] = [
        { id: "proj-1", name: "Frontend", workspaces: [makeWorkspace({ id: "a", name: "Alpha" })] },
      ];
      render(
        <WorkspaceRail projects={projects} activeWorkspaceId="z" onSelect={vi.fn()} isCollapsed={true} onCustomize={vi.fn()} />,
      );
      const cell = screen.getByRole("button", { name: "Alpha" });
      // Real focus (so `document.activeElement` is the cell) plus the React
      // focus event jsdom's `focus()` does not always deliver.
      cell.focus();
      fireEvent.focus(cell);
      expect(document.activeElement).toBe(cell);
      expect(screen.getByTestId("rail-flyout-a")).toBeInTheDocument();
      fireEvent.mouseLeave(cell.parentElement!);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.getByTestId("rail-flyout-a")).toBeInTheDocument();
      fireEvent.blur(cell.parentElement!, { relatedTarget: document.body });
      expect(screen.queryByTestId("rail-flyout-a")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing about git in the flyout until the summary has arrived — never a false 'clean'", () => {
    const projects: ProjectGroup[] = [
      {
        id: "proj-1",
        name: "Frontend",
        workspaces: [makeWorkspace({ id: "a", name: "Alpha" }), makeWorkspace({ id: "b", name: "Beta" })],
      },
    ];
    render(
      <WorkspaceRail
        projects={projects}
        activeWorkspaceId="z"
        onSelect={vi.fn()}
        isCollapsed={true}
        onCustomize={vi.fn()}
        gitSummaryByWs={{ b: { dirty: false, ahead: 0, behind: 0 } as never }}
      />,
    );
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Alpha" }).parentElement!);
    expect(screen.getByTestId("rail-flyout-a").textContent).not.toContain("clean");
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Beta" }).parentElement!);
    expect(screen.getByTestId("rail-flyout-b").textContent).toContain("clean");
  });

  it("keeps the flyout inside the viewport when the cell sits near the window's bottom", () => {
    const projects: ProjectGroup[] = [
      { id: "proj-1", name: "Frontend", workspaces: [makeWorkspace({ id: "a", name: "Alpha" })] },
    ];
    render(
      <WorkspaceRail projects={projects} activeWorkspaceId="z" onSelect={vi.fn()} isCollapsed={true} onCustomize={vi.fn()} />,
    );
    const cell = screen.getByRole("button", { name: "Alpha" });
    // jsdom has no layout: fake a cell 20px above the bottom and a 64px panel.
    const innerHeight = window.innerHeight;
    cell.getBoundingClientRect = () =>
      ({ top: innerHeight - 20, bottom: innerHeight + 12, left: 0, right: 44, width: 44, height: 32 }) as DOMRect;
    const proto = HTMLDivElement.prototype;
    const original = proto.getBoundingClientRect;
    proto.getBoundingClientRect = function (this: HTMLDivElement) {
      if (this.dataset.testid === "rail-flyout-a") return { height: 64, width: 212 } as DOMRect;
      return original.call(this);
    };
    try {
      fireEvent.focus(cell);
      const fly = screen.getByTestId("rail-flyout-a");
      expect(parseFloat(fly.style.top)).toBeLessThanOrEqual(innerHeight - 64 - 8);
      expect(fly.style.left).toBe("52px");
    } finally {
      proto.getBoundingClientRect = original;
    }
  });
});

describe("resolveAttention — the rail's single beacon", () => {
  const projects: ProjectGroup[] = [
    {
      id: "p",
      name: "P",
      workspaces: [
        makeWorkspace({ id: "a", name: "A" }),
        makeWorkspace({ id: "b", name: "B" }),
        makeWorkspace({ id: "c", name: "C" }),
      ],
    },
  ];

  it("is empty with no flags", () => {
    expect(resolveAttention(projects, {}, null, {})).toEqual({});
  });

  it("gives the beacon to the oldest flag and a dot to every other", () => {
    const out = resolveAttention(
      projects,
      { a: { kind: "chat", at: 30 }, b: { kind: "chat", at: 10 }, c: { kind: "chat", at: 20 } },
      null,
      {},
    );
    expect(out).toEqual({ a: "dot", b: "beacon", c: "dot" });
  });

  it("measures the wait from `since` (the first ping), never from the latest `at`", () => {
    const out = resolveAttention(
      projects,
      { a: { kind: "chat", at: 50, since: 5 }, b: { kind: "chat", at: 10 } },
      null,
      {},
    );
    // a rang again recently (at 50) but has been waiting since 5 — it keeps the beacon.
    expect(out).toEqual({ a: "beacon", b: "dot" });
  });

  it("skips the active workspace and running ones, handing the beacon on", () => {
    const flags = { a: { kind: "chat" as const, at: 1 }, b: { kind: "chat" as const, at: 2 }, c: { kind: "chat" as const, at: 3 } };
    expect(resolveAttention(projects, flags, "a", { b: true })).toEqual({ c: "beacon" });
    expect(resolveAttention(projects, flags, "a", {})).toEqual({ b: "beacon", c: "dot" });
  });

  it("ignores flags for workspaces that are not in the rail", () => {
    expect(resolveAttention(projects, { ghost: { kind: "chat", at: 1 } }, null, {})).toEqual({});
  });
});

describe("WorkspaceRail — collision radar (#732)", () => {
  afterEach(() => {
    useCollisionStore.getState().reset();
  });

  const projects = (): ProjectGroup[] => [
    {
      id: "proj-1",
      name: "Project",
      workspaces: [
        makeWorkspace({ id: "a", name: "auth-flow" }),
        makeWorkspace({ id: "b", name: "refund-webhooks" }),
        makeWorkspace({ id: "c", name: "docs" }),
      ],
    },
  ];
  const seed = (severity: "overlap" | "conflict" | "lockfile") =>
    useCollisionStore.setState({
      byWorkspace: collisionsByWorkspace([
        {
          a: "a",
          aName: "auth-flow",
          b: "b",
          bName: "refund-webhooks",
          files: severity === "lockfile" ? ["yarn.lock"] : ["src/billing/limits.ts", "src/billing/plan.ts"],
          truncated: 0,
          conflictingTruncated: 0,
          conflictingFiles: severity === "conflict" ? ["src/billing/limits.ts"] : [],
          severity,
          confirmed: severity !== "lockfile",
        },
      ]),
    });

  it("shows nothing when no workspaces overlap", () => {
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="c" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />);
    expect(document.querySelectorAll('[data-tour="rail-collision"]')).toHaveLength(0);
  });

  it("marks both overlapping workspaces in amber, naming the other and the files", () => {
    seed("overlap");
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="c" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />);
    const marks = document.querySelectorAll('[data-tour="rail-collision"]');
    expect(marks).toHaveLength(2);
    const onA = screen.getByTitle(
      "Overlaps refund-webhooks · 2 files: src/billing/limits.ts, src/billing/plan.ts",
    );
    expect(onA).toHaveAttribute("role", "img");
    expect(onA.className).toContain("text-octo-warning");
    expect(onA.className).not.toContain("brass");
    expect(screen.getByTitle(/^Overlaps auth-flow · 2 files/)).toBeInTheDocument();
  });

  it("a confirmed conflict turns the mark rouge", () => {
    seed("conflict");
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="c" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />);
    const mark = screen.getByTitle("Will conflict with refund-webhooks in 1 file: src/billing/limits.ts");
    expect(mark.className).toContain("text-octo-rouge");
  });

  it("a lockfile-only overlap stays quiet", () => {
    seed("lockfile");
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="c" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />);
    expect(document.querySelectorAll('[data-tour="rail-collision"]')).toHaveLength(0);
  });

  it("never takes the beacon", () => {
    seed("conflict");
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="c" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />);
    expect(document.querySelectorAll(".animate-attention-pulse")).toHaveLength(0);
  });

  it("counts the mark in the row's demotion ladder", () => {
    const meta = { ahead: 3, behind: 1, ticketKey: "OCT-123" };
    // 13 characters: fits beside the counts alone, not beside the mark too.
    const name = "refund-events";
    expect(shedsGitMeta(name, meta)).toBe(false);
    expect(shedsGitMeta(name, { ...meta, collision: true })).toBe(true);
  });
});

describe("WorkspaceRail — the foot's Settings (#1352)", () => {
  const projects = (): ProjectGroup[] => [{ id: "proj-1", name: "Project", workspaces: [makeWorkspace({ id: "a", name: "Alpha" })] }];

  it("opens Settings from the foot of the open rail, named with its key", () => {
    const onOpenSettings = vi.fn();
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="a" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} onOpenSettings={onOpenSettings} />);
    const gear = screen.getByRole("button", { name: "Settings ⌘," });
    expect(gear).toHaveAttribute("title", "Settings ⌘,");
    expect(gear).toHaveAttribute("data-tour", "rail-settings");
    // Pinned under the list: the aside's last child before any menu.
    expect(gear.closest("aside")?.lastElementChild?.contains(gear)).toBe(true);
    fireEvent.click(gear);
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("keeps it on the folded rail too", () => {
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="a" onSelect={vi.fn()} isCollapsed onCustomize={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Settings ⌘," })).toBeInTheDocument();
  });

  it("shows no gear when the owner gives no way to open Settings", () => {
    render(<WorkspaceRail projects={projects()} activeWorkspaceId="a" onSelect={vi.fn()} isCollapsed={false} onCustomize={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Settings ⌘," })).toBeNull();
  });
});
