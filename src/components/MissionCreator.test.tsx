import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { MissionCreator } from "./MissionCreator";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { useCompanionPrefs } from "../stores/companionPrefsStore";
import { useIssuesStore } from "../stores/issuesStore";
import * as ipcModule from "../lib/ipc";
import type { Workspace } from "../lib/types";

// Mock ipc
vi.mock("../lib/ipc", () => ({
  ipc: {
    updateWorkspaceLink: vi.fn().mockResolvedValue(undefined),
    createWorkspace: vi.fn(),
    setProjectSetupScript: vi.fn().mockResolvedValue(undefined),
    conductorSetupScript: vi.fn().mockResolvedValue(null),
    shareWithMissions: vi.fn(),
    setShareWithMissions: vi.fn().mockResolvedValue(undefined),
    listBranches: vi.fn(),
    listPrs: vi.fn(),
    ensurePrBranch: vi.fn(),
    getIssue: vi.fn(),
  },
}));

const { mockPushToast, mockMoveToGroup, mockSeedComposer } = vi.hoisted(() => ({
  mockPushToast: vi.fn(),
  mockMoveToGroup: vi.fn().mockResolvedValue(true),
  mockSeedComposer: vi.fn(),
}));
vi.mock("../stores/chatStore", () => ({ useChatStore: { getState: () => ({ seedComposer: mockSeedComposer }) } }));
vi.mock("./Toasts", () => ({ pushToast: mockPushToast }));
vi.mock("../lib/groupActions", () => ({ moveMissionToGroup: mockMoveToGroup }));

// Mock workspaceStore
vi.mock("../stores/workspaceStore", () => {
  const mockLoad = vi.fn().mockResolvedValue(undefined);
  const mockCreate = vi.fn();
  const store = vi.fn(() => mockCreate) as unknown as typeof import("../stores/workspaceStore").useWorkspaceStore;
  (store as unknown as { getState: () => { load: typeof mockLoad } }).getState = () => ({ load: mockLoad });
  return { useWorkspaceStore: store };
});

const mockWorkspace: Workspace = {
  id: "ws-new-1",
  projectId: "proj-1",
  name: "add-dark-mode",
  task: "Add dark mode",
  branch: "add-dark-mode",
  worktreePath: null,
  setupScript: "",
  status: "active",
  createdAt: "2026-01-01",
  lastActive: "2026-01-01",
  glyph: null,
  tint: null,
  testCommand: null,
  linkedIssueKey: null,
  fromBranch: null,
};

const TASK_PLACEHOLDER = /What should this mission accomplish/i;

// ─── Flow helpers (3 steps: Intent → Task & branch → Setup) ──────────

/** Step 1 (Intent) → Step 2 (Task & branch). Default intent is `build`. */
async function gotoTask() {
  fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
  return (await screen.findByPlaceholderText(TASK_PLACEHOLDER)) as HTMLInputElement;
}

/** From Step 2, advance to Step 3 (Setup) via the task input's Enter, then
 *  begin the mission. Enter avoids any transient two-"Continue" ambiguity. */
async function beginMission() {
  const taskInput = screen.getByPlaceholderText(TASK_PLACEHOLDER);
  fireEvent.keyDown(taskInput, { key: "Enter" });
  fireEvent.click(await screen.findByRole("button", { name: /^Begin the mission/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useCompanionPrefs.setState({ setupScriptByProject: {} });
  vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue(null);
  vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
    saved: { link: [], copy: [] },
    available: { link: [], copy: [] },
  });
  vi.mocked(ipcModule.ipc.setShareWithMissions).mockResolvedValue(undefined);
  vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockResolvedValue(mockWorkspace));
  vi.mocked(ipcModule.ipc.listBranches).mockResolvedValue({
    local: ["main", "release/1.0"],
    remote: ["origin/dev"],
  });
});

