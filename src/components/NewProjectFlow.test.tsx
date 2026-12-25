/**
 * Tests for the reworked NewProjectFlow:
 *  - Step I shows three TypeCards; Clone is now selectable
 *  - Picking Clone advances to Step II with a URL field (not name-first)
 *  - URL auto-populates the name field
 *  - Manual name edit detaches from URL parsing
 *  - AuthRequired error shows credential panel
 *  - Credential submit calls cloneProject with creds; if Remember, also saveGitCredentials
 *  - Progress bar updates with new { phase, percent, current, total } payload shape
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState } from "react";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";

// ─── Mocks — must be declared before the component is imported ───────────────

// Capture registered event listeners so tests can fire them manually.
type ListenerCallback = (event: { payload: unknown }) => void;
const registeredListeners: Map<string, ListenerCallback> = new Map();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockImplementation((eventName: string, cb: ListenerCallback) => {
    registeredListeners.set(eventName, cb);
    return Promise.resolve(() => {
      registeredListeners.delete(eventName);
    });
  }),
}));

const cloneProjectMock = vi.fn();
const createMock = vi.fn().mockResolvedValue(undefined);
const openProjectMock = vi.fn().mockResolvedValue(undefined);
const saveGitCredentialsMock = vi.fn().mockResolvedValue(undefined);
const getSettingsMock = vi.fn().mockResolvedValue({
  providerKeys: {},
  providerBaseUrls: {},
  gitCredentials: {},
});

// The ipc wrapper's OS drag-drop channel (Tauri's onDragDropEvent): tests
// fire its events by hand, as Tauri would.
type FileDrop = { type: "enter" | "over" | "leave" } | { type: "drop"; paths: string[] };
const fileDropHandlers = new Set<(e: FileDrop) => void>();
const fileDropUnlisten = vi.fn();
const onFileDropMock = vi.fn((handler: (e: FileDrop) => void) => {
  fileDropHandlers.add(handler);
  return Promise.resolve(() => {
    fileDropHandlers.delete(handler);
    fileDropUnlisten();
  });
});
const pathIsDirMock = vi.fn(async (path: string) => !path.endsWith(".txt"));
function fireFileDrop(event: FileDrop) {
  for (const h of [...fileDropHandlers]) h(event);
}

vi.mock("../lib/ipc", () => ({
  ipc: {
    onFileDrop: onFileDropMock,
    pathIsDir: pathIsDirMock,
    cloneProject: cloneProjectMock,
    openProject: openProjectMock,
    saveGitCredentials: saveGitCredentialsMock,
    getSettings: getSettingsMock,
    listModels: vi.fn().mockResolvedValue([]),
    // Connected to a key Octopush holds (#1319): genesis may proceed.
    detectConnections: vi.fn().mockResolvedValue({
      providers: [],
      active: { id: "anthropic-key", model: null, unattendedCapable: true },
      git: "found",
    }),
  },
}));
vi.mock("../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn() }));

// Mock the tauri dialog plugin
const openDialogMock = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: openDialogMock,
}));

// Minimal projectStore mock — expose create + open + error + loading
vi.mock("../stores/projectStore", async () => {
  const { create: zustandCreate } = await import("zustand");
  const useProjectStore = zustandCreate(() => ({
    create: createMock,
    open: vi.fn().mockResolvedValue(undefined),
    loading: false,
    error: null,
    current: null,
    recent: [],
  }));
  return { useProjectStore };
});

// Dynamic import AFTER mocks
const { NewProjectFlow } = await import("./NewProjectFlow");
const { useProjectStore } = await import("../stores/projectStore");
const { Fact } = await import("./genesis/Fact");
const { CircleDollarSign } = await import("lucide-react");
const { expectRoomHeader } = await import("./primitives/roomHeaderExpect");

// ─── Helpers ─────────────────────────────────────────────────────────────────

function render_flow() {
  const onBack = vi.fn();
  const onGenesis = vi.fn();
  const utils = render(<NewProjectFlow onBack={onBack} onGenesis={onGenesis} onSketch={vi.fn()} />);
  return { ...utils, onBack, onGenesis };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("NewProjectFlow — Step I (type selection)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloneProjectMock.mockReset();
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: {},
    });
  });

  it("renders four TypeCards on Step I", () => {
    render_flow();
    expect(screen.getByText("Empty")).toBeInTheDocument();
    expect(screen.getByText("Clone")).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
    expect(screen.getByText("From a prompt")).toBeInTheDocument();
  });

  it("heads the room with a RoomHeader: Back clear of the traffic lights, the steps at the window's centre (#1402)", () => {
    render_flow();
    const header = expectRoomHeader(screen.getByRole("region", { name: "A new project" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "Back" }));
    expect(header).toContainElement(screen.getByRole("button", { name: "Close (Esc)" }));
    // The step index is centred on the window, not between Back and Close,
    // so the lights' room on the left doesn't push it off the column.
    const steps = screen.getByRole("list", { name: "Steps" });
    expect(header).toHaveClass("relative");
    expect(steps).toHaveClass("absolute", "left-1/2", "-translate-x-1/2");
  });

  it("Open card is enabled (not disabled)", () => {
    render_flow();
    const openCard = screen.getByRole("radio", { name: /open/i });
    expect(openCard).not.toBeDisabled();
  });

  it("Clone card is selectable (not disabled)", () => {
    render_flow();
    const cloneCard = screen.getByRole("radio", { name: /clone/i });
    expect(cloneCard).not.toBeDisabled();
  });

  it("a sketch from the wizard goes where its Location says (#1950)", async () => {
    const onSketch = vi.fn();
    render(<NewProjectFlow onBack={vi.fn()} onGenesis={vi.fn()} onSketch={onSketch} />);
    fireEvent.click(screen.getByText("From a prompt"));
    fireEvent.click(await screen.findByRole("radio", { name: "Think it through" }));
    fireEvent.change(screen.getByLabelText("What do you want to think through"), { target: { value: "a habit tracker" } });
    const start = () => fireEvent.click(screen.getByRole("button", { name: "Think it through" }));
    start();
    await waitFor(() => expect(onSketch).toHaveBeenLastCalledWith("a habit tracker", "habit-tracker", null, "~/Octopush"));
    fireEvent.change(screen.getByPlaceholderText("~/Octopush"), { target: { value: " ~/Ideas " } });
    start();
    await waitFor(() => expect(onSketch).toHaveBeenLastCalledWith("a habit tracker", "habit-tracker", null, "~/Ideas"));
  });

  it("the 'From a prompt' card is selectable and opens the genesis step", async () => {
    render_flow();
    const genesisCard = screen.getByRole("radio", { name: /from a prompt/i });
    expect(genesisCard).not.toBeDisabled();
    fireEvent.click(genesisCard);
    await waitFor(() => {
      expect(screen.getByText("What do you want to build?")).toBeInTheDocument();
      expect(screen.getByLabelText("What do you want to build")).toBeInTheDocument();
      // The desk's ways to begin are here too (#1341).
      expect(screen.getByRole("radiogroup", { name: "How to begin" })).toBeInTheDocument();
    });
  });

  it("the wizard genesis CTA calls onGenesis with prompt/name/location; a cleared location falls back", async () => {
    const { onGenesis } = render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /from a prompt/i }));
    const textarea = await screen.findByLabelText("What do you want to build");
    fireEvent.change(textarea, { target: { value: "a todo cli in rust" } });
    // Clear the Location field — an empty location must never reach onGenesis
    // (it would make the backend scaffold at a relative/cwd path).
    fireEvent.change(screen.getByDisplayValue("~/Octopush"), { target: { value: "" } });
    // The block's one CTA, whatever the way to begin reads.
    fireEvent.click(document.querySelector('[data-tour="genesis-begin"]')!);
    await waitFor(() => expect(onGenesis).toHaveBeenCalledTimes(1));
    const [prompt, name, location] = onGenesis.mock.calls[0];
    expect(prompt).toBe("a todo cli in rust");
    expect(name).toBe("todo-cli-rust");
    expect(location).toBe("~/Octopush");
  });

  it("clicking Clone advances to Step II with URL field", async () => {
    render_flow();
    const cloneBtn = screen.getByRole("radio", { name: /clone/i });
    fireEvent.click(cloneBtn);

    await waitFor(() => {
      expect(screen.getByText("Git URL")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { current: "step" })).toHaveTextContent("Details");
  });

  it("clicking Empty advances to Step II with project name field", async () => {
    render_flow();
    const emptyBtn = screen.getByRole("radio", { name: /empty/i });
    fireEvent.click(emptyBtn);

    await waitFor(() => {
      expect(screen.getByText("Name")).toBeInTheDocument();
    });
    expect(screen.getByText(/begin a new study/i)).toBeInTheDocument();
  });
});

describe("NewProjectFlow — Step II Clone: URL auto-detection", () => {
  function goToCloneStep() {
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
  }

  it("typing a GitHub URL populates the name field with the repo name", async () => {
    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/Hello-World.git" } });

    await waitFor(() => {
      const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
      expect(nameInput.value).toBe("Hello-World");
    });
  });

  it("detects host and shows host glyph next to URL input", async () => {
    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/Hello-World.git" } });

    await waitFor(() => {
      expect(screen.getByText(/github\.com/i)).toBeInTheDocument();
    });
    expect(screen.getByTitle("Git host")).toBeInTheDocument();
    // The badge sits inside the field's label; it must not become part of
    // the input's accessible name.
    expect(screen.getByRole("textbox", { name: "Git URL" })).toBe(urlInput);
  });

  it("manually editing name detaches it from URL parsing", async () => {
    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/Hello-World.git" } });

    // Let auto-detection fire
    const nameInput = await screen.findByLabelText("Name") as HTMLInputElement;
    expect(nameInput.value).toBe("Hello-World");

    // Manually override
    fireEvent.change(nameInput, { target: { value: "my-custom-name" } });
    expect(nameInput.value).toBe("my-custom-name");

    // Changing URL should NOT overwrite the manual name
    fireEvent.change(urlInput, { target: { value: "https://github.com/someone/other-repo.git" } });
    await waitFor(() => {
      expect(nameInput.value).toBe("my-custom-name");
    });
  });

  it("Clone & open button is disabled when URL is invalid", async () => {
    goToCloneStep();
    const cloneBtn = await screen.findByRole("button", { name: /clone it/i });
    expect(cloneBtn).toBeDisabled();
  });

  it("Clone & open button is enabled when URL is valid and name is set", async () => {
    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/Hello-World.git" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled();
    });
  });
});

describe("NewProjectFlow — AuthRequired error flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloneProjectMock.mockReset();
    saveGitCredentialsMock.mockReset();
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: {},
    });
    saveGitCredentialsMock.mockResolvedValue(undefined);
  });

  function goToCloneStep() {
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
  }

  async function fillAndClone() {
    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/private.git" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });
  }

  it("shows credential panel when cloneProject rejects with AuthRequired", async () => {
    cloneProjectMock.mockRejectedValueOnce(
      JSON.stringify({ kind: "AuthRequired", host: "github.com" }),
    );

    await fillAndClone();

    await waitFor(() => {
      expect(screen.getByText(/private repository/i)).toBeInTheDocument();
      expect(screen.getByText(/sign in to github\.com/i)).toBeInTheDocument();
    });
    expect(screen.getByText("Username")).toBeInTheDocument();
    expect(screen.getByText("Personal access token")).toBeInTheDocument();
  });

  it("Try again calls cloneProject with credentials", async () => {
    cloneProjectMock
      .mockRejectedValueOnce(
        JSON.stringify({ kind: "AuthRequired", host: "github.com" }),
      )
      .mockResolvedValueOnce({ id: "proj-1", name: "private", path: "/tmp/private" });

    await fillAndClone();

    // Wait for auth panel
    await waitFor(() => screen.getByText(/Username/));

    // Fill credentials
    const usernameInput = screen.getByLabelText(/username/i) as HTMLInputElement;
    const tokenInput = screen.getByLabelText(/personal access token/i) as HTMLInputElement;
    fireEvent.change(usernameInput, { target: { value: "octocat" } });
    fireEvent.change(tokenInput, { target: { value: "ghp_secret" } });

    // Click Try again
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    });

    await waitFor(() => {
      expect(cloneProjectMock).toHaveBeenCalledTimes(2);
      const secondCall = cloneProjectMock.mock.calls[1][0];
      expect(secondCall.credentials).toEqual({ username: "octocat", token: "ghp_secret", remember: true });
    });
  });

  it("saves credentials when Remember is checked and clone succeeds", async () => {
    cloneProjectMock
      .mockRejectedValueOnce(
        JSON.stringify({ kind: "AuthRequired", host: "github.com" }),
      )
      .mockResolvedValueOnce({ id: "proj-1", name: "private", path: "/tmp/private" });

    await fillAndClone();

    await waitFor(() => screen.getByText(/Username/));

    const usernameInput = screen.getByLabelText(/username/i) as HTMLInputElement;
    const tokenInput = screen.getByLabelText(/personal access token/i) as HTMLInputElement;
    fireEvent.change(usernameInput, { target: { value: "octocat" } });
    fireEvent.change(tokenInput, { target: { value: "ghp_secret" } });

    // Remember is checked by default
    const rememberSwitch = screen.getByRole("switch", { name: /remember for github\.com/i });
    expect(rememberSwitch).toHaveAttribute("aria-checked", "true");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    });

    await waitFor(() => {
      expect(saveGitCredentialsMock).toHaveBeenCalledWith(
        "github.com",
        "octocat",
        "ghp_secret",
      );
    });
  });

  it("does NOT save credentials when Remember is unchecked", async () => {
    cloneProjectMock
      .mockRejectedValueOnce(
        JSON.stringify({ kind: "AuthRequired", host: "github.com" }),
      )
      .mockResolvedValueOnce({ id: "proj-1", name: "private", path: "/tmp/private" });

    await fillAndClone();

    await waitFor(() => screen.getByText(/Username/));

    fireEvent.change(screen.getByLabelText(/username/i), { target: { value: "user" } });
    fireEvent.change(screen.getByLabelText(/personal access token/i), { target: { value: "tok" } });

    // Uncheck Remember
    fireEvent.click(screen.getByRole("switch", { name: /remember for/i }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    });

    await waitFor(() => {
      expect(cloneProjectMock).toHaveBeenCalledTimes(2);
    });
    expect(saveGitCredentialsMock).not.toHaveBeenCalled();
  });
});

describe("NewProjectFlow — credentialed retry behaves like a clone", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloneProjectMock.mockReset();
    saveGitCredentialsMock.mockReset();
    getSettingsMock.mockResolvedValue({ providerKeys: {}, providerBaseUrls: {}, gitCredentials: {} });
    saveGitCredentialsMock.mockResolvedValue(undefined);
  });

  async function cloneUrl(url: string) {
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: url } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });
  }

  async function typeCredentials(username: string, token: string) {
    await waitFor(() => screen.getByText(/Username/));
    fireEvent.change(screen.getByLabelText(/username/i), { target: { value: username } });
    fireEvent.change(screen.getByLabelText(/personal access token/i), { target: { value: token } });
  }

  it("disables the primary button and streams progress while the retry clones", async () => {
    let finishClone: (project: unknown) => void = () => {};
    cloneProjectMock
      .mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "github.com" }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishClone = resolve; }));

    await cloneUrl("https://github.com/octocat/private.git");
    await typeCredentials("octocat", "ghp_secret");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    });

    expect(screen.getByRole("button", { name: /cloning…/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /trying…/i })).toBeDisabled();
    expect(screen.getByPlaceholderText(/paste a git remote url/i)).toBeDisabled();
    expect(screen.getByLabelText(/username/i)).toBeDisabled();
    expect(screen.getByLabelText(/personal access token/i)).toBeDisabled();
    await waitFor(() => expect(registeredListeners.has("clone://progress")).toBe(true));
    await act(async () => {
      registeredListeners.get("clone://progress")!({
        payload: { phase: "Receiving objects", percent: 42, current: 42, total: 100 },
      });
    });
    expect(screen.getByText(/Receiving objects · 42\/100 · 42%/)).toBeInTheDocument();

    await act(async () => {
      finishClone({ id: "proj-1", name: "private", path: "/tmp/private" });
    });
    await waitFor(() => {
      expect(screen.queryByText(/private repository/i)).not.toBeInTheDocument();
    });
  });

  it("a rejected retry keeps the typed credentials and the panel", async () => {
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: { "github.com": { username: "saved", token: "saved-token" } },
    });
    cloneProjectMock
      .mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "github.com" }))
      .mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "github.com" }));

    await cloneUrl("https://github.com/octocat/private.git");
    await waitFor(() => {
      expect((screen.getByLabelText(/username/i) as HTMLInputElement).value).toBe("saved");
    });
    fireEvent.change(screen.getByLabelText(/personal access token/i), { target: { value: "corrected" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    });

    await waitFor(() => screen.getByText(/authentication failed — check your credentials/i));
    expect((screen.getByLabelText(/personal access token/i) as HTMLInputElement).value).toBe("corrected");
    expect(screen.getByText(/private repository/i)).toBeInTheDocument();
  });

  it("editing the URL dismisses the credential panel", async () => {
    cloneProjectMock.mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "github.com" }));
    await cloneUrl("https://github.com/octocat/private.git");
    await waitFor(() => screen.getByText(/private repository/i));

    fireEvent.change(screen.getByPlaceholderText(/paste a git remote url/i), {
      target: { value: "https://gitlab.com/octocat/private.git" },
    });
    expect(screen.queryByText(/private repository/i)).not.toBeInTheDocument();
  });

  it("switching hosts never offers the previous host's credentials", async () => {
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: { "github.com": { username: "alice", token: "ghp_alice" } },
    });
    cloneProjectMock
      .mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "github.com" }))
      .mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "dev.azure.com" }));

    await cloneUrl("https://github.com/alice/private.git");
    await waitFor(() => {
      expect((screen.getByLabelText(/username/i) as HTMLInputElement).value).toBe("alice");
    });

    fireEvent.change(screen.getByPlaceholderText(/paste a git remote url/i), {
      target: { value: "https://org@dev.azure.com/org/project/_git/repo" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });

    await waitFor(() => screen.getByText(/sign in to dev\.azure\.com/i));
    expect((screen.getByLabelText(/username/i) as HTMLInputElement).value).toBe("org");
    expect((screen.getByLabelText(/personal access token/i) as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: /try again/i })).toBeDisabled();
  });

  it("prefills the username from the URL's user@ when nothing is saved", async () => {
    cloneProjectMock.mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "dev.azure.com" }));
    await cloneUrl("https://org@dev.azure.com/org/project/_git/repo");
    await waitFor(() => {
      expect((screen.getByLabelText(/username/i) as HTMLInputElement).value).toBe("org");
    });
  });

  it("hints the GitHub token shape only on github.com", async () => {
    cloneProjectMock.mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "dev.azure.com" }));
    await cloneUrl("https://dev.azure.com/org/project/_git/repo");
    await waitFor(() => screen.getByText(/Username/));
    expect((screen.getByLabelText(/personal access token/i) as HTMLInputElement).placeholder).toBe("your token");

    cleanup();
    cloneProjectMock.mockRejectedValueOnce(JSON.stringify({ kind: "AuthRequired", host: "github.com" }));
    await cloneUrl("https://github.com/octocat/private.git");
    await waitFor(() => screen.getByText(/Username/));
    expect((screen.getByLabelText(/personal access token/i) as HTMLInputElement).placeholder).toBe("ghp_…");
  });
});

describe("NewProjectFlow — SshKeyMissing error flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloneProjectMock.mockReset();
    saveGitCredentialsMock.mockReset();
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: {},
    });
  });

  function goToCloneStep() {
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
  }

  async function fillSshAndClone() {
    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "git@github.com:octocat/private.git" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });
  }

  it("shows SSH panel with ssh-add snippet when cloneProject rejects with SshKeyMissing", async () => {
    cloneProjectMock.mockRejectedValueOnce(
      JSON.stringify({ kind: "SshKeyMissing", host: "github.com" }),
    );

    await fillSshAndClone();

    // The panel heading contains "SSH key · github.com" — matched in one text node
    await waitFor(() => {
      expect(screen.getByText(/SSH KEY · github\.com/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/ssh-add ~\/.ssh\/id_ed25519/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /switch to https/i })).toBeInTheDocument();
  });

  it("does NOT show the HTTPS credential panel for SshKeyMissing", async () => {
    cloneProjectMock.mockRejectedValueOnce(
      JSON.stringify({ kind: "SshKeyMissing", host: "github.com" }),
    );

    await fillSshAndClone();

    await waitFor(() => {
      expect(screen.getByText(/SSH KEY · github\.com/i)).toBeInTheDocument();
    });
    expect(screen.queryByText("PERSONAL ACCESS TOKEN")).not.toBeInTheDocument();
  });

  it("Switch to HTTPS converts the URL and dismisses the SSH panel", async () => {
    cloneProjectMock.mockRejectedValueOnce(
      JSON.stringify({ kind: "SshKeyMissing", host: "github.com" }),
    );

    await fillSshAndClone();

    await waitFor(() => {
      expect(screen.getByText(/SSH KEY · github\.com/i)).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /switch to https/i }));
    });

    await waitFor(() => {
      expect(screen.queryByText(/SSH KEY · github\.com/i)).not.toBeInTheDocument();
    });

    const urlInput = screen.getByPlaceholderText(/paste a git remote url/i) as HTMLInputElement;
    expect(urlInput.value).toBe("https://github.com/octocat/private.git");
  });
});

describe("NewProjectFlow — clone progress bar (new payload shape)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cloneProjectMock.mockReset();
    registeredListeners.clear();
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: {},
    });
  });

  function goToCloneStep() {
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
  }

  it("progress bar appears while cloning and shows phase · current/total · percent% label", async () => {
    // Clone never resolves during this test — we just want to observe progress UI.
    cloneProjectMock.mockReturnValue(new Promise(() => {}));

    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/Hello-World.git" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled();
    });

    // Start cloning (don't await — it never resolves).
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });

    // Wait for the listener to be registered.
    await waitFor(() => {
      expect(registeredListeners.has("clone://progress")).toBe(true);
    });

    // Fire a progress event with the new payload shape.
    await act(async () => {
      const listener = registeredListeners.get("clone://progress");
      listener?.({
        payload: { phase: "Receiving objects", percent: 47, current: 118, total: 250 },
      });
    });

    // Progress label should be visible.
    await waitFor(() => {
      expect(screen.getByText(/Receiving objects/)).toBeInTheDocument();
      expect(screen.getByText(/118\/250/)).toBeInTheDocument();
      expect(screen.getByText(/47%/)).toBeInTheDocument();
    });
  });

  it("progress bar width matches percent from event", async () => {
    cloneProjectMock.mockReturnValue(new Promise(() => {}));

    goToCloneStep();
    const urlInput = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.change(urlInput, { target: { value: "https://github.com/octocat/Hello-World.git" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled();
    });

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });

    await waitFor(() => {
      expect(registeredListeners.has("clone://progress")).toBe(true);
    });

    await act(async () => {
      const listener = registeredListeners.get("clone://progress");
      listener?.({
        payload: { phase: "Resolving deltas", percent: 100, current: 50, total: 50 },
      });
    });

    // The brass fill bar should have width: 100%
    await waitFor(() => {
      // Find the inner fill div — it's the child of the rounded overflow container.
      const bars = document.querySelectorAll('[style*="width"]');
      const fillBar = Array.from(bars).find(
        (el) => (el as HTMLElement).style.width === "100%",
      );
      expect(fillBar).toBeTruthy();
    });
  });
});

// ─── Open existing folder flow ────────────────────────────────────────────────

describe("NewProjectFlow — Open existing folder flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    openDialogMock.mockReset();
    openProjectMock.mockReset();
    getSettingsMock.mockResolvedValue({
      providerKeys: {},
      providerBaseUrls: {},
      gitCredentials: {},
    });
  });

  function goToOpenStep() {
    render_flow();
    // TypeCard buttons contain glyph + label + description as accessible name.
    // Click on the "Open" text label inside the card directly.
    fireEvent.click(screen.getByText("Open").closest("button")!);
  }

  it("clicking Open card advances to Step II with a Choose a folder button", async () => {
    goToOpenStep();
    await waitFor(() => {
      expect(screen.getByRole("button", { current: "step" })).toHaveTextContent("Details");
      expect(screen.getByRole("button", { name: /choose a folder/i })).toBeInTheDocument();
    });
  });

  it("after picking a folder, shows preview row with basename and full path", async () => {
    openDialogMock.mockResolvedValueOnce("/Users/jonathan/some/repo");

    goToOpenStep();
    await waitFor(() => screen.getByRole("button", { name: /choose a folder/i }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /choose a folder/i }));
    });

    await waitFor(() => {
      // basename in brass mono
      expect(screen.getByText("repo")).toBeInTheDocument();
      // full path in muted mono below
      expect(screen.getByText("/Users/jonathan/some/repo")).toBeInTheDocument();
    });
  });

  it("clicking Open calls ipc.openProject with the selected path", async () => {
    openDialogMock.mockResolvedValueOnce("/Users/jonathan/some/repo");
    openProjectMock.mockResolvedValueOnce({
      id: "proj-1",
      name: "repo",
      path: "/Users/jonathan/some/repo",
    });

    goToOpenStep();
    await waitFor(() => screen.getByRole("button", { name: /choose a folder/i }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /choose a folder/i }));
    });

    // Wait for preview row
    await waitFor(() => screen.getByText("repo"));

    // Click Open
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^open the folder$/i }));
    });

    await waitFor(() => {
      expect(openProjectMock).toHaveBeenCalledWith("/Users/jonathan/some/repo");
    });
  });

  it("shows rouge error inline when openProject rejects (e.g. not a git repo)", async () => {
    openDialogMock.mockResolvedValueOnce("/Users/jonathan/not-a-repo");
    openProjectMock.mockRejectedValueOnce("not a git repository");

    goToOpenStep();
    await waitFor(() => screen.getByRole("button", { name: /choose a folder/i }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /choose a folder/i }));
    });

    await waitFor(() => screen.getByText("not-a-repo"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^open the folder$/i }));
    });

    await waitFor(() => {
      expect(screen.getByText(/not a git repository/i)).toBeInTheDocument();
    });
  });

  it("when the picker is cancelled (returns null), form stays on unselected state", async () => {
    openDialogMock.mockResolvedValueOnce(null);

    goToOpenStep();
    await waitFor(() => screen.getByRole("button", { name: /choose a folder/i }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /choose a folder/i }));
    });

    // No preview row — still shows the Choose a folder button
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /choose a folder/i })).toBeInTheDocument();
    });
    // Open CTA button should remain disabled
    expect(screen.getByRole("button", { name: /^open the folder$/i })).toBeDisabled();
  });
});

// ─── The room (Atelier, refined, #1352, spec §4.7) ──────────────────────────

describe("NewProjectFlow — the room", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  it("heads the room with Back, the step index and Close, and Close calls onBack", () => {
    const { onBack } = render_flow();
    expect(screen.getByRole("region", { name: "A new project" })).toBeInTheDocument();
    const steps = screen.getByRole("list", { name: "Steps" });
    expect(steps).toHaveTextContent("1Type");
    expect(steps).toHaveTextContent("2Details");
    expect(screen.getByRole("button", { current: "step" })).toHaveTextContent("Type");
    fireEvent.click(screen.getByRole("button", { name: "Close (Esc)" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("Back on the details returns to the types; on the types it leaves the room", async () => {
    const { onBack } = render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
    await screen.findByText("Clone a repository");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Where does it begin?")).toBeInTheDocument();
    expect(onBack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("Escape leaves the room, but not while a field has focus", async () => {
    const { onBack } = render_flow();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
    const url = await screen.findByPlaceholderText(/paste a git remote url/i);
    fireEvent.keyDown(url, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("the type cards are a radiogroup with one tab stop; arrows move and never choose", async () => {
    render_flow();
    const group = screen.getByRole("radiogroup", { name: "Project type" });
    const cards = Array.from(group.querySelectorAll('[role="radio"]')) as HTMLElement[];
    expect(cards.map((c) => c.getAttribute("aria-checked"))).toEqual(["false", "false", "false", "false"]);
    expect(cards.map((c) => c.tabIndex)).toEqual([0, -1, -1, -1]);
    cards[0].focus();
    fireEvent.keyDown(cards[0], { key: "ArrowRight" });
    expect(cards[1]).toHaveFocus();
    fireEvent.keyDown(cards[1], { key: "ArrowDown" });
    expect(cards[3]).toHaveFocus();
    expect(screen.getByText("Where does it begin?")).toBeInTheDocument();
    // A click chooses, and the room opens that type's details.
    fireEvent.click(cards[3]);
    expect(await screen.findByText("What do you want to build?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    const chosen = await screen.findByRole("radio", { name: /from a prompt/i });
    expect(chosen).toHaveAttribute("aria-checked", "true");
    expect(chosen.className).toContain("border-[var(--brass-dim)]");
  });

  it("names its cards with the spec's words and retires Sparkles for PenLine", () => {
    const { container } = render_flow();
    expect(screen.getByText("A fresh git repository on this Mac.")).toBeInTheDocument();
    expect(screen.getByText("From a remote Git URL.")).toBeInTheDocument();
    expect(screen.getByText("A folder already on this Mac.")).toBeInTheDocument();
    expect(screen.getByText("Describe it. A crew builds the first slice.")).toBeInTheDocument();
    expect(screen.getByText("You can also drop a folder anywhere on this window.")).toBeInTheDocument();
    expect(container.querySelector(".lucide-sparkles")).toBeNull();
    expect(container.querySelector(".lucide-pen-line")).not.toBeNull();
  });

  it("a folder dropped through Tauri's drag-drop channel opens the Open details with it", async () => {
    render_flow();
    await waitFor(() => expect(onFileDropMock).toHaveBeenCalledTimes(1));
    act(() => fireFileDrop({ type: "enter" }));
    // While a drag is over the window the room is outlined.
    expect(document.querySelector(".border-dashed")).not.toBeNull();
    await act(async () => {
      fireFileDrop({ type: "drop", paths: ["/Users/sample-person/Projects/sketchbook"] });
    });
    expect(pathIsDirMock).toHaveBeenCalledWith("/Users/sample-person/Projects/sketchbook");
    expect(await screen.findByText("Open a folder")).toBeInTheDocument();
    expect(screen.getByText("/Users/sample-person/Projects/sketchbook")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^open the folder$/i })).not.toBeDisabled();
    expect(document.querySelector(".border-dashed")).toBeNull();
    expect(screen.queryByTestId("new-project-drop-error")).toBeNull();
  });

  it("a dropped file that isn't a folder stays on the step with a rouge line", async () => {
    render_flow();
    await waitFor(() => expect(onFileDropMock).toHaveBeenCalled());
    await act(async () => {
      fireFileDrop({ type: "drop", paths: ["/Users/sample-person/notes.txt"] });
    });
    const line = await screen.findByTestId("new-project-drop-error");
    expect(line).toHaveTextContent("notes.txt isn't a folder. Drop a folder to open it as a project.");
    expect(line).toHaveClass("text-octo-rouge");
    expect(screen.getByText("Where does it begin?")).toBeInTheDocument();
    // Choosing a type clears it.
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
    await screen.findByText("Clone a repository");
    expect(screen.queryByTestId("new-project-drop-error")).toBeNull();
  });

  it("ignores drops, and draws no outline, while a clone is under way", async () => {
    cloneProjectMock.mockReset().mockReturnValue(new Promise(() => {}));
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /clone/i }));
    fireEvent.change(await screen.findByPlaceholderText(/paste a git remote url/i), {
      target: { value: "https://github.com/sample-org/sample-project.git" },
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /clone it/i })).not.toBeDisabled());
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /clone it/i }));
    });
    await waitFor(() => expect(cloneProjectMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    act(() => fireFileDrop({ type: "enter" }));
    expect(document.querySelector(".border-dashed")).toBeNull();
    await act(async () => {
      fireFileDrop({ type: "drop", paths: ["/Users/sample-person/Projects/sketchbook"] });
    });
    expect(pathIsDirMock).not.toHaveBeenCalled();
    expect(screen.getByText("Clone a repository")).toBeInTheDocument();
    expect(screen.queryByText("Open a folder")).toBeNull();
  });

  it("ignores drops while a project is being created, and a check that answers after it began", async () => {
    render_flow();
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    // A check still out when the creation begins is dropped too.
    let answer!: (isDir: boolean) => void;
    pathIsDirMock.mockImplementationOnce(() => new Promise<boolean>((r) => (answer = r)));
    await act(async () => {
      fireFileDrop({ type: "drop", paths: ["/Users/sample-person/Projects/sketchbook"] });
    });
    try {
      act(() => useProjectStore.setState({ loading: true }));
      await act(async () => answer(true));
      expect(screen.queryByText("Open a folder")).toBeNull();
      pathIsDirMock.mockClear();
      act(() => fireFileDrop({ type: "enter" }));
      expect(document.querySelector(".border-dashed")).toBeNull();
      await act(async () => {
        fireFileDrop({ type: "drop", paths: ["/Users/sample-person/Projects/sketchbook"] });
      });
      expect(pathIsDirMock).not.toHaveBeenCalled();
      expect(screen.getByText("Where does it begin?")).toBeInTheDocument();
    } finally {
      act(() => useProjectStore.setState({ loading: false }));
    }
    // Once it is done, a drop is taken again.
    await act(async () => {
      fireFileDrop({ type: "drop", paths: ["/Users/sample-person/Projects/sketchbook"] });
    });
    expect(await screen.findByText("Open a folder")).toBeInTheDocument();
  });

  it("stops listening for drops when the room closes", async () => {
    const { unmount } = render_flow();
    await waitFor(() => expect(fileDropHandlers.size).toBe(1));
    unmount();
    expect(fileDropUnlisten).toHaveBeenCalledTimes(1);
    expect(fileDropHandlers.size).toBe(0);
  });

  it("an Escape the room handles never reaches the listeners behind it", () => {
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    try {
      const { onBack } = render_flow();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(behind).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", behind);
    }
  });

  it("a fact's open popover takes Escape before the room", () => {
    const onBack = vi.fn();
    function FactHost() {
      const [open, setOpen] = useState(true);
      return (
        <Fact
          icon={CircleDollarSign}
          label="At most"
          value="$1.50"
          title="The most this build may cost"
          open={open}
          onToggle={() => setOpen((v) => !v)}
          onClose={() => setOpen(false)}
          popLabel="At most"
        >
          <p>The crew stops and asks when it reaches this.</p>
        </Fact>
      );
    }
    render(
      <>
        <NewProjectFlow onBack={onBack} onGenesis={vi.fn()} onSketch={vi.fn()} />
        <FactHost />
      </>,
    );
    expect(screen.getByRole("dialog", { name: "At most" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: /at most/i }), { key: "Escape" });
    // The popover closed, and the room stayed.
    expect(screen.queryByRole("dialog", { name: "At most" })).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    // With the popover closed, the next Escape is the room's.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("moves focus into the room when it opens and back to Add a project when it closes", () => {
    const onBack = vi.fn();
    function Host({ open }: { open: boolean }) {
      return (
        <>
          <button type="button">Add a project</button>
          {open && <NewProjectFlow onBack={onBack} onGenesis={vi.fn()} onSketch={vi.fn()} />}
        </>
      );
    }
    const { rerender } = render(<Host open={false} />);
    const opener = screen.getByRole("button", { name: "Add a project" });
    opener.focus();
    rerender(<Host open />);
    expect(screen.getByRole("radio", { name: /empty/i })).toHaveFocus();
    rerender(<Host open={false} />);
    expect(opener).toHaveFocus();
  });

  it("Begin a new study is the ceremonial CTA, and says why it waits for a name", async () => {
    render_flow();
    fireEvent.click(screen.getByRole("radio", { name: /empty/i }));
    const cta = await screen.findByRole("button", { name: /begin a new study/i });
    expect(cta).toHaveAttribute("data-variant", "ceremonial");
    expect(cta).toHaveAttribute("aria-disabled", "true");
    expect(cta).toHaveAttribute("title", "Name the project first");
    expect(screen.getByText("Name the project first.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "sample-notes" } });
    expect(cta).not.toHaveAttribute("aria-disabled");
  });
});
