import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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
vi.mock("../lib/ipc", () => ({
  ipc: {
    listRecentProjects: vi.fn().mockResolvedValue([]),
    listClosedProjects: vi.fn().mockResolvedValue([]),
    listModels: vi.fn().mockResolvedValue([]),
    detectConnections,
  },
}));
vi.mock("../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn() }));

const PROMPT = /Describe what you want to build/i;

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
    fireEvent.click(screen.getByText("Begin a new study"));
    expect(onNewProject).toHaveBeenCalledTimes(1);
  });

  it("groups every secondary route on one quiet line under the single primary CTA", () => {
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const line = screen.getByText(/think it through first/i).parentElement;
    expect(screen.getByText("Begin a new study").parentElement).toBe(line);
    expect(screen.getByText("open one from disk").parentElement).toBe(line);
    expect(screen.queryByText(/^or$/i)).not.toBeInTheDocument();
    expect(screen.getAllByText("Set a crew on it")).toHaveLength(1);
  });

  it("'open one from disk' reveals the path field", () => {
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    fireEvent.click(screen.getByText("open one from disk"));
    expect(screen.getByPlaceholderText("/path/to/project")).toBeInTheDocument();
  });

  it("'think it through first' opens the Sketchbook with the typed prompt", async () => {
    const onSketch = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={onSketch} />);
    await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
    fireEvent.change(screen.getByPlaceholderText(PROMPT), { target: { value: "a habit tracker idea" } });
    fireEvent.click(screen.getByText(/think it through first/i));
    await waitFor(() => expect(onSketch).toHaveBeenCalledWith("a habit tracker idea"));
  });
});

describe("WelcomeScreen — The Octo during setup (#1319)", () => {
  it("looks while detection runs, then idles; it is smaller on a Mac that wasn't connected last time", async () => {
    let answer!: (r: unknown) => void;
    detectConnections.mockReturnValue(new Promise((r) => (answer = r)));
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const octo = () => container.querySelector("svg.octo-mascot")!;
    expect(octo()).toHaveClass("octo-mascot--search");
    expect(octo()).toHaveAttribute("width", "96");
    answer({ providers: [], active: null, git: "found" });
    await waitFor(() => expect(octo()).toHaveClass("octo-mascot--idle"));
  });

  it("gives one happy beat when a click connects", async () => {
    localStorage.setItem("octo-connected", "1");
    const { container } = render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={vi.fn()} />);
    const octo = () => container.querySelector("svg.octo-mascot")!;
    expect(octo()).toHaveAttribute("width", "116");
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
});
