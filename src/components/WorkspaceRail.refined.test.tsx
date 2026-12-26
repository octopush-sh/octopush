/**
 * The rail restyled for Atelier, refined (#1352, PR 3; spec §3.4): its
 * ground, the find field, the lines as 6px cards, the voices (sans project
 * lines, mono monograms, label-voice flyout), the project's "+", the slim
 * rail's cells and the foot (Recently closed and Settings). Behaviour is
 * covered by the other WorkspaceRail suites; these pin the look and the foot.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WorkspaceRail, type ProjectGroup } from "./WorkspaceRail";
import { useAttentionStore } from "../stores/attentionStore";
import { TINTS } from "../lib/monogram";
import type { ProjectInfo, Workspace } from "../lib/types";

function ws(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "a",
    projectId: "proj-1",
    name: "Alpha",
    task: "",
    branch: "feat/alpha",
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

function closed(id: string, name: string): ProjectInfo {
  return { id, name, path: `/tmp/${id}`, jiraProjectKey: null, pinned: false, tint: null };
}

const PROJECTS = (): ProjectGroup[] => [
  { id: "proj-1", name: "sample-shop", workspaces: [ws({ id: "a", name: "Alpha" }), ws({ id: "b", name: "Beta" })] },
  { id: "proj-2", name: "sketchbook", workspaces: [ws({ id: "c", projectId: "proj-2", name: "Gamma" })] },
];

afterEach(() => {
  useAttentionStore.setState({ flagsByWs: {} });
  localStorage.removeItem("railProjectCollapsed");
});

function Rail(props: Partial<React.ComponentProps<typeof WorkspaceRail>> = {}) {
  return (
    <WorkspaceRail
      projects={PROJECTS()}
      activeWorkspaceId="a"
      onSelect={vi.fn()}
      onCustomize={vi.fn()}
      isCollapsed={false}
      {...props}
    />
  );
}

describe("a sketch's line (#1950)", () => {
  it("carries the mute Sketch label, and no other project does", () => {
    const [shop, idea] = PROJECTS();
    render(<Rail projects={[shop, { ...idea, name: "habit-tracker", sketch: true }]} />);
    const labels = screen.getAllByText("Sketch");
    expect(labels).toHaveLength(1);
    expect(labels[0]).toHaveClass("octo-label");
    expect(labels[0].className).not.toMatch(/brass/);
    const line = screen.getByRole("button", { name: /habit-tracker.*Sketch/, expanded: true });
    expect(labels[0].closest("button")).toBe(line);
    // Folded, it leaves its place to the counts.
    expect(labels[0]).toHaveClass("opacity-100");
    fireEvent.click(line);
    expect(labels[0]).toHaveClass("max-w-0", "opacity-0");
    expect(labels[0]).toHaveAttribute("aria-hidden", "true");
  });
});

describe("the rail's ground and head", () => {
  it("sits on the chrome with a soft hairline toward the canvas", () => {
    const { container } = render(<Rail />);
    const aside = container.querySelector("aside")!;
    expect(aside).toHaveClass("bg-octo-chrome", "border-r", "border-octo-hairline-soft");
    expect(aside).not.toHaveClass("bg-octo-panel");
  });

  it("finds from a 28px well on panel-2 with a sans placeholder and the one focus ring", () => {
    render(<Rail />);
    const input = screen.getByRole("textbox", { name: "Find a project, group or mission" });
    expect(input).toHaveAttribute("placeholder", "Find a project or mission");
    expect(input.className).not.toMatch(/font-serif/);
    const well = input.closest("label")!;
    expect(well).toHaveAttribute("data-tour", "rail-search");
    expect(well).toHaveClass("h-7", "rounded-control", "bg-octo-panel-2");
    expect(well.className).toMatch(/focus-within:outline-octo-brass/);
    // No bottom hairline any more: the well is its own boundary.
    expect(well.className).not.toMatch(/border-b/);
  });

  it("casts the state filter as the head's icon button; a picked state turns its icon brass and names it", () => {
    render(<Rail />);
    const filter = screen.getByRole("button", { name: "Show missions by state" });
    expect(filter).toHaveAttribute("data-tour", "rail-state-filter");
    expect(filter).toHaveClass("h-7", "rounded-control", "text-octo-mute");
    fireEvent.click(filter);
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Idle/ }));
    const picked = screen.getByRole("button", { name: "Showing missions: Idle" });
    expect(picked).toHaveTextContent("Idle");
    expect(picked.querySelector("svg")).toHaveClass("text-octo-brass");
  });
});

describe("the lines", () => {
  it("draws every line as a 6px card under one ring, drawn by the line for its own control", () => {
    render(<Rail />);
    const row = screen.getByLabelText("Alpha").parentElement!;
    expect(row).toHaveClass("octo-rail-line", "rounded-control", "h-8");
    // The monogram and the name stand for the row: they draw no ring of
    // their own, the line does (`.octo-rail-line` in styles.css).
    expect(screen.getByLabelText("Alpha")).toHaveClass("octo-rail-primary");
    expect(row.querySelector("[data-rail-mission]")).toHaveClass("octo-rail-primary");
    const line = screen.getAllByTestId("project-line")[0];
    expect(line).toHaveClass("octo-rail-line");
    expect(line.querySelector("[data-rail-project-line]")).toHaveClass("octo-rail-primary");
  });

  it("indents the missions 10px under their project line, a short brass edge inside the raised card", () => {
    render(<Rail activeWorkspaceId="a" />);
    const row = screen.getByLabelText("Alpha").parentElement!;
    expect(row).toHaveClass("ml-2.5", "pl-2.5", "bg-octo-panel", "shadow-[var(--lift-soft)]");
    const edge = row.querySelector<HTMLElement>(".bg-octo-brass")!;
    // Inset from the card's own left edge and rounded, so it reads as part of
    // the card (owner feedback on v0.4.169): 4px in, a 16px bar.
    expect(edge).toHaveClass("absolute", "w-[2px]", "rounded-full");
    expect(edge).not.toHaveClass("left-0");
    expect(edge.style.left).toBe("4px");
    expect(edge.style.top).toBe("8px");
    expect(edge.style.bottom).toBe("8px");
  });

  it("insets the marching edge of a working row the same way", () => {
    render(<Rail activeWorkspaceId="a" runningByWs={{ a: true }} />);
    const bar = document.querySelector<HTMLElement>("[data-running-bar]")!;
    expect(bar).toHaveClass("rail-bar-running", "rounded-full");
    expect(bar.style.left).toBe("4px");
    expect(bar.style.top).toBe("8px");
    expect(bar.style.bottom).toBe("8px");
  });

  it("sets the monogram in mono, in its tint", () => {
    render(<Rail projects={[{ id: "proj-1", name: "sample-shop", workspaces: [ws({ tint: "verdigris" })] }]} />);
    const glyph = screen.getByLabelText("Alpha");
    expect(glyph).toHaveTextContent("A");
    expect(glyph).toHaveClass("font-mono");
    expect(glyph).not.toHaveClass("font-serif");
    expect(glyph.getAttribute("style")).toMatch(/color/);
  });

  it("draws an untinted monogram in mute ink, and brass only when the user chose it (#1352)", () => {
    const projects: ProjectGroup[] = [
      {
        id: "proj-1",
        name: "sample-shop",
        workspaces: [ws({ id: "a", name: "Alpha" }), ws({ id: "b", name: "Beta", tint: "brass" })],
      },
    ];
    const { rerender } = render(<Rail projects={projects} activeWorkspaceId="z" />);
    expect(screen.getByLabelText("Alpha").style.color).toBe("var(--color-octo-mute)");
    expect(screen.getByLabelText("Beta")).toHaveStyle({ color: TINTS.brass.accent });
    // The slim rail's cells read the same.
    rerender(<Rail projects={projects} activeWorkspaceId="z" isCollapsed />);
    const glyphOf = (name: string) =>
      Array.from(screen.getByLabelText(name).querySelectorAll("span")).find((el) => el.textContent === name[0])!;
    expect(glyphOf("Alpha").style.color).toBe("var(--color-octo-mute)");
    expect(glyphOf("Beta")).toHaveStyle({ color: TINTS.brass.accent });
  });

  it("names ⌘N on the + of the project you are in, and only there", () => {
    const onNew = vi.fn();
    render(<Rail onNewWorkspaceForProject={onNew} />);
    const here = screen.getByRole("button", { name: "New mission in sample-shop" });
    expect(here.getAttribute("title")).toMatch(/^New mission in sample-shop (⌘|Ctrl\+)N$/);
    expect(here).toHaveAttribute("data-tour", "rail-project-new-mission");
    const elsewhere = screen.getByRole("button", { name: "New mission in sketchbook" });
    expect(elsewhere).toHaveAttribute("title", "New mission in sketchbook");
    fireEvent.click(elsewhere);
    expect(onNew).toHaveBeenCalledWith("proj-2");
  });
});

describe("the slim rail", () => {
  it("draws the active cell as the raised panel card and the flyout in the label voice", () => {
    render(<Rail isCollapsed shortcutByWs={{ b: "⌘2" }} />);
    const active = screen.getByLabelText("Alpha");
    expect(active).toHaveClass("bg-octo-panel", "shadow-[var(--lift-soft)]", "rounded-control");
    expect(active.className).not.toMatch(/brass-ghost/);
    const other = screen.getByLabelText("Beta");
    expect(other).toHaveClass("hover:bg-octo-panel-2");
    const glyph = Array.from(other.querySelectorAll("span")).find((el) => el.textContent === "B");
    expect(glyph).toHaveClass("font-mono");

    fireEvent.mouseEnter(other.parentElement!);
    const where = screen.getByTestId("rail-flyout-where");
    expect(where).toHaveClass("octo-label");
    expect(where).toHaveTextContent("sample-shop");
    const fly = screen.getByTestId("rail-flyout-b");
    expect(fly.textContent).toContain("⌘2");
    expect(fly.querySelector(".font-serif")).toBeNull();
  });

  it("sets the active cell's brass edge inside the cell, clear of the monogram box", () => {
    render(<Rail isCollapsed />);
    const active = screen.getByLabelText("Alpha");
    const edge = active.querySelector<HTMLElement>(".bg-octo-brass")!;
    // The 24px monogram box starts 4px into the 32px cell: the 2px bar sits
    // 2px in, so it ends where the box begins.
    expect(edge.style.left).toBe("2px");
    expect(edge).toHaveClass("w-[2px]", "rounded-full");
    expect(edge.style.top).toBe("8px");
    const box = Array.from(active.querySelectorAll("span")).find((el) => el.textContent === "A")!;
    expect(box).toHaveClass("h-6", "w-6");
  });

  it("keeps Add a project at the head", () => {
    const onAdd = vi.fn();
    render(<Rail isCollapsed onAddProject={onAdd} />);
    fireEvent.click(screen.getByRole("button", { name: "Add a project" }));
    expect(onAdd).toHaveBeenCalled();
  });
});

describe("the foot: Recently closed and Settings", () => {
  it("opens the drawer of closed projects from the foot, with Restore on each", () => {
    const onReopen = vi.fn();
    render(
      <Rail
        closedProjects={[closed("p-old", "field-notes"), closed("p-older", "bookmarks-api")]}
        onReopenProject={onReopen}
        onOpenSettings={vi.fn()}
      />,
    );
    const foot = screen.getByTestId("rail-foot");
    const toggle = screen.getByRole("button", { name: /Recently closed/ });
    expect(foot).toContainElement(toggle);
    expect(toggle).toHaveAttribute("data-tour", "rail-recently-closed");
    expect(toggle).toHaveTextContent("Recently closed2");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.textContent).not.toMatch(/⟲/);
    // The gear shares the foot, at its far end.
    expect(foot.lastElementChild).toBe(screen.getByRole("button", { name: "Settings ⌘," }));

    const drawer = screen.getByTestId("rail-recently-closed");
    expect(drawer).toHaveAttribute("aria-hidden", "true");
    expect(drawer.style.gridTemplateRows).toBe("0fr");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(drawer).toHaveAttribute("aria-hidden", "false");
    expect(drawer.style.gridTemplateRows).toBe("1fr");
    expect(toggle).toHaveAttribute("aria-controls", drawer.id);

    fireEvent.click(screen.getByRole("button", { name: "Restore bookmarks-api" }));
    expect(onReopen).toHaveBeenCalledWith("p-older");
  });

  it("lets the drawer go once nothing is closed, so the next close doesn't reopen it by itself", () => {
    const props = { onReopenProject: vi.fn(), onOpenSettings: vi.fn() };
    const { rerender } = render(<Rail {...props} closedProjects={[closed("p-old", "field-notes")]} />);
    fireEvent.click(screen.getByRole("button", { name: /Recently closed/ }));
    expect(screen.getByRole("button", { name: /Recently closed/ })).toHaveAttribute("aria-expanded", "true");
    // The last closed project is restored: the drawer and its button go.
    rerender(<Rail {...props} closedProjects={[]} />);
    expect(screen.queryByRole("button", { name: /Recently closed/ })).toBeNull();
    // A project closed later shows the button again, folded.
    rerender(<Rail {...props} closedProjects={[closed("p-new", "bookmarks-api")]} />);
    expect(screen.getByRole("button", { name: /Recently closed/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("rail-recently-closed")).toHaveAttribute("aria-hidden", "true");
  });

  it("shows no Recently closed with nothing closed, nor on the slim rail", () => {
    const { rerender } = render(<Rail closedProjects={[]} onReopenProject={vi.fn()} onOpenSettings={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Recently closed/ })).toBeNull();
    expect(screen.queryByTestId("rail-recently-closed")).toBeNull();
    rerender(
      <Rail isCollapsed closedProjects={[closed("p-old", "field-notes")]} onReopenProject={vi.fn()} onOpenSettings={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: /Recently closed/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Settings ⌘," })).toBeInTheDocument();
  });

  it("draws the foot for Recently closed alone when Settings has no opener", () => {
    render(<Rail closedProjects={[closed("p-old", "field-notes")]} onReopenProject={vi.fn()} />);
    expect(screen.getByTestId("rail-foot")).toContainElement(screen.getByRole("button", { name: /Recently closed/ }));
    expect(screen.queryByRole("button", { name: "Settings ⌘," })).toBeNull();
  });
});
