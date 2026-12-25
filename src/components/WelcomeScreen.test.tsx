import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { WelcomeScreen } from "./WelcomeScreen";
import { useProjectStore } from "../stores/projectStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { useConnectionStore } from "../stores/connectionStore";
import { ipc } from "../lib/ipc";
import type { ProjectInfo } from "../lib/types";

// Connected to a key Octopush holds (#1319): genesis may proceed.
const CONNECTED = {
  providers: [],
  active: { id: "anthropic-key", model: null, unattendedCapable: true },
  git: "found",
};
const { detectConnections } = vi.hoisted(() => ({ detectConnections: vi.fn() }));
// The ipc wrapper's OS drag-drop channel (Tauri's onDragDropEvent): tests fire
// its events by hand, as Tauri would.
type FileDrop = { type: "enter" | "over" | "leave" } | { type: "drop"; paths: string[] };
const { fileDropHandlers, fileDropUnlisten, onFileDrop, pathIsDir } = vi.hoisted(() => {
  const fileDropHandlers = new Set<(e: FileDrop) => void>();
  const fileDropUnlisten = vi.fn();
  return {
    fileDropHandlers,
    fileDropUnlisten,
    onFileDrop: vi.fn((handler: (e: FileDrop) => void) => {
      fileDropHandlers.add(handler);
      return Promise.resolve(() => {
        fileDropHandlers.delete(handler);
        fileDropUnlisten();
      });
    }),
    pathIsDir: vi.fn(async (path: string) => !path.endsWith(".txt")),
  };
});
function fireFileDrop(event: FileDrop) {
  for (const h of [...fileDropHandlers]) h(event);
}
vi.mock("../lib/ipc", () => ({
  ipc: {
    onFileDrop,
    pathIsDir,
    listRecentProjects: vi.fn().mockResolvedValue([]),
    listClosedProjects: vi.fn().mockResolvedValue([]),
    listModels: vi.fn().mockResolvedValue([]),
    // The catalog holds a First build crew, so "A crew, on its own" can be chosen.
    listPipelines: vi.fn().mockResolvedValue([{ pipeline: { id: "fb", name: "First build", isBuiltin: true }, stages: [] }]),
    detectConnections,
  },
}));
vi.mock("../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn() }));

const PROMPT = "What shall we build?";

beforeEach(() => {
  useProjectStore.setState({ recent: [], closed: [], loading: false, error: null });
  useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false, unattendedCapable: false, connectedAt: null });
  detectConnections.mockReset().mockResolvedValue(CONNECTED);
  localStorage.clear();
});

