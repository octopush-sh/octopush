import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { WelcomeScreen } from "./WelcomeScreen";
import { useProjectStore } from "../stores/projectStore";
import { useRunRecipeStore } from "../stores/runRecipeStore";
import { ipc } from "../lib/ipc";
import type { ProjectInfo } from "../lib/types";

vi.mock("../lib/ipc", () => ({
  ipc: {
    listRecentProjects: vi.fn().mockResolvedValue([]),
    listClosedProjects: vi.fn().mockResolvedValue([]),
  },
}));

const PROMPT = /Describe what you want to build/i;

beforeEach(() => {
  useProjectStore.setState({ recent: [], closed: [], loading: false, error: null });
});

describe("WelcomeScreen — prompt genesis", () => {
  it("falls back to the derived slug when the name field is cleared (never empty)", () => {
    const onGenesis = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={onGenesis} onSketch={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(PROMPT), {
      target: { value: "Build me an iOS app to track my daily tasks" },
    });
    // Clear the editable derived-name field — the backend would git-init the
    // container dir on an empty name, so the UI must not submit "".
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    expect(onGenesis).toHaveBeenCalledTimes(1);
    const [prompt, name] = onGenesis.mock.calls[0];
    expect(prompt).toBe("Build me an iOS app to track my daily tasks");
    expect(name).toBe("ios-track-daily-tasks");
  });

  it("Enter submits a non-empty prompt; a blank prompt is a no-op", () => {
    const onGenesis = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={onGenesis} onSketch={vi.fn()} />);
    const textarea = screen.getByPlaceholderText(PROMPT);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onGenesis).not.toHaveBeenCalled();
    fireEvent.change(textarea, { target: { value: "a todo cli" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onGenesis).toHaveBeenCalledTimes(1);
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

  it("'think it through first' opens the Sketchbook with the typed prompt", () => {
    const onSketch = vi.fn();
    render(<WelcomeScreen onNewProject={vi.fn()} onGenesis={vi.fn()} onSketch={onSketch} />);
    fireEvent.change(screen.getByPlaceholderText(PROMPT), { target: { value: "a habit tracker idea" } });
    fireEvent.click(screen.getByText(/think it through first/i));
    expect(onSketch).toHaveBeenCalledWith("a habit tracker idea");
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