describe("MissionCreator · Share with new missions", () => {
  function offer() {
    vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
      saved: { link: [], copy: [] },
      available: { link: ["node_modules"], copy: [".env"] },
    });
  }

  it("shows nothing when the main checkout has nothing to share", async () => {
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await gotoTask();
    fireEvent.keyDown(screen.getByPlaceholderText(TASK_PLACEHOLDER), { key: "Enter" });
    await screen.findByRole("button", { name: /^Begin the mission/ });
    expect(screen.queryByText("Share with new missions")).not.toBeInTheDocument();
  });

  it("offers what the checkout has, all off, and saves the choice before the worktree is made", async () => {
    offer();
    const order: string[] = [];
    vi.mocked(ipcModule.ipc.setShareWithMissions).mockImplementation(async () => {
      order.push("save");
    });
    const mockCreate = vi.fn().mockImplementation(async () => {
      order.push("create");
      return mockWorkspace;
    });
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await gotoTask();
    fireEvent.keyDown(screen.getByPlaceholderText(TASK_PLACEHOLDER), { key: "Enter" });
    const link = await screen.findByRole("switch", { name: "Link node_modules into new missions" });
    const copy = screen.getByRole("switch", { name: "Copy .env into new missions" });
    expect(link).toHaveAttribute("aria-checked", "false");
    expect(copy).toHaveAttribute("aria-checked", "false");
    const copyText = screen.getByText(/A linked folder is the main checkout's own folder, not a copy/);
    expect(copyText).toHaveTextContent(
      "an install or a clean run inside a mission changes it for the main checkout and for every other mission",
    );
    expect(copyText).toHaveTextContent("so agents in the mission can read it");
    expect(copyText).toHaveTextContent("Routines and workspaces created over MCP don't share.");
    expect(screen.getByText("Copied into the worktree, readable by the mission's agents.")).toBeInTheDocument();
    fireEvent.click(link);
    fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(ipcModule.ipc.setShareWithMissions).toHaveBeenCalledWith("proj-1", { link: ["node_modules"], copy: [] });
    expect(order).toEqual(["save", "create"]);
  });

  it("warns when a folder is linked and the setup script installs or cleans", async () => {
    offer();
    useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm ci\nnpm run build" } });
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await gotoTask();
    fireEvent.keyDown(screen.getByPlaceholderText(TASK_PLACEHOLDER), { key: "Enter" });
    const link = await screen.findByRole("switch", { name: "Link node_modules into new missions" });
    // Nothing is linked yet, so there is nothing to warn about.
    expect(screen.queryByText(/This setup script runs/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Copy .env into new missions" }));
    expect(screen.queryByText(/This setup script runs/)).not.toBeInTheDocument();
    fireEvent.click(link);
    expect(
      screen.getByText(
        "This setup script runs npm ci. With node_modules linked, that changes the main checkout's folder, for the main checkout and for every other mission.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(link);
    expect(screen.queryByText(/This setup script runs/)).not.toBeInTheDocument();
  });

  it("doesn't write an unchanged list", async () => {
    vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
      saved: { link: [], copy: [".env"] },
      available: { link: [], copy: [".env"] },
    });
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await gotoTask();
    fireEvent.keyDown(screen.getByPlaceholderText(TASK_PLACEHOLDER), { key: "Enter" });
    expect(await screen.findByRole("switch", { name: "Copy .env into new missions" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    expect(ipcModule.ipc.setShareWithMissions).not.toHaveBeenCalled();
  });

  it("a failed save stops before the mission is created", async () => {
    offer();
    vi.mocked(ipcModule.ipc.setShareWithMissions).mockRejectedValue("db locked");
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await gotoTask();
    fireEvent.keyDown(screen.getByPlaceholderText(TASK_PLACEHOLDER), { key: "Enter" });
    fireEvent.click(await screen.findByRole("switch", { name: "Copy .env into new missions" }));
    fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
    expect(await screen.findByText(/Couldn't save what this project shares with new missions: db locked/)).toBeInTheDocument();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("MissionCreator", () => {
  it("pre-fills the task input when initialTask is provided", async () => {
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
    );
    const input = await gotoTask();
    expect(input.value).toBe("Add dark mode");
  });

  it("always shows a Close control that cancels the creator", async () => {
    const onCancel = vi.fn();
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" />,
    );
    await gotoTask();
    const close = await screen.findByRole("button", { name: "Close · Esc" });
    expect(close).toHaveAttribute("title", "Close · Esc");
    fireEvent.click(close);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("Escape closes the creator and prevents the default (so the OS doesn't exit fullscreen)", () => {
    const onCancel = vi.fn();
    render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} />);
    const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    window.dispatchEvent(ev);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("calls ipc.updateWorkspaceLink with the new workspace id and key after create when linkIssueKeyOnCreate is set", async () => {
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    const onCreated = vi.fn();
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" linkIssueKeyOnCreate="PROJ-99" />,
    );
    await gotoTask();
    await beginMission();
    await waitFor(() => {
      expect(vi.mocked(ipcModule.ipc.updateWorkspaceLink)).toHaveBeenCalledWith("ws-new-1", "PROJ-99");
    });
    expect(onCreated).toHaveBeenCalled();
  });

  it("names an Epiku story, not a Jira ticket, when linking it fails (#1283)", async () => {
    useIssuesStore.setState({ trackerByProject: { "proj-1": { choice: "epiku", epikuProject: null, active: "epiku" } } });
    vi.mocked(ipcModule.ipc.updateWorkspaceLink).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockResolvedValue(mockWorkspace));
    const onCreated = vi.fn();
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/sample-project" onCreated={onCreated} onCancel={vi.fn()} initialTask="Sample story" linkIssueKeyOnCreate="ST-1.1" />,
    );
    await gotoTask();
    await beginMission();
    expect(await screen.findByText(/linking the Epiku story failed/)).toBeInTheDocument();
    expect(screen.queryByText(/Jira ticket/)).not.toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
    useIssuesStore.setState({ trackerByProject: {} });
  });

  it("does NOT call ipc.updateWorkspaceLink when linkIssueKeyOnCreate is not set", async () => {
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    const onCreated = vi.fn();
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
    );
    await gotoTask();
    await beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(vi.mocked(ipcModule.ipc.updateWorkspaceLink)).not.toHaveBeenCalled();
  });

  it("puts the new mission in the group it was started from", async () => {
    vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockResolvedValue(mockWorkspace));
    const onCreated = vi.fn();
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" groupId="group-7" />,
    );
    await gotoTask();
    await beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockMoveToGroup).toHaveBeenCalledWith("ws-new-1", "group-7");
  });

  it("leaves groups alone without a target group, and never steals an adopted workspace from its group", async () => {
    const onCreated = vi.fn();
    const { unmount } = render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
    );
    await gotoTask();
    await beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    unmount();

    // The branch already had a workspace, and it sits in another group.
    vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockResolvedValue({ ...mockWorkspace, groupId: "group-1" }));
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" groupId="group-7" />,
    );
    await gotoTask();
    await beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(2));
    expect(mockMoveToGroup).not.toHaveBeenCalled();
  });

  // ─── Step 1: intent ────────────────────────────────────────────────

  describe("intent step", () => {
    it("defaults to `build` and passes it to create", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      // create(projectId, projectPath, name, task, branch, fromBranch, setupScript, intent, gitIsolation)
      expect(mockCreate.mock.calls[0][7]).toBe("build");
    });

    it("picking the Fix card records `fix` and advances to the task step", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Fix the bug" />,
      );
      fireEvent.click(screen.getByText("Fix something broken"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER); // advanced to step 2
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][7]).toBe("fix");
    });

    it("a Review mission is read-only by default — records `review` with `readonly` git isolation", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Audit the auth flow" />,
      );
      fireEvent.click(screen.getByText("Review the work"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      // Git is a choice, read-only by default, with no Runs in while it is.
      const git = screen.getByRole("button", { name: "Git: Read-only" });
      expect(git).toHaveAttribute("data-tour", "mission-git-local");
      expect(git.getAttribute("title")).toMatch(/enforced by the sandbox rather than asked of the agent/);
      expect(screen.queryByRole("button", { name: /^Runs in:/ })).toBeNull();
      expect(screen.queryByText("Own worktree")).not.toBeInTheDocument();
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][7]).toBe("review");
      expect(mockCreate.mock.calls[0][8]).toBe("readonly");
      expect(mockCreate.mock.calls[0][9]).toBe("none");
    });

    it("Runs locally, ships nothing sends `ephemeral` and shows Runs in, as Test a ticket does", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Startup got 2x slower" />,
      );
      fireEvent.click(screen.getByText("Chase a regression"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      fireEvent.click(screen.getByRole("button", { name: "Git: Read-only" }));
      const list = screen.getByRole("radiogroup", { name: "Git: read-only or runs locally" });
      expect(within(list).getByRole("radio", { name: /^Read-only/ })).toHaveAttribute("aria-checked", "true");
      const local = within(list).getByRole("radio", { name: /^Runs locally, ships nothing/ });
      expect(local).toHaveTextContent(/Octopush refuses the git pushes, pull requests/);
      fireEvent.click(local);
      expect(screen.getByRole("button", { name: "Git: Runs locally, ships nothing" })).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
      fireEvent.click(within(screen.getByRole("radiogroup", { name: "Execution isolation" })).getByRole("radio", { name: /a sandbox/ }));
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const call = mockCreate.mock.calls[0];
      expect([call[7], call[8], call[9]]).toEqual(["perf", "ephemeral", "sandbox"]);
    });

    it("a review from a PR with Runs locally sends `ephemeral`, based on the PR head", async () => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([{ number: 42, title: "Keep the return path", headRefName: "feat/return-path", author: null }]);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockResolvedValue(undefined);
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} />);
      fireEvent.click(screen.getByText("Review the work"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      fireEvent.click(screen.getByTitle("Start from a pull request"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/from PR #42/);
      fireEvent.click(screen.getByRole("button", { name: "Git: Read-only" }));
      fireEvent.click(screen.getByRole("radio", { name: /^Runs locally, ships nothing/ }));
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const call = mockCreate.mock.calls[0];
      expect(vi.mocked(ipcModule.ipc.ensurePrBranch)).toHaveBeenCalledWith("/home/user/proj", 42, "feat/return-path");
      expect([call[3], call[5], call[7], call[8]]).toEqual(["Keep the return path", "feat/return-path", "review", "ephemeral"]);
    });

    it("a probe is labelled Spike, and its stored value is still `probe` (read-only by default)", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Why is startup slow" />,
      );
      expect(screen.queryByText(/Probe a question/)).toBeNull();
      expect(screen.getByText("Investigate, and prototype if it helps. Ships nothing.")).toBeInTheDocument();
      // No card says "Read-only": each is true for both Git choices.
      expect(screen.getByRole("radiogroup", { name: "Intent" })).not.toHaveTextContent(/Read-only/);
      fireEvent.click(screen.getByText("Spike a question"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][7]).toBe("probe");
      expect(mockCreate.mock.calls[0][8]).toBe("readonly");
    });

    it("a Perf (Chase a regression) mission records `perf` + defaults to `readonly`", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Startup got 2x slower" />,
      );
      fireEvent.click(screen.getByText("Chase a regression"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][7]).toBe("perf");
      expect(mockCreate.mock.calls[0][8]).toBe("readonly");
    });
  });

  describe("Test a ticket", () => {
    const ticket = { key: "ENG-42", summary: "Sign-in keeps the return path", url: "https://tracker.example.com/browse/ENG-42" };

    function openOnTest(onCreated = vi.fn()) {
      render(
        <MissionCreator
          projectId="proj-1"
          projectPath="/home/user/proj"
          onCreated={onCreated}
          onCancel={vi.fn()}
          initialTask={ticket.summary}
          linkIssueKeyOnCreate="ENG-42"
          initialIntent="test"
        />,
      );
    }

    beforeEach(() => {
      vi.mocked(ipcModule.ipc.listBranches).mockResolvedValue({ local: ["main", "feat/ENG-4-x"], remote: ["origin/ENG-42-sign-in"] });
      vi.mocked(ipcModule.ipc.getIssue).mockResolvedValue({ ...ticket, description: "Open /login?next=/billing and sign in." } as never);
    });

    it("is card 6 and opens on `test`, from the ticket's branch onto `test/<KEY>`, sending `ephemeral`", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      openOnTest(onCreated);
      const card = screen.getByText("Test a ticket").closest("button")!;
      expect(card).toHaveAttribute("data-tour", "mission-intent-test");
      expect(card).toHaveAttribute("role", "radio");
      expect(card).toHaveAttribute("aria-checked", "true");
      expect(card.textContent).toContain("6");
      await gotoTask();
      await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
      expect(screen.getByLabelText("Branch name")).toHaveValue("test/ENG-42");
      // The ticket the mission links shows under the task.
      expect(screen.getByText("ENG-42")).toBeInTheDocument();
      // Git reads "Ships nothing"; its popover says what that allows.
      const ships = screen.getByRole("button", { name: "Git: Ships nothing" });
      expect(ships).toHaveAttribute("data-tour", "mission-ships-nothing");
      fireEvent.click(ships);
      expect(await screen.findByText(/Octopush refuses the git pushes, pull requests/)).toBeInTheDocument();
      fireEvent.click(ships);
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const call = mockCreate.mock.calls[0];
      expect([call[4], call[5], call[7], call[8]]).toEqual(["test/ENG-42", "origin/ENG-42-sign-in", "test", "ephemeral"]);
      // The brief waits in the composer, unsent, read from the project's tracker.
      expect(ipcModule.ipc.getIssue).toHaveBeenCalledWith("ENG-42", "proj-1");
      expect(mockSeedComposer).toHaveBeenCalledWith(mockWorkspace.id, expect.stringContaining("Open /login?next=/billing and sign in."), { brief: true });
    });

    it("tests an Epiku story: from its dotted branch onto `test/ST-1.1`, with the story's text in the brief", async () => {
      vi.mocked(ipcModule.ipc.listBranches).mockResolvedValue({ local: ["main", "feat/ST-1.10-other", "feat/ST-1.1-sample"], remote: [] });
      vi.mocked(ipcModule.ipc.getIssue).mockResolvedValue({
        key: "ST-1.1",
        summary: "Sample story title",
        url: "https://epiku.example.com/?proyecto=sample-project",
        description: "Sample story markdown",
      } as never);
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator
          projectId="sample-project-id"
          projectPath="/home/user/sample-project"
          onCreated={onCreated}
          onCancel={vi.fn()}
          initialTask="Sample story title"
          linkIssueKeyOnCreate="ST-1.1"
          initialIntent="test"
        />,
      );
      await gotoTask();
      await screen.findByTitle(/^Base branch: feat\/ST-1\.1-sample/);
      expect(screen.getByLabelText("Branch name")).toHaveValue("test/ST-1.1");
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(ipcModule.ipc.getIssue).toHaveBeenCalledWith("ST-1.1", "sample-project-id");
      expect(mockSeedComposer).toHaveBeenCalledWith(
        mockWorkspace.id,
        expect.stringContaining("Test ST-1.1: Sample story title\nhttps://epiku.example.com/?proyecto=sample-project\n\nDescription:\nSample story markdown"),
        { brief: true },
      );
    });

    it("sends `ephemeral` from a pull request too, based on its head", async () => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([{ number: 42, title: "Keep the return path", headRefName: "feat/return-path", author: null }]);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockResolvedValue(undefined);
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      openOnTest(onCreated);
      await gotoTask();
      await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
      fireEvent.click(screen.getByTitle("Start from a pull request"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/from PR #42/);
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect([mockCreate.mock.calls[0][5], mockCreate.mock.calls[0][8]]).toEqual(["feat/return-path", "ephemeral"]);
    });

    it("seeds a brief that says the ticket couldn't be read when get_issue fails", async () => {
      vi.mocked(ipcModule.ipc.getIssue).mockRejectedValue(new Error("no tracker"));
      const onCreated = vi.fn();
      openOnTest(onCreated);
      await gotoTask();
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockSeedComposer).toHaveBeenCalledWith(mockWorkspace.id, expect.stringContaining("couldn't be read"), { brief: true });
    });
  });

  // ─── Step 2: isolation ─────────────────────────────────────────────

  describe("git isolation", () => {
    it("defaults to `worktree` and passes it to create", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][8]).toBe("worktree");
    });

    it("the Isolation disclosure is gone: From, Git and Runs in read at rest (#1352)", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      expect(screen.queryByRole("button", { name: "Isolation" })).toBeNull();
      expect(await screen.findByRole("button", { name: "From: main" })).toBeInTheDocument();
      const git = screen.getByRole("button", { name: "Git: Own worktree" });
      const exec = screen.getByRole("button", { name: "Runs in: this Mac" });
      // Facts: a button with a dialog popover, each with its key in the label voice.
      for (const f of [git, exec]) {
        expect(f).toHaveAttribute("aria-haspopup", "dialog");
        expect(f).toHaveAttribute("aria-expanded", "false");
        expect(f.querySelector(".octo-label")).not.toBeNull();
      }
    });

    it("Git → Ephemeral, chosen in its popover, goes to create", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      fireEvent.click(screen.getByRole("button", { name: "Git: Own worktree" }));
      const list = screen.getByRole("radiogroup", { name: "Git isolation" });
      expect(screen.getByRole("dialog", { name: "Git" })).toHaveClass("octo-menu-enter");
      fireEvent.click(within(list).getByRole("radio", { name: /Ephemeral/ }));
      expect(screen.queryByRole("radiogroup", { name: "Git isolation" })).toBeNull();
      expect(screen.getByRole("button", { name: "Git: Ephemeral" })).toHaveFocus();
      await beginMission();
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][8]).toBe("ephemeral");
      expect(mockCreate.mock.calls[0][9]).toBe("none");
    });

    it("Runs in → a sandbox goes to create; one fact's popover at a time", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      fireEvent.click(screen.getByRole("button", { name: "Git: Own worktree" }));
      expect(screen.getByRole("radiogroup", { name: "Git isolation" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
      expect(screen.queryByRole("radiogroup", { name: "Git isolation" })).toBeNull();
      const list = screen.getByRole("radiogroup", { name: "Execution isolation" });
      expect(within(list).getByRole("radio", { name: /this Mac/ })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(within(list).getByRole("radio", { name: /a sandbox/ }));
      expect(screen.getByRole("button", { name: "Runs in: a sandbox" })).toBeInTheDocument();
      await beginMission();
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][8]).toBe("worktree");
      expect(mockCreate.mock.calls[0][9]).toBe("sandbox");
    });

    it("Escape closes an open fact's popover, not the sheet", async () => {
      const onCancel = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" />,
      );
      await gotoTask();
      fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
      expect(screen.getByRole("radiogroup", { name: "Execution isolation" })).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape", cancelable: true, bubbles: true });
      expect(screen.queryByRole("radiogroup", { name: "Execution isolation" })).toBeNull();
      expect(onCancel).not.toHaveBeenCalled();
    });
  });

  describe("base branch", () => {
    const TRIGGER_TITLE = "Base branch: main — the new branch starts from here";

    it("defaults to the first listed branch (the repo default) when creating", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await waitFor(() => expect(screen.getByTitle(TRIGGER_TITLE)).toBeInTheDocument());
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][5]).toBe("main");
    });

    it("passes the picked branch as the base when creating", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await waitFor(() => expect(screen.getByTitle(TRIGGER_TITLE)).toBeInTheDocument());
      fireEvent.click(screen.getByTitle(TRIGGER_TITLE));
      fireEvent.click(screen.getByRole("menuitem", { name: /release\/1\.0/ }));
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][5]).toBe("release/1.0");
    });

    it("offers remote branches and passes the full origin-qualified name as the base", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await waitFor(() => expect(screen.getByTitle(TRIGGER_TITLE)).toBeInTheDocument());
      fireEvent.click(screen.getByTitle(TRIGGER_TITLE));
      expect(screen.getByText("REMOTE")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("menuitem", { name: "origin/dev" }));
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][5]).toBe("origin/dev");
    });

    it("still renders and creates with an empty base when listBranches fails", async () => {
      vi.mocked(ipcModule.ipc.listBranches).mockRejectedValue(new Error("not a repo"));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      expect(screen.getByText("Name the task and its branch")).toBeInTheDocument();
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][5]).toBe("");
    });
  });

  describe("editable branch name", () => {
    const BRANCH_TITLE = "Branch name — edit to set an exact name (e.g. feat/Foo)";

    it("renders the branch as an editable input that follows the task slug", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      const input = screen.getByTitle(BRANCH_TITLE) as HTMLInputElement;
      expect(input.tagName).toBe("INPUT");
      expect(input.value).toBe("add-dark-mode");
      fireEvent.change(screen.getByPlaceholderText(TASK_PLACEHOLDER), { target: { value: "Fix checkout bug" } });
      expect(input.value).toBe("fix-checkout-bug");
    });

    it("an edited branch override survives later task edits", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      const branchInput = screen.getByTitle(BRANCH_TITLE) as HTMLInputElement;
      fireEvent.change(branchInput, { target: { value: "my-branch" } });
      fireEvent.change(screen.getByPlaceholderText(TASK_PLACEHOLDER), { target: { value: "Something else entirely" } });
      expect(branchInput.value).toBe("my-branch");
    });

    it("keeps an explicit override VERBATIM on blur (case + slashes preserved, only trimmed)", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      const branchInput = screen.getByTitle(BRANCH_TITLE) as HTMLInputElement;
      fireEvent.change(branchInput, { target: { value: "  feat/Foo-Bar  " } });
      fireEvent.blur(branchInput);
      expect(branchInput.value).toBe("feat/Foo-Bar");
    });

    it("clearing the override on blur falls back to the task slug", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      const branchInput = screen.getByTitle(BRANCH_TITLE) as HTMLInputElement;
      fireEvent.change(branchInput, { target: { value: "my-branch" } });
      fireEvent.change(branchInput, { target: { value: "" } });
      fireEvent.blur(branchInput);
      expect(branchInput.value).toBe("add-dark-mode");
    });

    it("passes the overridden branch (and name) when creating", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      const branchInput = screen.getByTitle(BRANCH_TITLE);
      fireEvent.change(branchInput, { target: { value: "my-branch" } });
      fireEvent.blur(branchInput);
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][2]).toBe("my-branch");
      expect(mockCreate.mock.calls[0][4]).toBe("my-branch");
    });

    it("shows a quiet collision hint when the branch already exists, and clears it when it no longer collides", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      const branchInput = screen.getByTitle(BRANCH_TITLE);
      expect(screen.queryByText(/Branch exists/)).toBeNull();
      fireEvent.change(branchInput, { target: { value: "main" } });
      expect(screen.getByText("Branch exists — the workspace will reuse it")).toBeInTheDocument();
      fireEvent.change(branchInput, { target: { value: "fresh-branch" } });
      expect(screen.queryByText(/Branch exists/)).toBeNull();
    });

    it("a colliding branch does not block creation", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.change(screen.getByTitle(BRANCH_TITLE), { target: { value: "main" } });
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][4]).toBe("main");
    });
  });

  describe("start from a pull request", () => {
    const PR_BUTTON = "Start from a pull request";
    const CHIP_CLEAR = "Clear pull request base";
    const mockPrs = [
      { number: 42, title: "Add dark mode everywhere", headRefName: "feat/dark-mode", author: "octocat" },
      { number: 7, title: "Fix checkout bug", headRefName: "fix/checkout", author: null },
    ];

    beforeEach(() => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue(mockPrs);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockResolvedValue(undefined);
    });

    it("opens a menu listing PRs with number, title, and author", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      const row = await screen.findByRole("menuitem", { name: /#42/ });
      expect(row.textContent).toContain("Add dark mode everywhere");
      expect(row.textContent).toContain("octocat");
      expect(screen.getByRole("menuitem", { name: /#7/ })).toBeInTheDocument();
      expect(vi.mocked(ipcModule.ipc.listPrs)).toHaveBeenCalledWith("/home/user/proj");
    });

    it("picking a PR fetches its head, sets base, prefills empty task, shows the chip, and creates with `pr` isolation", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} />); // no initialTask
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await waitFor(() => {
        expect(vi.mocked(ipcModule.ipc.ensurePrBranch)).toHaveBeenCalledWith("/home/user/proj", 42, "feat/dark-mode");
      });
      const taskInput = screen.getByPlaceholderText(TASK_PLACEHOLDER) as HTMLInputElement;
      expect(taskInput.value).toBe("Add dark mode everywhere");
      expect(screen.getByTitle(/^Base branch: feat\/dark-mode/)).toBeInTheDocument();
      expect(screen.getByText(/from PR #42/)).toBeInTheDocument();
      await beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][5]).toBe("feat/dark-mode");
      // Picking a PR overrides isolation to `pr`.
      expect(mockCreate.mock.calls[0][8]).toBe("pr");
    });

    it("does not overwrite a task the user already typed", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Keep my words" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await waitFor(() => expect(screen.getByText(/from PR #42/)).toBeInTheDocument());
      const taskInput = screen.getByPlaceholderText(TASK_PLACEHOLDER) as HTMLInputElement;
      expect(taskInput.value).toBe("Keep my words");
    });

    it("clearing the chip restores the previous base", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/from PR #42/);
      expect(screen.getByTitle(/^Base branch: feat\/dark-mode/)).toBeInTheDocument();
      fireEvent.click(screen.getByTitle(CHIP_CLEAR));
      expect(screen.queryByText(/from PR #42/)).toBeNull();
      expect(screen.getByTitle(/^Base branch: main/)).toBeInTheDocument();
    });

    it("shows a quiet empty state when the GitHub CLI is unavailable", async () => {
      vi.mocked(ipcModule.ipc.listPrs).mockRejectedValue(new Error("GitHub CLI not available"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      expect(await screen.findByText("GitHub CLI not available")).toBeInTheDocument();
      expect(screen.queryByRole("menuitem")).toBeNull();
    });

    it("shows a quiet empty state when there are no open PRs", async () => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([]);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      expect(await screen.findByText("No open pull requests")).toBeInTheDocument();
    });

    it("a failed head fetch surfaces a quiet error and leaves base and chip untouched", async () => {
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockRejectedValue(new Error("network down"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/Could not fetch the pull request branch/);
      expect(screen.queryByText(/from PR #42/)).toBeNull();
      expect(screen.getByTitle(/^Base branch: main/)).toBeInTheDocument();
    });
  });

  describe("per-project setup-script template", () => {
    it("prefills the setup step with the project's last-used setup script", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm install && npm run prepare" } });
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" }); // → step 3
      const textarea = (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
      expect(textarea.value).toBe("npm install && npm run prepare");
    });

    it("leaves the setup step empty when the project has no remembered script", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      const textarea = (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
      expect(textarea.value).toBe("");
    });

    it("saves the script (even empty) back to the store on successful create", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "old script" } });
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      const textarea = (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(useCompanionPrefs.getState().setupScriptByProject["proj-1"]).toBe("");
    });

    it("also saves the template to the backend, where Routines read it", async () => {
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      const textarea = (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "pnpm install" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(ipcModule.ipc.setProjectSetupScript).toHaveBeenCalledWith("proj-1", "pnpm install");
      // A changed template is confirmed to the user.
      await waitFor(() =>
        expect(mockPushToast).toHaveBeenCalledWith(
          expect.objectContaining({ level: "info", title: "Setup script saved for this project" }),
        ),
      );
    });

    it("says the script becomes the project's template", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      expect(await screen.findByText(/Saved as this project's setup script/)).toBeInTheDocument();
    });

    it("stays quiet when the template didn't change", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm ci" } });
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      fireEvent.click(await screen.findByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      await waitFor(() => expect(ipcModule.ipc.setProjectSetupScript).toHaveBeenCalled());
      await Promise.resolve();
      expect(mockPushToast).not.toHaveBeenCalled();
    });

    it("toasts when the template can't be saved", async () => {
      vi.mocked(ipcModule.ipc.setProjectSetupScript).mockRejectedValueOnce(new Error("database is locked"));
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      const textarea = (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "make setup" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      await waitFor(() =>
        expect(mockPushToast).toHaveBeenCalledWith(
          expect.objectContaining({ level: "error", title: "Couldn't save the project's setup script" }),
        ),
      );
    });

    it("says where the script runs, and that a reused workspace never re-runs it", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.keyDown(taskInput, { key: "Enter" });
      expect(await screen.findByText(/Runs in a setup terminal inside the new worktree/)).toBeInTheDocument();
      expect(screen.getByText("Runs once in the new worktree. Remembered for this project.")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      const branchInput = await screen.findByLabelText("Branch name");
      fireEvent.change(branchInput, { target: { value: "release/1.0" } });
      fireEvent.keyDown(screen.getByPlaceholderText(TASK_PLACEHOLDER), { key: "Enter" });
      expect(await screen.findByText(/never in a workspace it reuses/)).toBeInTheDocument();
      expect(screen.queryByText(/the setup script runs in its worktree/)).toBeNull();
    });

    it("does not save the script when creation fails", async () => {
      const mockCreate = vi.fn().mockRejectedValue(new Error("boom"));
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      const textarea = (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "make setup" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await screen.findByText(/boom/);
      expect(useCompanionPrefs.getState().setupScriptByProject["proj-1"]).toBeUndefined();
    });
  });

  describe("Conductor setup prefill", () => {
    const CONDUCTOR_LINE = "From .conductor/settings.toml · edit before it runs";

    async function gotoSetup() {
      const taskInput = await gotoTask();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      return (await screen.findByPlaceholderText("npm install")) as HTMLTextAreaElement;
    }

    it("prefills from .conductor/settings.toml when the project has no template, and says so", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("cp \"$CONDUCTOR_ROOT_PATH/.env\" .env\nnpm install");
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await gotoSetup();
      await waitFor(() => expect(textarea.value).toBe("cp \"$CONDUCTOR_ROOT_PATH/.env\" .env\nnpm install"));
      expect(ipcModule.ipc.conductorSetupScript).toHaveBeenCalledWith("proj-1");
      const line = screen.getByText(CONDUCTOR_LINE);
      expect(line).toHaveAttribute("data-tour", "mission-setup-conductor");
      // A sans line in mute now (#1352: mono is for data, not sentences).
      expect(line.className).not.toContain("font-mono");
      expect(line.className).toContain("text-octo-mute");
      expect(line.className).toContain("octo-rise-in");
      // Only a prefill: nothing was created or saved.
      expect(mockCreate).not.toHaveBeenCalled();
      expect(ipcModule.ipc.setProjectSetupScript).not.toHaveBeenCalled();
    });

    it("counts the lines of a script taller than the field", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue(Array(9).fill("echo ok").join("\n"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoSetup();
      expect(await screen.findByText(`${CONDUCTOR_LINE} · 9 lines`)).toBeInTheDocument();
    });

    it("adds no port note when the script reads CONDUCTOR_PORT", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm run dev -- --port $CONDUCTOR_PORT");
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoSetup();
      expect(await screen.findByText(CONDUCTOR_LINE)).toBeInTheDocument();
      expect(screen.queryByText(/isn't set/)).not.toBeInTheDocument();
    });

    it("never asks when the project has a remembered template", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm ci" } });
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm install");
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await gotoSetup();
      expect(textarea.value).toBe("npm ci");
      expect(ipcModule.ipc.conductorSetupScript).not.toHaveBeenCalled();
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("stays empty and quiet without a Conductor script", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await gotoSetup();
      await waitFor(() => expect(ipcModule.ipc.conductorSetupScript).toHaveBeenCalled());
      expect(textarea.value).toBe("");
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("stays empty when the lookup fails", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockRejectedValue(new Error("no such command"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await gotoSetup();
      await waitFor(() => expect(ipcModule.ipc.conductorSetupScript).toHaveBeenCalled());
      expect(textarea.value).toBe("");
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("never overwrites what the user already typed", async () => {
      let resolve: (v: string | null) => void = () => {};
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockReturnValue(new Promise((r) => (resolve = r)));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await gotoSetup();
      fireEvent.change(textarea, { target: { value: "make setup" } });
      // The late answer is flushed (effects and state) before the assertions.
      await act(async () => {
        resolve("npm install");
      });
      expect(textarea.value).toBe("make setup");
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("hides the line once the field no longer holds what was read, and saves the edited script as the template", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm install");
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await gotoSetup();
      await screen.findByText(CONDUCTOR_LINE);
      fireEvent.change(textarea, { target: { value: "npm install && make" } });
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
      fireEvent.change(textarea, { target: { value: "" } });
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
      // Back to exactly what the file says: the source is true again.
      fireEvent.change(textarea, { target: { value: "npm install" } });
      expect(screen.getByText(CONDUCTOR_LINE)).toBeInTheDocument();
      fireEvent.change(textarea, { target: { value: "pnpm i" } });
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(ipcModule.ipc.setProjectSetupScript).toHaveBeenCalledWith("proj-1", "pnpm i");
    });
  });

  describe("doctrine pass", () => {
    it("crossfades Intent → Task → Setup and lands on a single Begin CTA", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      expect(screen.getByText("What is this mission about?")).toBeInTheDocument();
      const taskInput = await gotoTask();
      expect(screen.getByText("Name the task and its branch")).toBeInTheDocument();
      fireEvent.keyDown(taskInput, { key: "Enter" });
      expect(await screen.findByText("Set it up")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Begin the mission/ })).toBeInTheDocument();
      // The setup copy mentions "skip" — only a Skip *button* is forbidden.
      expect(screen.queryByRole("button", { name: /skip/i })).toBeNull();
    });

    it("Escape cancels the creator", () => {
      const onCancel = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" />);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("Escape with the branch menu open dismisses only the menu; a second Escape cancels", async () => {
      const onCancel = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" />);
      await gotoTask();
      const trigger = await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(trigger);
      expect(screen.getByRole("menu", { name: "Choose base branch" })).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape", cancelable: true, bubbles: true });
      expect(screen.queryByRole("menu", { name: "Choose base branch" })).toBeNull();
      expect(onCancel).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: "Escape", cancelable: true, bubbles: true });
      expect(onCancel).toHaveBeenCalledTimes(1);
    });

    it("an Escape already claimed by an inner layer (defaultPrevented) does NOT cancel", () => {
      const onCancel = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" />);
      const e = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
      e.preventDefault();
      window.dispatchEvent(e);
      expect(onCancel).not.toHaveBeenCalled();
    });

    it("Continue is the ink button with its key in a mono <kbd> (spec §3.6: Continue ↵)", () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const cont = screen.getByRole("button", { name: /^Continue/ });
      expect(cont).toHaveAttribute("data-variant", "ink");
      const kbd = cont.querySelector("kbd")!;
      expect(kbd).toHaveTextContent("↵");
      expect(kbd).toHaveClass("font-mono");
      // The footer's key hints, in mono at its left.
      expect(screen.getByText("1–6 to choose · Esc to cancel")).toHaveClass("font-mono");
    });

    it("every ↵ in the sheet is a key hint inside a <kbd>, on all three steps", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      /** The text nodes holding a ↵, and the ones that sit outside a <kbd>. */
      const returns = () => {
        const sheet = screen.getByTestId("mission-sheet");
        const walker = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
        const found: Text[] = [];
        for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent?.includes("↵")) found.push(n as Text);
        return { found, loose: found.filter((t) => !t.parentElement?.closest("kbd")) };
      };
      let r = returns();
      expect(r.found.length).toBeGreaterThan(0);
      expect(r.loose).toEqual([]);
      const task = await gotoTask();
      r = returns();
      expect(r.found.length).toBeGreaterThan(0);
      expect(r.loose).toEqual([]);
      fireEvent.keyDown(task, { key: "Enter" });
      await screen.findByPlaceholderText("npm install");
      r = returns();
      expect(r.found.map((t) => t.textContent)).toContain("⌘↵");
      expect(r.loose).toEqual([]);
    });

    it("Back buttons carry no arrow glyphs in their text", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const noArrows = (el: HTMLElement) => expect(el.textContent).not.toMatch(/[←→⟶↵«»‹›]/);
      // Step 1 has no Back (the persistent Close is the exit).
      screen.queryAllByRole("button", { name: /back/i }).forEach(noArrows);
      const taskInput = await gotoTask();
      screen.queryAllByRole("button", { name: /back/i }).forEach(noArrows); // step 2 Back
      fireEvent.keyDown(taskInput, { key: "Enter" });
      await screen.findByRole("button", { name: /^Begin the mission/ });
      screen.queryAllByRole("button", { name: /back/i }).forEach(noArrows); // step 3 Back
    });
  });
});

// ─── Atelier, refined (#1352, PR 10): the wizard sheet ───────────────

describe("MissionCreator · the sheet (#1352)", () => {
  function open(props: Partial<React.ComponentProps<typeof MissionCreator>> = {}) {
    const onCancel = vi.fn();
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/sample-shop" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" {...props} />,
    );
    return { onCancel };
  }

  it("is a ModalShell sheet: a named modal dialog, 14px, panel, lifted, its header and footer", () => {
    open();
    const dialog = screen.getByRole("dialog", { name: "A new mission" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveClass("octo-scrim");
    const sheet = screen.getByTestId("mission-sheet");
    expect(sheet).toHaveClass("rounded-sheet", "bg-octo-panel", "border-octo-hairline", "shadow-[var(--lift-float)]");
    // The project as a chip, named after the folder when the store doesn't know it.
    expect(within(sheet).getByText("sample-shop")).toBeInTheDocument();
    // One serif headline.
    const h = screen.getByRole("heading", { name: "What is this mission about?" });
    expect(h).toHaveClass("font-serif", "text-[24px]");
    expect(h).not.toHaveClass("italic");
    expect(sheet.querySelector("footer")).toHaveClass("bg-octo-onyx");
  });

  it("never closes on an outside click, like a macOS sheet", () => {
    const { onCancel } = open();
    fireEvent.click(screen.getByRole("dialog", { name: "A new mission" }));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("names the steps 1 Intent · 2 Task & branch · 3 Setup, the current one marked", async () => {
    open({ initialTask: "" });
    const steps = within(screen.getByRole("navigation", { name: "Steps" })).getAllByRole("button");
    expect(steps.map((b) => b.textContent)).toEqual(["1Intent", "2Task & branch", "3Setup"]);
    expect(steps[0]).toHaveAttribute("aria-current", "step");
    expect(steps[0]).toHaveClass("text-octo-ivory");
    // Setup waits for a task.
    expect(steps[2]).toHaveAttribute("aria-disabled", "true");
    expect(steps[2]).toHaveAttribute("title", "Name the task first");
    fireEvent.click(steps[2]);
    expect(screen.getByText("What is this mission about?")).toBeInTheDocument();
    fireEvent.click(steps[1]);
    await screen.findByPlaceholderText(TASK_PLACEHOLDER);
    expect(steps[0]).toHaveClass("text-octo-sage");
    expect(steps[1]).toHaveAttribute("aria-current", "step");
    // Continue says why it waits.
    const cont = screen.getByRole("button", { name: /^Continue/ });
    expect(cont).toHaveAttribute("aria-disabled", "true");
    expect(cont).toHaveAttribute("title", "Name the task first");
  });

  it("the intents are one radiogroup with one tab stop; the arrows move the choice and the focus", () => {
    open();
    const group = screen.getByRole("radiogroup", { name: "Intent" });
    const cards = within(group).getAllByRole("radio");
    expect(cards).toHaveLength(6);
    expect(cards.filter((c) => c.tabIndex === 0)).toEqual([cards[0]]);
    expect(cards[0]).toHaveClass("border-[var(--brass-dim)]", "bg-[var(--brass-ghost)]");
    expect(cards[1]).toHaveClass("bg-octo-onyx", "border-octo-hairline-soft");
    // The chosen card's icon turns brass; titles are sans, not serif.
    expect(cards[0].querySelector("svg")).toHaveClass("text-octo-brass");
    expect(within(cards[0]).getByText("Build something new").className).not.toMatch(/font-serif/);
    cards[0].focus();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: /Fix something broken/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: /Fix something broken/ })).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByRole("radio", { name: /Spike a question/ })).toHaveFocus();
  });

  it("⌘↵ begins the mission from the setup step", async () => {
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    open();
    const task = await gotoTask();
    // Not from the task step: only Setup begins it.
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    expect(mockCreate).not.toHaveBeenCalled();
    fireEvent.keyDown(task, { key: "Enter" });
    const begin = await screen.findByRole("button", { name: /^Begin the mission/ });
    expect(begin).toHaveAttribute("data-variant", "ceremonial");
    expect(begin.querySelector("kbd")).toHaveTextContent("⌘↵");
    fireEvent.keyDown(await screen.findByPlaceholderText("npm install"), { key: "Enter", metaKey: true });
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
  });

  it("⌘↵ twice, or held, starts one create only", async () => {
    let finish!: (ws: typeof mockWorkspace) => void;
    const mockCreate = vi.fn(() => new Promise<typeof mockWorkspace>((r) => { finish = r; }));
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    open();
    const task = await gotoTask();
    fireEvent.keyDown(task, { key: "Enter" });
    const field = await screen.findByPlaceholderText("npm install");
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });
    fireEvent.keyDown(field, { key: "Enter", metaKey: true, repeat: true });
    // A click on Begin while it runs doesn't start another either.
    fireEvent.click(screen.getByRole("button", { name: /^Begin/ }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await act(async () => {
      finish(mockWorkspace);
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("a held ⌘↵ (a key repeat) never begins the mission", async () => {
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    open();
    const task = await gotoTask();
    fireEvent.keyDown(task, { key: "Enter" });
    const field = await screen.findByPlaceholderText("npm install");
    fireEvent.keyDown(field, { key: "Enter", metaKey: true, repeat: true });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("keeps the focus in the sheet across steps: each step's first field takes it", async () => {
    open();
    const sheet = screen.getByTestId("mission-sheet");
    // Step 1: the chosen card.
    expect(screen.getByRole("radio", { name: /Build something new/ })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
    // While the body crossfades, the sheet holds the focus.
    expect(sheet.contains(document.activeElement)).toBe(true);
    // Step 2: the Task field.
    expect(await screen.findByPlaceholderText(TASK_PLACEHOLDER)).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: /^Continue/ }));
    expect(sheet.contains(document.activeElement)).toBe(true);
    // Step 3: the setup script.
    expect(await screen.findByPlaceholderText("npm install")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(sheet.contains(document.activeElement)).toBe(true);
    expect(await screen.findByPlaceholderText(TASK_PLACEHOLDER)).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /Build something new/ })).toHaveFocus());
  });

  it("the Ships nothing account is a scroll region the keyboard can reach", async () => {
    open();
    fireEvent.keyDown(window, { key: "6" });
    await screen.findByPlaceholderText(TASK_PLACEHOLDER);
    fireEvent.click(screen.getByRole("button", { name: "Git: Ships nothing" }));
    const region = await screen.findByRole("region", { name: "What a mission that ships nothing allows" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveClass("overflow-y-auto");
    expect(region).toHaveTextContent(/Octopush refuses the git pushes/);
    // Where the tools on PATH are checked, and where only git push is
    // (#1786; bash, sh and dash terminals joined zsh in #1788).
    expect(region).toHaveTextContent(
      "Programs this workspace starts find git, gh and the publish and deploy tools on PATH behind the same check, in Talk, in crews and in zsh, bash, sh and dash terminals. In a fish terminal in Run, or one whose shell the barrier doesn't wrap, only git push is refused once the shell's startup files have run.",
    );
    region.focus();
    expect(region).toHaveFocus();
    // Focus inside the popover keeps it open.
    expect(screen.getByRole("dialog", { name: "Runs locally, ships nothing" })).toBeInTheDocument();
  });

  it("shows the branch preview under the Branch field: the base and the worktree path", async () => {
    open();
    await gotoTask();
    await screen.findByRole("button", { name: "From: main" });
    const preview = screen.getByTestId("mission-branch-preview");
    expect(preview).toHaveTextContent(/^from main · \/home\/user\/\.octopus-worktrees\/add-dark-mode-<id>$/);
    expect(preview).toHaveClass("font-mono");
  });

  it("offers Start from a pull request as a link under the task", async () => {
    open();
    await gotoTask();
    const link = screen.getByRole("button", { name: "Start from a pull request" });
    expect(link).toHaveTextContent("Start from a pull request");
    expect(link.className).not.toMatch(/font-mono/);
  });

  it("a failed create keeps the sheet and says why above the footer, with a way to copy it", async () => {
    vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockRejectedValue(new Error("worktree busy")));
    open();
    await gotoTask();
    await beginMission();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("worktree busy");
    expect(alert.nextElementSibling?.tagName).toBe("FOOTER");
    expect(within(alert).getByRole("button", { name: "Copy the error" })).toBeInTheDocument();
    expect(screen.getByTestId("mission-sheet")).toBeInTheDocument();
  });

  it("the share list is switch rows, sans help under mono names (the toggle pills retired)", async () => {
    vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
      saved: { link: ["node_modules"], copy: [] },
      available: { link: ["node_modules"], copy: [".env"] },
    });
    open();
    const task = await gotoTask();
    fireEvent.keyDown(task, { key: "Enter" });
    const link = await screen.findByRole("switch", { name: "Link node_modules into new missions" });
    expect(link).toHaveAttribute("aria-checked", "true");
    expect(link.textContent).toBe("");
    expect(screen.getByText("Share with new missions")).toHaveClass("octo-label");
    expect(screen.getByText("node_modules")).toHaveClass("font-mono");
    expect(screen.getByText("Linked: the main checkout's own folder.").className).not.toMatch(/font-mono/);
  });
});