describe("WelcomeScreen — prompt genesis", () => {
  it("falls back to the derived slug when the name field is cleared (never empty)", async () => {
    const onGenesis = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={onGenesis} onSketch={vi.fn()} />);
    await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
    fireEvent.change(screen.getByPlaceholderText(PROMPT), {
      target: { value: "Build me an iOS app to track my daily tasks" },
    });
    // Clear the editable derived-name field — the backend would git-init the
    // container dir on an empty name, so the UI must not submit "".
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onGenesis).toHaveBeenCalledTimes(1));
    const [prompt, name] = onGenesis.mock.calls[0];
    expect(prompt).toBe("Build me an iOS app to track my daily tasks");
    expect(name).toBe("ios-track-daily-tasks");
  });

  it("Enter submits a non-empty prompt; a blank prompt is a no-op", async () => {
    const onGenesis = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={onGenesis} onSketch={vi.fn()} />);
    await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
    const textarea = screen.getByPlaceholderText(PROMPT);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onGenesis).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "a todo cli" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(onGenesis).toHaveBeenCalledTimes(1));
  });

  it("disables the prompt while a project is being created", () => {
    useProjectStore.setState({ loading: true });
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    expect(screen.getByPlaceholderText(PROMPT)).toBeDisabled();
  });

  it("still offers the project-first route (Begin a new study)", () => {
    const onNewProject = vi.fn();
    render(<WelcomeScreen onNewProject={onNewProject} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const study = screen.getByRole("button", { name: "Begin a new study" });
    expect(study).toHaveAttribute("title", expect.stringContaining("Begin a new study"));
    fireEvent.click(study);
    expect(onNewProject).toHaveBeenCalledTimes(1);
  });

  it("puts the project-first routes on the desk's bar as icons beside the single primary CTA; nothing is an underlined link", () => {
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    const study = screen.getByRole("button", { name: "Begin a new study" });
    const open = screen.getByRole("button", { name: "Open a folder from disk" });
    expect(study.parentElement).toBe(cta.parentElement);
    expect(open.parentElement).toBe(cta.parentElement);
    for (const icon of [study, open]) {
      expect(icon.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
      expect(icon).toHaveClass("text-octo-mute", "rounded-md");
    }
    expect(open).toHaveAttribute("title", expect.stringContaining("⌘O"));
    expect(screen.getAllByText("Set a crew on it")).toHaveLength(1);
    for (const el of Array.from(container.querySelectorAll("*"))) {
      expect(el.getAttribute("class") ?? "").not.toMatch(/(^|\s)underline(\s|$)|rounded-full/);
    }
  });

  it("sets the tagline in the label voice, not the retired mono eyebrow (#1438)", () => {
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const tagline = screen.getByTestId("welcome-tagline");
    expect(tagline).toHaveTextContent("an atelier for agentic developers");
    expect(tagline).toHaveClass("octo-label");
    expect(tagline.className).not.toMatch(/font-mono|tracking-/);
  });

  it("the folder icon, and ⌘O, reveal the path field", () => {
    const { unmount } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Open a folder from disk" }));
    expect(screen.getByPlaceholderText("/path/to/project")).toBeInTheDocument();
    // Its one primary is the ink casting, not brass mono caps; with no path
    // it says why it waits (#1352).
    const open = screen.getByRole("button", { name: "Open" });
    expect(open).toHaveAttribute("data-variant", "ink");
    expect(open).toHaveAttribute("aria-disabled", "true");
    expect(open).toHaveAttribute("title", "Type a path to open");
    fireEvent.change(screen.getByPlaceholderText("/path/to/project"), { target: { value: "/tmp/sample-project" } });
    expect(open).not.toHaveAttribute("aria-disabled");
    unmount();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    expect(screen.queryByPlaceholderText("/path/to/project")).toBeNull();
    // Never behind a modal.
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(window, { key: "o", metaKey: true });
    expect(screen.queryByPlaceholderText("/path/to/project")).toBeNull();
    modal.remove();
    fireEvent.keyDown(window, { key: "o", metaKey: true });
    expect(screen.getByPlaceholderText("/path/to/project")).toBeInTheDocument();
  });

  it("'Think it through' starts a sketch from the typed prompt and its name", async () => {
    const onSketch = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={onSketch} />);
    await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
    fireEvent.click(screen.getByRole("radio", { name: "Think it through" }));
    fireEvent.change(screen.getByLabelText("What do you want to think through"), { target: { value: "a habit tracker idea" } });
    fireEvent.click(screen.getByRole("button", { name: "Think it through" }));
    await waitFor(() => expect(onSketch).toHaveBeenCalledWith("a habit tracker idea", "habit-tracker-idea", null));
  });
});

describe("WelcomeScreen — The Octo during setup (#1319)", () => {
  it("looks while detection runs, then idles; it is smaller on a Mac that wasn't connected last time", async () => {
    let answer!: (r: unknown) => void;
    detectConnections.mockReturnValue(new Promise((r) => (answer = r)));
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const octo = () => container.querySelector("svg.octo-mascot")!;
    expect(octo()).toHaveClass("octo-mascot--search");
    // Three quarters of what it was before the desk (#1341).
    expect(octo()).toHaveAttribute("width", "72");
    answer({ providers: [], active: null, git: "found" });
    await waitFor(() => expect(octo()).toHaveClass("octo-mascot--idle"));
  });

  it("gives one happy beat when a click connects", async () => {
    localStorage.setItem("octo-connected", "1");
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const octo = () => container.querySelector("svg.octo-mascot")!;
    expect(octo()).toHaveAttribute("width", "88");
    await waitFor(() => expect(octo()).toHaveClass("octo-mascot--idle"));
    useConnectionStore.setState({ connectedAt: Date.now() });
    await waitFor(() => expect(octo()).toHaveClass("octo-mascot--pushed-beat"));
    await waitFor(() => expect(octo()).toHaveClass("octo-mascot--idle"), { timeout: 2000 });
  });
});

describe("WelcomeScreen — Recent's kept recipe (#1321)", () => {
  const project: ProjectInfo = {
    id: "p1",
    name: "sample-shop",
    path: "/p/sample-shop",
    jiraProjectKey: null,
    pinned: false,
    tint: null,
    recipe: { workspaceId: "w1", kind: "static", keptAt: null },
  };

  it("says what a kept recipe opens as, and Open it opens the project and runs it", async () => {
    vi.mocked(ipc.listRecentProjects).mockResolvedValue([project, { ...project, id: "p2", name: "plain", path: "/p/plain", recipe: undefined }]);
    const open = vi.fn(async () => {
      useProjectStore.setState({ current: project });
    });
    useProjectStore.setState({ open, current: null });
    useRunRecipeStore.setState({ openFor: null, beginKept: false });
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    expect(await screen.findByText("kept · opens as a page")).toBeInTheDocument();
    // Only the project that keeps a recipe offers it.
    expect(await screen.findByText("plain")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Open it" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    await waitFor(() => expect(useRunRecipeStore.getState()).toMatchObject({ openFor: "w1", beginKept: true }));
    expect(open).toHaveBeenCalledWith("/p/sample-shop");
    vi.mocked(ipc.listRecentProjects).mockResolvedValue([]);
  });

  it("Recent and Recently closed are chips, each with an icon, a title and a name; none is brass at rest", async () => {
    vi.mocked(ipc.listRecentProjects).mockResolvedValue([{ ...project, recipe: undefined }]);
    vi.mocked(ipc.listClosedProjects).mockResolvedValue([{ ...project, id: "p3", name: "sketchbook", path: "/p/sketchbook", recipe: undefined }]);
    const open = vi.fn(async () => {});
    useProjectStore.setState({ open });
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const recent = await screen.findByRole("button", { name: "Open sample-shop" });
    const closed = await screen.findByRole("button", { name: "Reopen sketchbook" });
    expect(recent).toHaveAttribute("title", "Open /p/sample-shop");
    expect(closed).toHaveAttribute("title", "Reopen /p/sketchbook");
    for (const chip of [recent, closed]) {
      expect(chip.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
      expect(chip.querySelector("svg")).toHaveClass("text-octo-mute");
      expect(chip).toHaveClass("rounded-md", "border-octo-hairline");
      expect(chip.className).not.toMatch(/(^|\s)(text|bg|border)-octo-brass|rounded-full|underline/);
    }
    expect(closed).toHaveClass("font-mono");
    fireEvent.click(closed);
    expect(open).toHaveBeenCalledWith("/p/sketchbook");
    vi.mocked(ipc.listRecentProjects).mockResolvedValue([]);
    vi.mocked(ipc.listClosedProjects).mockResolvedValue([]);
  });
});

describe("WelcomeScreen — a dropped folder (#1379)", () => {
  const FOLDER = "/Users/sample-person/Projects/sample-shop";

  beforeEach(() => {
    onFileDrop.mockClear();
    pathIsDir.mockClear();
    fileDropUnlisten.mockClear();
  });

  it("listens through Tauri's drag-drop channel, outlines the window, and opens a dropped folder", async () => {
    const open = vi.fn(async () => {});
    useProjectStore.setState({ open });
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    act(() => fireFileDrop({ type: "enter" }));
    const outline = container.querySelector(".border-dashed");
    expect(outline).not.toBeNull();
    expect(outline).toHaveClass("border-[var(--brass-dim)]", "bg-[var(--brass-faint)]", "pointer-events-none");
    await act(async () => {
      fireFileDrop({ type: "drop", paths: [FOLDER] });
    });
    expect(pathIsDir).toHaveBeenCalledWith(FOLDER);
    await waitFor(() => expect(open).toHaveBeenCalledWith(FOLDER));
    expect(open).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".border-dashed")).toBeNull();
    expect(screen.queryByTestId("welcome-drop-error")).toBeNull();
  });

  it("a dropped file that isn't a folder opens nothing and says so in rouge", async () => {
    const open = vi.fn(async () => {});
    useProjectStore.setState({ open });
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    await act(async () => {
      fireFileDrop({ type: "drop", paths: ["/Users/sample-person/notes.txt"] });
    });
    const line = await screen.findByTestId("welcome-drop-error");
    expect(line).toHaveTextContent("notes.txt isn't a folder. Drop a folder to open it as a project.");
    expect(line).toHaveClass("text-octo-rouge");
    expect(line).toHaveAttribute("role", "alert");
    expect(open).not.toHaveBeenCalled();
    // A folder dropped next clears the line and opens.
    await act(async () => {
      fireFileDrop({ type: "drop", paths: [FOLDER] });
    });
    await waitFor(() => expect(open).toHaveBeenCalledWith(FOLDER));
    expect(screen.queryByTestId("welcome-drop-error")).toBeNull();
  });

  it("ignores drops, and draws no outline, while a project is being created", async () => {
    const open = vi.fn(async () => {});
    useProjectStore.setState({ open, loading: true });
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    act(() => fireFileDrop({ type: "enter" }));
    expect(container.querySelector(".border-dashed")).toBeNull();
    await act(async () => {
      fireFileDrop({ type: "drop", paths: [FOLDER] });
    });
    expect(pathIsDir).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByTestId("welcome-drop-error")).toBeNull();
  });

  it("drops a folder check that answers after a creation began", async () => {
    const open = vi.fn(async () => {});
    useProjectStore.setState({ open });
    let answer!: (isDir: boolean) => void;
    pathIsDir.mockImplementationOnce(() => new Promise<boolean>((r) => (answer = r)));
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    await act(async () => {
      fireFileDrop({ type: "drop", paths: [FOLDER] });
    });
    act(() => useProjectStore.setState({ loading: true }));
    await act(async () => answer(true));
    expect(open).not.toHaveBeenCalled();
  });

  it("stops listening when the screen goes", async () => {
    const { unmount } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    unmount();
    expect(fileDropUnlisten).toHaveBeenCalledTimes(1);
    expect(fileDropHandlers.size).toBe(0);
  });
});
