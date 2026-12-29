import { useState } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within, cleanup } from "@testing-library/react";
import { MissionCreator } from "./MissionCreator";
import { ModalShell } from "./ModalShell";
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
    freshestBranch: vi.fn(),
  },
}));

const { mockPushToast, mockMoveToGroup, mockSeedComposer, mockOpenPrs } = vi.hoisted(() => ({
  /** The rail's last read of the open pull requests, by project. */
  mockOpenPrs: {} as Record<string, unknown[]>,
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
  (store as unknown as { getState: () => unknown }).getState = () => ({ load: mockLoad, openPrsByProject: mockOpenPrs });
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

// ─── Flow helpers (two steps: Purpose → Task & branch) ───────────────

/** Step 1 (Purpose) → step 2 (Task & branch), on the purpose it opens on
 *  (`build`); a sheet opened on a purpose is already there. */
async function gotoTask() {
  if (!screen.queryByPlaceholderText(TASK_PLACEHOLDER)) fireEvent.keyDown(window, { key: "Enter" });
  return (await screen.findByPlaceholderText(TASK_PLACEHOLDER)) as HTMLInputElement;
}

const begin = () => screen.getByRole("button", { name: /^Begin/ });

function beginMission() {
  fireEvent.click(begin());
}

/** What a pick answers when the head is on `branch` now. */
const picked = (branch: string) => ({ state: "open" as const, branch });

/** The regions that are read out: under Branch and From, and in the Setup row. */
const regions = () => within(screen.getByTestId("mission-rows")).getAllByRole("status");
const branchStatus = () => regions()[0];
const fromStatus = () => regions()[1];
const setupStatus = () => regions()[regions().length - 1];

const setupRow = () => screen.getByRole("button", { name: /^Setup:/ });

/** Opens the Setup row in place and returns the script's field. */
async function openSetup() {
  await gotoTask();
  if (setupRow().getAttribute("aria-expanded") === "false") fireEvent.click(setupRow());
  return (await screen.findByRole("textbox", { name: "Setup script" })) as HTMLTextAreaElement;
}

const REPO_SCRIPT_LINE = "This repo brings its own setup script. Read it, then begin.";

/** Lets the moment pass that Begin does nothing in, after something took it
 *  back. */
async function aMomentLater() {
  const cta = screen.getByRole("button", { name: /^Begin/ });
  await waitFor(() => expect(cta).not.toHaveAttribute("aria-disabled"), { timeout: 2500 });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.mocked(ipcModule.ipc.freshestBranch).mockImplementation(async (_path, [branch], commit) => ({ branch, hasCommit: commit ? true : null }));
  for (const k of Object.keys(mockOpenPrs)) delete mockOpenPrs[k];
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
    await openSetup();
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
    await openSetup();
    const link = await screen.findByRole("switch", { name: "Link node_modules into new missions" });
    const copy = screen.getByRole("switch", { name: "Copy .env into new missions" });
    expect(link).toHaveAttribute("aria-checked", "false");
    expect(copy).toHaveAttribute("aria-checked", "false");
    // Each says what it costs, where it is turned on.
    expect(screen.getByText("The main checkout's own folder: an install here changes it everywhere.")).toBeInTheDocument();
    expect(screen.getByText("Copied in, where the mission's agents can read it.")).toBeInTheDocument();
    expect(screen.getByText("Links are kept out of commits in .git/info/exclude. Routines and MCP don't share.")).toBeInTheDocument();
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
    await openSetup();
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
    // Folded, the row keeps the warning beside what it shows.
    expect(screen.queryByRole("img", { name: /This setup script runs npm ci/ })).toBeNull();
    fireEvent.click(setupRow());
    expect(screen.getByRole("img", { name: /This setup script runs npm ci/ })).toHaveAttribute("title", expect.stringContaining("With node_modules linked"));
    fireEvent.click(setupRow());
    fireEvent.click(link);
    expect(screen.queryByText(/This setup script runs/)).not.toBeInTheDocument();
  });

  it("the Setup row names what is shared; a sandboxed mission gets none of it, and says so", async () => {
    vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
      saved: { link: ["node_modules"], copy: [".env"] },
      available: { link: ["node_modules"], copy: [".env"] },
    });
    useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm run build" } });
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await gotoTask();
    expect(await screen.findByRole("button", { name: "Setup: npm run build, shares node_modules, .env" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
    fireEvent.click(screen.getByRole("radio", { name: /a sandbox/ }));
    expect(setupRow()).toHaveAccessibleName("Setup: npm run build");
    fireEvent.click(setupRow());
    expect(screen.getByText("A sandboxed mission gets neither the links nor the env files.")).toBeInTheDocument();
  });

  it("doesn't write an unchanged list", async () => {
    vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
      saved: { link: [], copy: [".env"] },
      available: { link: [], copy: [".env"] },
    });
    const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
    vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
    render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
    await openSetup();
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
    await openSetup();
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
    beginMission();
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
    beginMission();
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
    beginMission();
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
    beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mockMoveToGroup).toHaveBeenCalledWith("ws-new-1", "group-7");
  });

  it("leaves groups alone without a target group, and never steals an adopted workspace from its group", async () => {
    const onCreated = vi.fn();
    const { unmount } = render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
    );
    await gotoTask();
    beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    unmount();

    // The branch already had a workspace, and it sits in another group.
    vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockResolvedValue({ ...mockWorkspace, groupId: "group-1" }));
    render(
      <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" groupId="group-7" />,
    );
    await gotoTask();
    beginMission();
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(2));
    expect(mockMoveToGroup).not.toHaveBeenCalled();
  });

  // ─── Step 1: purpose ───────────────────────────────────────────────

  describe("purpose step", () => {
    it("defaults to `build` and passes it to create", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      beginMission();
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
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][7]).toBe("fix");
    });

    it("every purpose gets a branch and a folder of its own, with nothing to choose about it, and Runs in shown (#2155)", async () => {
      const cards = [
        ["Build something new", "build"],
        ["Fix something broken", "fix"],
        ["Review the work", "review"],
        ["Spike a question", "probe"],
        ["Chase a regression", "perf"],
        ["Test a ticket", "test"],
      ];
      for (const [card, intent] of cards) {
        const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
        vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
        const onCreated = vi.fn();
        const { unmount } = render(
          <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Audit the auth flow" />,
        );
        fireEvent.click(screen.getByText(card));
        await screen.findByPlaceholderText(TASK_PLACEHOLDER);
        expect(screen.getByText("It gets its own branch and folder. The rest is filled in.")).toBeInTheDocument();
        expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveValue("audit-auth-flow");
        const rows = screen.getByTestId("mission-rows");
        expect([...rows.querySelectorAll(".octo-label")].map((l) => l.textContent)).toEqual(["Branch", "From", "Runs in", "Setup"]);
        expect(screen.getByTestId("mission-sheet")).not.toHaveTextContent(/ephemeral|throwaway|archived/i);
        fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
        fireEvent.click(within(screen.getByRole("radiogroup", { name: "Runs in" })).getByRole("radio", { name: /a sandbox/ }));
        beginMission();
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        const call = mockCreate.mock.calls[0];
        expect([call[7], call[8], call[9]]).toEqual([intent, "worktree", "sandbox"]);
        unmount();
      }
    });

    it("says what a purpose picks, and that all of it can be changed", () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} />);
      expect(screen.getByText("It picks the brief, the crew and the branch you start with. You can change all three.")).toBeInTheDocument();
    });

    it("no card says what a mission may not do (#2155)", () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Audit" />);
      const cards = screen.getByRole("radiogroup", { name: "Purpose" });
      expect(cards).not.toHaveTextContent(/read-only|ships? nothing/i);
      expect(cards).toHaveTextContent("Build it, run it, report what you found.");
      // `probe` is labelled Spike.
      expect(cards).toHaveTextContent("Investigate, and prototype if it helps.");
      expect(screen.queryByText(/Probe a question/)).toBeNull();
    });

    it("a review from a PR is based on the PR's head, on a branch of its own", async () => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([{ number: 42, title: "Keep the return path", headRefName: "feat/return-path", author: null }]);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockImplementation(async (_path, _number, head) => picked(head));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} />);
      fireEvent.click(screen.getByText("Review the work"));
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      fireEvent.click(screen.getByTitle("Start from a pull request"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/^PR #42/);
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const call = mockCreate.mock.calls[0];
      expect(vi.mocked(ipcModule.ipc.ensurePrBranch)).toHaveBeenCalledWith("/home/user/proj", 42, "feat/return-path", null, false);
      expect([call[3], call[4], call[5], call[7], call[8]]).toEqual(["Keep the return path", "keep-return-path", "feat/return-path", "review", "pr"]);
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

    it("opens past the purpose, on the task: one click begins it, from the ticket's branch onto `test/<KEY>`", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      openOnTest(onCreated);
      // Nothing to choose first, and the focus is where the person types.
      expect(screen.queryByRole("radiogroup")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Task" })).toHaveFocus();
      expect(screen.getByRole("textbox", { name: "Task" })).toHaveValue(ticket.summary);
      await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
      expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveValue("test/ENG-42");
      // The ticket the mission links, and where its brief goes.
      expect(screen.getByText("ENG-42")).toBeInTheDocument();
      expect(screen.getByText("Its brief waits in Talk until you send it.")).toBeInTheDocument();
      expect(screen.queryByText(/ships? nothing/i)).toBeNull();
      fireEvent.click(begin());
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      const call = mockCreate.mock.calls[0];
      expect([call[4], call[5], call[7], call[8]]).toEqual(["test/ENG-42", "origin/ENG-42-sign-in", "test", "worktree"]);
      // The brief waits in the composer, unsent, read from the project's tracker.
      expect(ipcModule.ipc.getIssue).toHaveBeenCalledWith("ENG-42", "proj-1");
      expect(mockSeedComposer).toHaveBeenCalledWith(mockWorkspace.id, expect.stringContaining("Open /login?next=/billing and sign in."), { brief: true });
    });

    it("Return begins it too, and only once", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      openOnTest();
      await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
      const task = screen.getByRole("textbox", { name: "Task" });
      fireEvent.keyDown(task, { key: "Enter" });
      fireEvent.keyDown(task, { key: "Enter" });
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    });

    it("begun before the branches are read, it waits for them: never from the default branch by accident", async () => {
      let read!: (b: { local: string[]; remote: string[] }) => void;
      vi.mocked(ipcModule.ipc.listBranches).mockReturnValue(new Promise((r) => (read = r)));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      openOnTest();
      fireEvent.click(begin());
      expect(await screen.findByRole("button", { name: /^Beginning/ })).toHaveAttribute("aria-disabled", "true");
      expect(mockCreate).not.toHaveBeenCalled();
      await act(async () => read({ local: ["main"], remote: ["origin/ENG-42-sign-in"] }));
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(mockCreate.mock.calls[0][5]).toBe("origin/ENG-42-sign-in");
    });

    describe("with no branch for the ticket", () => {
      const none = "No branch named for ENG-42 here, so it starts from main.";
      const pr = (branch: string, number: number, head = "abc123") => ({ branch, head, pr: { number, title: "Keep the return path", url: `https://github.com/sample/shop/pull/${number}` } });
      beforeEach(() => {
        vi.mocked(ipcModule.ipc.listBranches).mockResolvedValue({ local: ["main", "feat/ENG-4-x"], remote: ["origin/dev"] });
      });

      it("says where it starts from, until the person chooses", async () => {
        openOnTest();
        // The region is there first, so the line is read out as it comes.
        expect(fromStatus()).toBeEmptyDOMElement();
        await waitFor(() => expect(fromStatus()).toHaveTextContent(none));
        fireEvent.click(screen.getByTitle(/^Base branch: main/));
        fireEvent.click(screen.getByRole("menuitem", { name: "origin/dev" }));
        expect(fromStatus()).toBeEmptyDOMElement();
      });

      it("known before the step is on screen, it is still said after its region", async () => {
        render(<MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Sample" linkIssueKeyOnCreate="ENG-42" />);
        await act(async () => {});
        fireEvent.click(screen.getByText("Test a ticket"));
        await screen.findByPlaceholderText(TASK_PLACEHOLDER);
        expect(screen.getByTitle(/^Base branch: main/)).toBeInTheDocument();
        expect(fromStatus()).toBeEmptyDOMElement();
        await waitFor(() => expect(fromStatus()).toHaveTextContent(none));
      });

      it("the pull request the rail's last read knew is one click away, in the menu's list or not", async () => {
        mockOpenPrs["proj-1"] = [pr("feat/ENG-4-x", 9), pr("eng-42-sign-in", 42)];
        const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
        vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
        openOnTest();
        await waitFor(() => expect(fromStatus()).toHaveTextContent("ENG-42's branch isn't fetched, so it starts from main."));
        // Nothing was asked of the network for it.
        for (const asks of [ipcModule.ipc.listPrs, ipcModule.ipc.ensurePrBranch]) expect(asks).not.toHaveBeenCalled();
        const pick = within(fromStatus()).getByRole("button", { name: "Pick PR #42" });
        pick.focus();
        fireEvent.click(pick);
        // The button goes; the focus stays on the sheet, where Return begins.
        expect(screen.getByTestId("mission-sheet")).toHaveFocus();
        expect(await screen.findByText(/^PR #42/)).toBeInTheDocument();
        expect(ipcModule.ipc.listPrs).not.toHaveBeenCalled();
        expect(ipcModule.ipc.ensurePrBranch).toHaveBeenCalledWith("/home/user/proj", 42, "eng-42-sign-in", "https://github.com/sample/shop/pull/42", true);
        expect(fromStatus()).toBeEmptyDOMElement();
        expect(screen.getByRole("textbox", { name: "Task" })).toHaveValue(ticket.summary);
        fireEvent.click(begin());
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        expect([mockCreate.mock.calls[0][4], mockCreate.mock.calls[0][5], mockCreate.mock.calls[0][8]]).toEqual(["test/ENG-42", "eng-42-sign-in", "pr"]);
      });

      it("a pull request that is gone says so", async () => {
        mockOpenPrs["proj-1"] = [pr("ENG-42-sign-in", 42)];
        for (const [state, says] of [
          ["merged", "PR #42 is merged now, so it still starts from main."],
          ["closed", "PR #42 is closed now, so it still starts from main."],
          ["missing", "PR #42 isn't there any more, so it still starts from main."],
        ] as const) {
          vi.mocked(ipcModule.ipc.ensurePrBranch).mockResolvedValue({ state, branch: null });
          openOnTest();
          fireEvent.click(await screen.findByRole("button", { name: "Pick PR #42" }));
          await waitFor(() => expect(fromStatus()).toHaveTextContent(says));
          expect(screen.queryByRole("button", { name: "Pick PR #42" })).toBeNull();
          cleanup();
        }
      });

      it("one that can't be fetched keeps its button, and is asked for the same way again", async () => {
        mockOpenPrs["proj-1"] = [pr("ENG-42-sign-in", 42)];
        vi.mocked(ipcModule.ipc.ensurePrBranch).mockRejectedValueOnce("other: Git said: no route to host").mockResolvedValue(picked("ENG-42-sign-in"));
        openOnTest();
        fireEvent.click(await screen.findByRole("button", { name: "Pick PR #42" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't fetch PR #42, so it still starts from main.");
        expect(screen.getByText("Git said: no route to host")).toBeInTheDocument();
        // One way to try again, not one per line.
        fireEvent.click(screen.getByRole("button", { name: "Pick PR #42" }));
        expect(screen.getByTestId("mission-sheet")).toHaveFocus();
        await screen.findByText(/^PR #42/);
        const calls = vi.mocked(ipcModule.ipc.ensurePrBranch).mock.calls;
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual(calls[0]);
      });

      it("says nothing for a branch that is reused as it is, or for another purpose", async () => {
        openOnTest();
        await screen.findByText(none);
        fireEvent.change(screen.getByRole("textbox", { name: "Branch name" }), { target: { value: "feat/ENG-4-x" } });
        expect(screen.queryByText(/^No branch named/)).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Back" }));
        await screen.findByText("What is this mission about?");
        fireEvent.keyDown(window, { key: "1" });
        await screen.findByTitle(/^Base branch: main/);
        expect(screen.queryByText(/^No branch named/)).toBeNull();
      });

      it("a Begin that waited for the branches is held once for it, with the line in view", async () => {
        const proto = Element.prototype as unknown as { scrollIntoView?: unknown };
        const original = proto.scrollIntoView;
        const seen: Element[] = [];
        proto.scrollIntoView = function (this: Element) {
          seen.push(this);
        };
        try {
          for (const [fails, says] of [
            [false, none],
            [true, "Couldn't read this repo's branches. If test/ENG-42 exists, the mission reuses it."],
          ] as const) {
            let settle!: () => void;
            vi.mocked(ipcModule.ipc.listBranches).mockReturnValue(
              new Promise((resolve, reject) => (settle = () => (fails ? reject(new Error("no")) : resolve({ local: ["main"], remote: [] })))),
            );
            const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
            vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
            openOnTest();
            fireEvent.click(begin());
            await act(async () => settle());
            await waitFor(() => expect(fromStatus()).toHaveTextContent(says));
            expect(seen).toContain(fromStatus());
            const cta = screen.getByRole("button", { name: /^Begin the mission/ });
            expect(cta).toHaveAttribute("aria-disabled", "true");
            expect(cta).toHaveAttribute("title", "Read the line under From first");
            fireEvent.click(cta);
            fireEvent.keyDown(window, { key: "Enter" });
            await act(async () => {});
            expect(mockCreate).not.toHaveBeenCalled();
            await aMomentLater();
            fireEvent.click(cta);
            await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
            cleanup();
          }
        } finally {
          if (original) proto.scrollIntoView = original;
          else delete proto.scrollIntoView;
        }
      });
    });

    describe("testing it again", () => {
      const list = (local: string[], remote: string[]) => vi.mocked(ipcModule.ipc.listBranches).mockResolvedValue({ local, remote });

      it("starts from the ticket's branch, never the last test's, on a branch and in a folder of its own", async () => {
        const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
        vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
        const onCreated = vi.fn();
        list(["main", "test/ENG-42"], ["origin/ENG-42-sign-in", "origin/test/ENG-42"]);
        openOnTest(onCreated);
        await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
        expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveValue("test/ENG-42-2");
        expect(screen.getByText("The last test stays on test/ENG-42, as it was.")).toBeInTheDocument();
        fireEvent.click(begin());
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect([mockCreate.mock.calls[0][4], mockCreate.mock.calls[0][5]]).toEqual(["test/ENG-42-2", "origin/ENG-42-sign-in"]);
      });

      it("a third names the second; a name the person gave says nothing of either", async () => {
        list(["main", "test/ENG-42", "test/ENG-42-2"], ["origin/ENG-42-sign-in"]);
        openOnTest();
        expect(await screen.findByText("The last test stays on test/ENG-42-2, as it was.")).toBeInTheDocument();
        expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveValue("test/ENG-42-3");
        fireEvent.change(screen.getByRole("textbox", { name: "Branch name" }), { target: { value: "check/again" } });
        expect(screen.queryByText(/The last test stays/)).toBeNull();
      });

      it("of the ticket's branch here and on the remote, starts from the one that is ahead", async () => {
        list(["main", "ENG-42-sign-in"], ["origin/ENG-42-sign-in", "origin/ENG-42-other"]);
        vi.mocked(ipcModule.ipc.freshestBranch).mockResolvedValue({ branch: "origin/ENG-42-sign-in", hasCommit: null, apart: null });
        openOnTest();
        await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
        expect(ipcModule.ipc.freshestBranch).toHaveBeenCalledWith("/home/user/proj", ["ENG-42-sign-in", "origin/ENG-42-sign-in"], null);
        cleanup();
        // Nothing can tell: the one here, as ever.
        vi.mocked(ipcModule.ipc.freshestBranch).mockRejectedValue(new Error("no"));
        openOnTest();
        await screen.findByTitle(/^Base branch: ENG-42-sign-in/);
      });

      describe("the ticket's branch here and the remote's have diverged", () => {
        const diverged = "ENG-42-sign-in has diverged from the remote's.";
        const apart = (here: boolean | null, there: boolean | null) =>
          vi.mocked(ipcModule.ipc.freshestBranch).mockResolvedValue({
            branch: "ENG-42-sign-in",
            hasCommit: here,
            apart: { branch: "origin/ENG-42-sign-in", hasCommit: there },
          });
        beforeEach(() => list(["main", "ENG-42-sign-in"], ["origin/ENG-42-sign-in"]));

        it("one line says so, and the remote's is a click away", async () => {
          apart(null, null);
          const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
          vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
          openOnTest();
          await waitFor(() => expect(fromStatus()).toHaveTextContent(diverged));
          expect(screen.getByTitle(/^Base branch: ENG-42-sign-in/)).toBeInTheDocument();
          const pick = screen.getByRole("button", { name: "Pick the remote's" });
          expect(pick).toHaveAttribute("title", "Start from origin/ENG-42-sign-in");
          pick.focus();
          fireEvent.click(pick);
          expect(screen.getByTestId("mission-sheet")).toHaveFocus();
          expect(screen.getByTitle(/^Base branch: origin\/ENG-42-sign-in/)).toBeInTheDocument();
          expect(fromStatus()).toBeEmptyDOMElement();
          expect(ipcModule.ipc.ensurePrBranch).not.toHaveBeenCalled();
          fireEvent.click(begin());
          await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
          expect([mockCreate.mock.calls[0][4], mockCreate.mock.calls[0][5]]).toEqual(["test/ENG-42", "origin/ENG-42-sign-in"]);
        });

        it("a pull request with commits neither has is what the line names", async () => {
          mockOpenPrs["proj-1"] = [{ branch: "ENG-42-sign-in", head: "fixed00", pr: { number: 42, title: "Sample" } }];
          for (const [here, there, says] of [
            [false, true, diverged],
            [true, false, diverged],
            [false, false, "ENG-42-sign-in is missing commits of PR #42."],
          ] as const) {
            apart(here, there);
            openOnTest();
            await waitFor(() => expect(fromStatus()).toHaveTextContent(says));
            expect(within(fromStatus()).getAllByRole("button")).toHaveLength(1);
            cleanup();
          }
        });

        it("a Begin that waited for the branches is held once for it", async () => {
          apart(null, null);
          let read!: () => void;
          vi.mocked(ipcModule.ipc.listBranches).mockReturnValue(
            new Promise((r) => (read = () => r({ local: ["main", "ENG-42-sign-in"], remote: ["origin/ENG-42-sign-in"] }))),
          );
          const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
          vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
          openOnTest();
          fireEvent.click(begin());
          await act(async () => read());
          await waitFor(() => expect(fromStatus()).toHaveTextContent(diverged));
          expect(mockCreate).not.toHaveBeenCalled();
          await aMomentLater();
          fireEvent.click(begin());
          await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        });
      });

      it("says when an open pull request has commits the branch here doesn't, and starts from its head on a click", async () => {
        list(["main", "ENG-42-sign-in"], []);
        mockOpenPrs["proj-1"] = [{ branch: "ENG-42-sign-in", head: "fixed00", pr: { number: 42, title: "Sample" } }];
        vi.mocked(ipcModule.ipc.freshestBranch).mockResolvedValue({ branch: "ENG-42-sign-in", hasCommit: false, apart: null });
        vi.mocked(ipcModule.ipc.ensurePrBranch).mockResolvedValue(picked("origin/ENG-42-sign-in"));
        const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
        vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
        openOnTest();
        await waitFor(() => expect(fromStatus()).toHaveTextContent("ENG-42-sign-in is missing commits of PR #42."));
        expect(ipcModule.ipc.freshestBranch).toHaveBeenCalledWith("/home/user/proj", ["ENG-42-sign-in"], "fixed00");
        fireEvent.click(screen.getByRole("button", { name: "Pick PR #42" }));
        const from = await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
        // In the menu it is with the remote's.
        fireEvent.click(from);
        const listed = screen.getByRole("menuitem", { name: "origin/ENG-42-sign-in" });
        expect(screen.getByText("REMOTE").compareDocumentPosition(listed)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        fireEvent.click(from);
        // Cleared, it still starts from the newest code of the ticket.
        fireEvent.click(screen.getByTitle("Clear pull request base"));
        expect(screen.getByTitle(/^Base branch: origin\/ENG-42-sign-in/)).toBeInTheDocument();
        expect(fromStatus()).toBeEmptyDOMElement();
        fireEvent.click(begin());
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        expect(mockCreate.mock.calls[0][5]).toBe("origin/ENG-42-sign-in");
      });
    });

    it("says nothing about the ticket's branch when it is there", async () => {
      openOnTest();
      await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
      expect(screen.queryByText(/No branch named|isn't fetched|missing commits/)).toBeNull();
    });

    it("the header says what it is for, and goes back to change it", async () => {
      openOnTest();
      const purpose = screen.getByRole("button", { name: "Step 1, Purpose: Test a ticket" });
      expect(purpose).toHaveAttribute("data-tour", "mission-purpose");
      fireEvent.click(purpose);
      const card = (await screen.findByText("Build it, run it, report what you found.")).closest("button")!;
      expect(card).toHaveAttribute("data-tour", "mission-intent-test");
      expect(card).toHaveAttribute("role", "radio");
      expect(card).toHaveAttribute("aria-checked", "true");
      expect(card.textContent).toContain("6");
      // Another purpose starts where that purpose does: the ticket's branch
      // was the test's base, not a build's.
      fireEvent.keyDown(window, { key: "1" });
      await screen.findByTitle(/^Base branch: main/);
      expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveValue("ENG-42-signin-keeps-return-path");
      expect(screen.queryByText(/Its brief waits in Talk/)).toBeNull();
    });

    it("takes the focus from the dialog that opened it, which hands its own back as it goes", async () => {
      function Host() {
        const [picked, setPicked] = useState(false);
        return (
          <>
            <button type="button">Backlog row</button>
            {picked ? (
              <MissionCreator projectId="proj-1" projectPath="/p" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Sample" linkIssueKeyOnCreate="ENG-42" initialIntent="test" />
            ) : (
              <ModalShell onClose={vi.fn()} ariaLabel="Pick a project">
                <button type="button" onClick={() => setPicked(true)}>sample-shop</button>
              </ModalShell>
            )}
          </>
        );
      }
      const opener = document.createElement("button");
      document.body.appendChild(opener);
      opener.focus();
      render(<Host />);
      fireEvent.click(screen.getByRole("button", { name: "sample-shop" }));
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Task" })).toHaveFocus());
      opener.remove();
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
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(ipcModule.ipc.getIssue).toHaveBeenCalledWith("ST-1.1", "sample-project-id");
      expect(mockSeedComposer).toHaveBeenCalledWith(
        mockWorkspace.id,
        expect.stringContaining("Test ST-1.1: Sample story title\nhttps://epiku.example.com/?proyecto=sample-project\n\nDescription:\nSample story markdown"),
        { brief: true },
      );
    });

    it("starts from a pull request's head instead, when one is picked", async () => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([{ number: 42, title: "Keep the return path", headRefName: "feat/return-path", author: null }]);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockImplementation(async (_path, _number, head) => picked(head));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      openOnTest(onCreated);
      await gotoTask();
      await screen.findByTitle(/^Base branch: origin\/ENG-42-sign-in/);
      fireEvent.click(screen.getByTitle("Start from a pull request"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/^PR #42/);
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect([mockCreate.mock.calls[0][4], mockCreate.mock.calls[0][5], mockCreate.mock.calls[0][8]]).toEqual(["test/ENG-42", "feat/return-path", "pr"]);
    });

    it("seeds a brief that says the ticket couldn't be read when get_issue fails", async () => {
      vi.mocked(ipcModule.ipc.getIssue).mockRejectedValue(new Error("no tracker"));
      const onCreated = vi.fn();
      openOnTest(onCreated);
      await gotoTask();
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockSeedComposer).toHaveBeenCalledWith(mockWorkspace.id, expect.stringContaining("couldn't be read"), { brief: true });
    });
  });

  // ─── Step 2: the rows ──────────────────────────────────────────────

  describe("the rows", () => {
    it("read at rest, each with its key in the label voice, and each changed where it stands", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      expect(await screen.findByRole("button", { name: "From: main" })).toHaveAttribute("aria-haspopup", "menu");
      expect(screen.getByRole("button", { name: "Runs in: this Mac" })).toHaveAttribute("aria-haspopup", "dialog");
      expect(screen.getByRole("button", { name: "Setup: None" })).toHaveAttribute("aria-expanded", "false");
      // What says the same for every mission isn't a choice.
      expect(screen.queryByRole("button", { name: /^Git/ })).toBeNull();
    });

    it("Runs in → a sandbox goes to create, and the row takes the focus back", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
      expect(screen.getByRole("dialog", { name: "Runs in" })).toHaveClass("octo-menu-enter");
      const list = screen.getByRole("radiogroup", { name: "Runs in" });
      expect(within(list).getByRole("radio", { name: /this Mac/ })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(within(list).getByRole("radio", { name: /a sandbox/ }));
      expect(screen.queryByRole("radiogroup", { name: "Runs in" })).toBeNull();
      expect(screen.getByRole("button", { name: "Runs in: a sandbox" })).toHaveFocus();
      beginMission();
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][8]).toBe("worktree");
      expect(mockCreate.mock.calls[0][9]).toBe("sandbox");
    });

    it("Escape closes an open row's popover, not the sheet", async () => {
      const onCancel = vi.fn();
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={onCancel} initialTask="Add dark mode" />,
      );
      await gotoTask();
      fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
      expect(screen.getByRole("radiogroup", { name: "Runs in" })).toBeInTheDocument();
      fireEvent.keyDown(document, { key: "Escape", cancelable: true, bubbles: true });
      expect(screen.queryByRole("radiogroup", { name: "Runs in" })).toBeNull();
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
      beginMission();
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
      beginMission();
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
      beginMission();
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
      expect(await screen.findByText("Couldn't read this repo's branches. If add-dark-mode exists, the mission reuses it.")).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "From: default" })).toBeInTheDocument();
      // Nobody can tell then that the branch and the folder are its own.
      expect(screen.getByText("The rest is filled in.")).toBeInTheDocument();
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][5]).toBe("");
    });
  });

  describe("editable branch name", () => {
    const BRANCH_TITLE = /^Edit it to set an exact name \(e\.g\. feat\/Foo\)\./;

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
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][2]).toBe("my-branch");
      expect(mockCreate.mock.calls[0][4]).toBe("my-branch");
    });

    it("Return in the field begins with the name as typed, trimmed; an emptied one is the suggestion", async () => {
      for (const [typed, sent] of [["  feat/Foo-Bar  ", "feat/Foo-Bar"], ["   ", "add-dark-mode"]]) {
        const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
        vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
        const { unmount } = render(
          <MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
        );
        await gotoTask();
        const field = screen.getByTitle(BRANCH_TITLE);
        fireEvent.change(field, { target: { value: typed } });
        fireEvent.keyDown(field, { key: "Enter" });
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        expect([mockCreate.mock.calls[0][2], mockCreate.mock.calls[0][4]]).toEqual([sent, sent]);
        unmount();
      }
    });

    it("its tooltip holds the folder the new worktree goes to", async () => {
      render(
        <MissionCreator projectId="proj-1" projectPath="/home/user/sample-shop" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />,
      );
      await gotoTask();
      expect(screen.getByTitle(BRANCH_TITLE)).toHaveAttribute("title", expect.stringContaining("/home/user/.octopus-worktrees/add-dark-mode-<id>"));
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
      await waitFor(() => expect(branchStatus()).toHaveTextContent("Branch exists — the workspace will reuse it"));
      // It gets no branch or folder of its own then, and the sheet doesn't say so.
      expect(screen.getByText("The rest is filled in.")).toBeInTheDocument();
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
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][4]).toBe("main");
    });
  });

  describe("start from a pull request", () => {
    const PR_BUTTON = "Start from a pull request";
    const CHIP_CLEAR = "Clear pull request base";
    const mockPrs = [
      { number: 42, title: "Add dark mode everywhere", headRefName: "feat/dark-mode", author: "octocat", url: "https://github.com/sample/shop/pull/42" },
      { number: 7, title: "Fix checkout bug", headRefName: "fix/checkout", author: null },
    ];

    beforeEach(() => {
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue(mockPrs);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockImplementation(async (_path, _number, head) => picked(head));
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
        expect(vi.mocked(ipcModule.ipc.ensurePrBranch)).toHaveBeenCalledWith("/home/user/proj", 42, "feat/dark-mode", "https://github.com/sample/shop/pull/42", false);
      });
      const taskInput = screen.getByPlaceholderText(TASK_PLACEHOLDER) as HTMLInputElement;
      expect(taskInput.value).toBe("Add dark mode everywhere");
      expect(screen.getByTitle(/^Base branch: feat\/dark-mode/)).toBeInTheDocument();
      expect(screen.getByText(/^PR #42/)).toBeInTheDocument();
      beginMission();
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
      await waitFor(() => expect(screen.getByText(/^PR #42/)).toBeInTheDocument());
      const taskInput = screen.getByPlaceholderText(TASK_PLACEHOLDER) as HTMLInputElement;
      expect(taskInput.value).toBe("Keep my words");
    });

    it("clearing the chip restores the previous base", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/^PR #42/);
      expect(screen.getByTitle(/^Base branch: feat\/dark-mode/)).toBeInTheDocument();
      fireEvent.click(screen.getByTitle(CHIP_CLEAR));
      expect(screen.queryByText(/^PR #42/)).toBeNull();
      expect(screen.getByTitle(/^Base branch: main/)).toBeInTheDocument();
    });

    it("choosing another base clears the pull request, so the row never names one it doesn't start from", async () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      await screen.findByText(/^PR #42/);
      fireEvent.click(screen.getByTitle(/^Base branch: feat\/dark-mode/));
      fireEvent.click(screen.getByRole("menuitem", { name: "origin/dev" }));
      expect(screen.queryByText(/^PR #42/)).toBeNull();
      beginMission();
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect([mockCreate.mock.calls[0][5], mockCreate.mock.calls[0][8]]).toEqual(["origin/dev", "worktree"]);
    });

    it("begun while a pull request is fetched, it waits for its head; one that can't be fetched begins nothing", async () => {
      for (const fails of [false, true]) {
        let settle!: () => void;
        vi.mocked(ipcModule.ipc.ensurePrBranch).mockReturnValue(
          new Promise((resolve, reject) => (settle = () => (fails ? reject(new Error("network down")) : resolve(picked("feat/dark-mode"))))),
        );
        const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
        vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
        const { unmount } = render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
        await gotoTask();
        await screen.findByTitle(/^Base branch: main/);
        fireEvent.click(screen.getByTitle(PR_BUTTON));
        fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
        expect(screen.getByText("Fetching PR #42…")).toHaveAttribute("role", "status");
        fireEvent.click(begin());
        expect(mockCreate).not.toHaveBeenCalled();
        await act(async () => settle());
        if (fails) {
          expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't fetch PR #42, so it still starts from main.");
          expect(screen.getByRole("button", { name: /^Begin the mission/ })).toBeInTheDocument();
          expect(mockCreate).not.toHaveBeenCalled();
        } else {
          await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
          expect([mockCreate.mock.calls[0][5], mockCreate.mock.calls[0][8]]).toEqual(["feat/dark-mode", "pr"]);
        }
        unmount();
      }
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

    it("a head that can't be fetched is said in plain words, with why below and the way to try again beside it", async () => {
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockRejectedValueOnce("other: Git said: network down").mockResolvedValue(picked("feat/dark-mode"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle(PR_BUTTON));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      const said = await screen.findByRole("alert");
      expect(said).toHaveTextContent(/^Couldn't fetch PR #42, so it still starts from main\.$/);
      expect(screen.getByText("Git said: network down")).toHaveClass("octo-selectable");
      expect(screen.queryByText(/^PR #42/)).toBeNull();
      expect(screen.getByTitle(/^Base branch: main/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Pick PR #42" }));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await screen.findByText(/^PR #42/)).toBeInTheDocument();
      expect(screen.getByTitle(/^Base branch: feat\/dark-mode/)).toBeInTheDocument();
      expect(vi.mocked(ipcModule.ipc.listPrs)).toHaveBeenCalledTimes(1);
    });
  });

  describe("per-project setup-script template", () => {
    it("the Setup row shows what the project last used, and opens in place to edit it", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "# deps\nnpm install\nnpm run prepare" } });
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      const row = setupRow();
      expect(row).toHaveAccessibleName("Setup: npm install +1 line");
      expect(row).toHaveTextContent("npm install+1 line");
      expect(row).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("textbox", { name: "Setup script" })).toBeNull();
      fireEvent.click(row);
      expect(row).toHaveAttribute("aria-expanded", "true");
      const field = screen.getByRole("textbox", { name: "Setup script" });
      expect(field).toHaveValue("# deps\nnpm install\nnpm run prepare");
      await waitFor(() => expect(field).toHaveFocus());
      fireEvent.change(field, { target: { value: "make setup" } });
      expect(row).toHaveAccessibleName("Setup: make setup");
    });

    it("says None when the project has no remembered script", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      expect(textarea.value).toBe("");
      expect(setupRow()).toHaveAccessibleName("Setup: None");
    });

    it("a mission begun with the row folded runs and keeps the project's script", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm ci" } });
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(mockCreate.mock.calls[0][6]).toBe("npm ci");
      expect(ipcModule.ipc.setProjectSetupScript).toHaveBeenCalledWith("proj-1", "npm ci");
    });

    it("saves the script (even empty) back to the store on successful create", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "old script" } });
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      fireEvent.change(textarea, { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      expect(useCompanionPrefs.getState().setupScriptByProject["proj-1"]).toBe("");
    });

    it("also saves the template to the backend, where Routines read it", async () => {
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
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
      await openSetup();
      expect(screen.getByText("Runs once in the new worktree. Saved for this project and its Routines.")).toBeInTheDocument();
    });

    it("stays quiet when the template didn't change", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm ci" } });
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      beginMission();
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      await waitFor(() => expect(ipcModule.ipc.setProjectSetupScript).toHaveBeenCalled());
      await Promise.resolve();
      expect(mockPushToast).not.toHaveBeenCalled();
    });

    it("toasts when the template can't be saved", async () => {
      vi.mocked(ipcModule.ipc.setProjectSetupScript).mockRejectedValueOnce(new Error("database is locked"));
      const onCreated = vi.fn();
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={onCreated} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      fireEvent.change(textarea, { target: { value: "make setup" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await waitFor(() => expect(onCreated).toHaveBeenCalled());
      await waitFor(() =>
        expect(mockPushToast).toHaveBeenCalledWith(
          expect.objectContaining({ level: "error", title: "Couldn't save the project's setup script" }),
        ),
      );
    });

    it("says that a reused workspace never re-runs it", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await openSetup();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.change(screen.getByRole("textbox", { name: "Branch name" }), { target: { value: "release/1.0" } });
      expect(screen.getByText(/never in a workspace it reuses/)).toBeInTheDocument();
      expect(screen.queryByText(/Runs once in the new worktree/)).toBeNull();
    });

    it("does not save the script when creation fails", async () => {
      const mockCreate = vi.fn().mockRejectedValue(new Error("boom"));
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      fireEvent.change(textarea, { target: { value: "make setup" } });
      fireEvent.click(screen.getByRole("button", { name: /^Begin the mission/ }));
      await screen.findByText(/boom/);
      expect(useCompanionPrefs.getState().setupScriptByProject["proj-1"]).toBeUndefined();
    });
  });

  describe("Conductor setup prefill", () => {
    const CONDUCTOR_LINE = "From .conductor/settings.toml · edit before it runs";

    it("prefills from .conductor/settings.toml when the project has no template, and says so", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("cp \"$CONDUCTOR_ROOT_PATH/.env\" .env\nnpm install");
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      await waitFor(() => expect(textarea.value).toBe("cp \"$CONDUCTOR_ROOT_PATH/.env\" .env\nnpm install"));
      expect(ipcModule.ipc.conductorSetupScript).toHaveBeenCalledWith("proj-1");
      // It came with the repo: the row opens by itself, so it is read before
      // it can run, and the focus stays where the person types.
      expect(setupRow()).toHaveAttribute("aria-expanded", "true");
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

    /** The sheet with Begin pressed, and then the repo's script read. */
    async function heldForTheScript() {
      let read!: (script: string | null) => void;
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockReturnValue(new Promise((r) => (read = r)));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      // The region the line goes into is there before the line is.
      expect(setupStatus()).toBeEmptyDOMElement();
      fireEvent.click(begin());
      await act(async () => read("npm install"));
      return mockCreate;
    }

    it("a repo's script is never run unseen: Begin held for it says so, and takes the person to it", async () => {
      const mockCreate = await heldForTheScript();
      const script = screen.getByRole("textbox", { name: "Setup script" });
      expect(script).toHaveValue("npm install");
      expect(script).toHaveFocus();
      await waitFor(() => expect(setupStatus()).toHaveTextContent(REPO_SCRIPT_LINE));
      // It looks like what it does for that moment: nothing.
      expect(screen.getByRole("button", { name: /^Begin the mission/ })).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("button", { name: /^Begin the mission/ })).toHaveAttribute("title", "Read the setup script first");
      expect(mockCreate).not.toHaveBeenCalled();
      // Read now: the next press runs it.
      await aMomentLater();
      fireEvent.click(begin());
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(mockCreate.mock.calls[0][6]).toBe("npm install");
    });

    it("the second press of a double click, or of Return, doesn't pass it", async () => {
      const mockCreate = await heldForTheScript();
      const script = screen.getByRole("textbox", { name: "Setup script" });
      fireEvent.click(begin());
      fireEvent.keyDown(window, { key: "Enter", metaKey: true });
      // It lands in the script, where it is no new line for that moment.
      expect(fireEvent.keyDown(script, { key: "Enter" })).toBe(false);
      await act(async () => {});
      expect(mockCreate).not.toHaveBeenCalled();
      await aMomentLater();
      expect(fireEvent.keyDown(script, { key: "Enter" })).toBe(true);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("one that came in on the first step can't be passed before it is on screen either", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm install");
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await act(async () => {});
      fireEvent.keyDown(window, { key: "Enter" });
      // The cards are still fading out.
      expect(begin()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(begin());
      const task = await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      fireEvent.keyDown(task, { key: "Enter" });
      await act(async () => {});
      expect(mockCreate).not.toHaveBeenCalled();
      // Nothing was held for it, so the focus stays where the person types.
      expect(task).toHaveFocus();
      await waitFor(() => expect(setupStatus()).toHaveTextContent(REPO_SCRIPT_LINE));
      await aMomentLater();
      fireEvent.keyDown(task, { key: "Enter" });
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    });

    it("comes into view by itself, with no glide under reduced motion", async () => {
      const proto = Element.prototype as unknown as { scrollIntoView?: unknown };
      const original = proto.scrollIntoView;
      const originalMedia = window.matchMedia;
      try {
        for (const reduced of [false, true]) {
          const seen: [string, ScrollIntoViewOptions][] = [];
          proto.scrollIntoView = function (this: Element, o: ScrollIntoViewOptions) {
            seen.push([this.getAttribute("aria-label") ?? "", o]);
          };
          window.matchMedia = ((q: string) => ({ matches: reduced && q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {} })) as never;
          vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm install");
          const { unmount } = render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
          await act(async () => {});
          await gotoTask();
          await waitFor(() => expect(seen).toContainEqual(["Setup script", { block: "nearest", behavior: reduced ? "auto" : "smooth" }]));
          unmount();
        }
      } finally {
        if (original) proto.scrollIntoView = original;
        else delete proto.scrollIntoView;
        window.matchMedia = originalMedia;
      }
    });

    it("counts the lines of a script taller than the field", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue(Array(9).fill("echo ok").join("\n"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await openSetup();
      expect(await screen.findByText(`${CONDUCTOR_LINE} · 9 lines`)).toBeInTheDocument();
    });

    it("adds no port note when the script reads CONDUCTOR_PORT", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm run dev -- --port $CONDUCTOR_PORT");
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      await openSetup();
      expect(await screen.findByText(CONDUCTOR_LINE)).toBeInTheDocument();
      expect(screen.queryByText(/isn't set/)).not.toBeInTheDocument();
    });

    it("never asks when the project has a remembered template", async () => {
      useCompanionPrefs.setState({ setupScriptByProject: { "proj-1": "npm ci" } });
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockResolvedValue("npm install");
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      expect(textarea.value).toBe("npm ci");
      expect(ipcModule.ipc.conductorSetupScript).not.toHaveBeenCalled();
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("stays empty and quiet without a Conductor script", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      await waitFor(() => expect(ipcModule.ipc.conductorSetupScript).toHaveBeenCalled());
      expect(textarea.value).toBe("");
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("stays empty when the lookup fails", async () => {
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockRejectedValue(new Error("no such command"));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
      await waitFor(() => expect(ipcModule.ipc.conductorSetupScript).toHaveBeenCalled());
      expect(textarea.value).toBe("");
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
    });

    it("never overwrites what the user already typed", async () => {
      let resolve: (v: string | null) => void = () => {};
      vi.mocked(ipcModule.ipc.conductorSetupScript).mockReturnValue(new Promise((r) => (resolve = r)));
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const textarea = await openSetup();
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
      const textarea = await openSetup();
      await screen.findByText(CONDUCTOR_LINE);
      fireEvent.change(textarea, { target: { value: "npm install && make" } });
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
      fireEvent.change(textarea, { target: { value: "" } });
      expect(screen.queryByText(CONDUCTOR_LINE)).toBeNull();
      expect(screen.queryByText(REPO_SCRIPT_LINE)).toBeNull();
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
    it("crossfades Purpose → Task & branch, one serif headline each, and lands on a single Begin CTA", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["What is this mission about?"]);
      expect(screen.queryByRole("button", { name: /^Begin/ })).toBeNull();
      await gotoTask();
      expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Name the task"]);
      const sheet = screen.getByTestId("mission-sheet");
      expect(sheet.querySelectorAll('[data-variant="ceremonial"]')).toHaveLength(1);
      expect(sheet.querySelectorAll('[data-variant="ink"]')).toHaveLength(0);
      expect(screen.getByRole("button", { name: /^Begin the mission/ })).toBeInTheDocument();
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

    it("a card is its own way on: step 1 has its keys in the footer and no button", () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const footer = screen.getByTestId("mission-sheet").querySelector("footer")!;
      expect(footer).toHaveTextContent("1–6 or ↵ to choose · Esc to close");
      expect(within(footer).queryAllByRole("button")).toEqual([]);
    });

    it("every ↵ in the sheet is a key hint inside a <kbd>, on both steps", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      /** The text nodes holding a ↵, and the ones that sit outside a <kbd>. */
      const returns = () => {
        const sheet = screen.getByTestId("mission-sheet");
        const walker = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
        const found: Text[] = [];
        for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent?.includes("↵")) found.push(n as Text);
        return { found: found.map((t) => t.textContent), loose: found.filter((t) => !t.parentElement?.closest("kbd")) };
      };
      expect(returns()).toEqual({ found: ["↵"], loose: [] });
      await gotoTask();
      expect(returns()).toEqual({ found: ["↵"], loose: [] });
      // In the script Return is a new line, so Begin names the key that begins.
      const field = await openSetup();
      act(() => field.focus());
      expect(returns()).toEqual({ found: ["⌘↵"], loose: [] });
      act(() => field.blur());
      expect(returns()).toEqual({ found: ["↵"], loose: [] });
    });

    it("Back buttons carry no arrow glyphs in their text", async () => {
      render(<MissionCreator projectId="proj-1" projectPath="/home/user/proj" onCreated={vi.fn()} onCancel={vi.fn()} initialTask="Add dark mode" />);
      const noArrows = (el: HTMLElement) => expect(el.textContent).not.toMatch(/[←→⟶↵«»‹›]/);
      // Step 1 has no Back (the persistent Close is the exit).
      screen.queryAllByRole("button", { name: /back/i }).forEach(noArrows);
      await gotoTask();
      const back = screen.getAllByRole("button", { name: /back/i });
      expect(back).toHaveLength(1);
      back.forEach(noArrows);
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

  it("names two steps, the current one marked; the first says the purpose once it is chosen", async () => {
    open({ initialTask: "" });
    const steps = within(screen.getByRole("navigation", { name: "Steps" })).getAllByRole("button");
    expect(steps.map((b) => b.textContent)).toEqual(["1Purpose", "2Task & branch"]);
    expect(steps[0]).toHaveAttribute("aria-current", "step");
    expect(steps[0]).toHaveClass("text-octo-ivory");
    fireEvent.click(steps[1]);
    await screen.findByPlaceholderText(TASK_PLACEHOLDER);
    expect(steps.map((b) => b.textContent)).toEqual(["1Build something new", "2Task & branch"]);
    expect(steps[0]).toHaveClass("text-octo-sage");
    expect(steps[1]).toHaveAttribute("aria-current", "step");
    // Begin says why it waits.
    const cta = screen.getByRole("button", { name: /^Begin the mission/ });
    expect(cta).toHaveAttribute("aria-disabled", "true");
    expect(cta).toHaveAttribute("title", "Name the task first");
    expect(screen.getByText("Name the task to begin.")).toBeInTheDocument();
  });

  it("the purposes are one radiogroup with one tab stop; the arrows move the choice and the focus", () => {
    open();
    const group = screen.getByRole("radiogroup", { name: "Purpose" });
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

  describe("a Begin that waits", () => {
    /** The sheet on its second step, with the branches still being read. */
    async function slowBranches(props: Partial<React.ComponentProps<typeof MissionCreator>> = {}) {
      let read!: (b: { local: string[]; remote: string[] }) => void;
      vi.mocked(ipcModule.ipc.listBranches).mockReturnValue(new Promise((r) => (read = r)));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      open(props);
      await gotoTask();
      const arrive = () => act(async () => read({ local: ["main", "release/1.0"], remote: ["origin/ENG-42-sign-in"] }));
      return { mockCreate, arrive };
    }
    const waits = () => expect(screen.getByRole("button", { name: /^Beginning/ })).toBeInTheDocument();

    it("is taken back by going back, whatever it waited for", async () => {
      const { mockCreate, arrive } = await slowBranches();
      fireEvent.click(begin());
      waits();
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      await arrive();
      await screen.findByText("What is this mission about?");
      expect(mockCreate).not.toHaveBeenCalled();
      // And stays taken back on the way forward.
      await gotoTask();
      expect(screen.getByRole("button", { name: /^Begin the mission/ })).toBeInTheDocument();
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("is held once when the branch that was typed turns out to exist, with the line in view", async () => {
      const proto = Element.prototype as unknown as { scrollIntoView?: unknown };
      const original = proto.scrollIntoView;
      const seen: Element[] = [];
      proto.scrollIntoView = function (this: Element) {
        seen.push(this);
      };
      try {
        const { mockCreate, arrive } = await slowBranches();
        fireEvent.change(screen.getByRole("textbox", { name: "Branch name" }), { target: { value: "release/1.0" } });
        fireEvent.click(begin());
        waits();
        await arrive();
        await waitFor(() => expect(branchStatus()).toHaveTextContent("Branch exists — the workspace will reuse it"));
        await waitFor(() => expect(seen).toEqual([branchStatus()]));
        const cta = screen.getByRole("button", { name: /^Begin the mission/ });
        expect(cta).toHaveAttribute("title", "Read the line under Branch first");
        fireEvent.click(cta);
        expect(mockCreate).not.toHaveBeenCalled();
        await aMomentLater();
        fireEvent.click(cta);
        await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
        expect(mockCreate.mock.calls[0][4]).toBe("release/1.0");
      } finally {
        if (original) proto.scrollIntoView = original;
        else delete proto.scrollIntoView;
      }
    });

    it("a pull request's head that arrives after Back begins nothing", async () => {
      let fetched!: () => void;
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([{ number: 42, title: "Sample", headRefName: "feat/sample", author: null }]);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockReturnValue(new Promise((r) => (fetched = () => r(picked("feat/sample")))));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      open();
      await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle("Start from a pull request"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      fireEvent.click(begin());
      waits();
      fireEvent.click(screen.getByRole("button", { name: "Step 1, Purpose: Build something new" }));
      await act(async () => fetched());
      await screen.findByText("What is this mission about?");
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("a ticket's test never begins as the purpose an arrow moved to", async () => {
      const { mockCreate, arrive } = await slowBranches({ linkIssueKeyOnCreate: "ENG-42", initialIntent: "test" });
      fireEvent.click(begin());
      waits();
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      await screen.findByText("What is this mission about?");
      fireEvent.keyDown(window, { key: "ArrowLeft" });
      await arrive();
      expect(screen.getByRole("radio", { name: /Chase a regression/ })).toHaveAttribute("aria-checked", "true");
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("is taken back by a change to anything on the sheet", async () => {
      vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({ saved: { link: [], copy: [] }, available: { link: ["node_modules"], copy: [] } });
      const changes: [string, () => void][] = [
        ["the task", () => fireEvent.change(screen.getByRole("textbox", { name: "Task" }), { target: { value: "Another" } })],
        ["the branch", () => fireEvent.change(screen.getByRole("textbox", { name: "Branch name" }), { target: { value: "other" } })],
        [
          "where it runs",
          () => {
            fireEvent.click(screen.getByRole("button", { name: "Runs in: this Mac" }));
            fireEvent.click(screen.getByRole("radio", { name: /a sandbox/ }));
          },
        ],
        ["the script", () => fireEvent.change(screen.getByRole("textbox", { name: "Setup script" }), { target: { value: "make" } })],
        ["what is shared", () => fireEvent.click(screen.getByRole("switch", { name: "Link node_modules into new missions" }))],
      ];
      for (const [what, change] of changes) {
        const { mockCreate, arrive } = await slowBranches();
        await openSetup();
        fireEvent.click(begin());
        waits();
        change();
        expect(screen.getByRole("button", { name: /^Begin the mission/ }), what).toBeInTheDocument();
        await arrive();
        expect(mockCreate, what).not.toHaveBeenCalled();
        cleanup();
      }
    });

    it("is taken back by choosing another base, which drops the pull request being fetched", async () => {
      let fetched!: () => void;
      vi.mocked(ipcModule.ipc.listPrs).mockResolvedValue([{ number: 42, title: "Sample", headRefName: "feat/sample", author: null }]);
      vi.mocked(ipcModule.ipc.ensurePrBranch).mockReturnValue(new Promise((r) => (fetched = () => r(picked("feat/sample")))));
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      open();
      await gotoTask();
      const from = await screen.findByTitle(/^Base branch: main/);
      fireEvent.click(screen.getByTitle("Start from a pull request"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /#42/ }));
      fireEvent.click(begin());
      waits();
      fireEvent.click(from);
      fireEvent.click(screen.getByRole("menuitem", { name: "release/1.0" }));
      await act(async () => fetched());
      expect(mockCreate).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "From: release/1.0" })).toBeInTheDocument();
      expect(screen.queryByText(/^PR #42/)).toBeNull();
    });
  });

  describe("the keyboard", () => {
    const create = () => {
      const mockCreate = vi.fn().mockResolvedValue(mockWorkspace);
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      return mockCreate;
    };

    it("Return goes on from the purpose, then begins from the task", async () => {
      const mockCreate = create();
      open({ initialTask: "" });
      fireEvent.keyDown(screen.getByRole("radio", { name: /Build something new/ }), { key: "Enter" });
      const task = await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      expect(task).toHaveFocus();
      // Nothing to begin without a task.
      fireEvent.keyDown(task, { key: "Enter" });
      fireEvent.change(task, { target: { value: "Add dark mode" } });
      await screen.findByTitle(/^Base branch: main/);
      expect(mockCreate).not.toHaveBeenCalled();
      fireEvent.keyDown(task, { key: "Enter" });
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(mockCreate.mock.calls[0][3]).toBe("Add dark mode");
    });

    it("a key held down goes on once and begins nothing", async () => {
      const mockCreate = create();
      open();
      const card = screen.getByRole("radio", { name: /Build something new/ });
      // Held since before the sheet opened: it doesn't even go on.
      expect(fireEvent.keyDown(card, { key: "Enter", repeat: true })).toBe(false);
      expect(screen.getByRole("button", { name: "Step 1, Purpose" })).toHaveAttribute("aria-current", "step");
      fireEvent.keyDown(card, { key: "Enter" });
      const task = await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.keyDown(task, { key: "Enter", repeat: true });
      fireEvent.keyDown(task, { key: "Enter", metaKey: true, repeat: true });
      await act(async () => {});
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("a digit chooses and never lands in the field the next step focuses", async () => {
      open({ initialTask: "" });
      // Prevented: the key's own character goes nowhere.
      expect(fireEvent.keyDown(window, { key: "4" })).toBe(false);
      await screen.findByPlaceholderText(TASK_PLACEHOLDER);
      expect(screen.getByRole("button", { name: "Step 1, Purpose: Spike a question" })).toBeInTheDocument();
    });

    it("the Return that ends an input method's word begins nothing", async () => {
      const mockCreate = create();
      open();
      const task = await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.keyDown(task, { key: "Enter", isComposing: true });
      fireEvent.keyDown(task, { key: "Enter", keyCode: 229 });
      await act(async () => {});
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it("Return on another control is that control's; ⌘↵ begins from anywhere, the script included", async () => {
      const mockCreate = create();
      open();
      const field = await openSetup();
      await screen.findByTitle(/^Base branch: main/);
      for (const control of [field, setupRow(), screen.getByRole("button", { name: "Back" }), screen.getByRole("button", { name: "Runs in: this Mac" })]) {
        fireEvent.keyDown(control, { key: "Enter" });
      }
      await act(async () => {});
      expect(mockCreate).not.toHaveBeenCalled();
      const cta = screen.getByRole("button", { name: /^Begin the mission/ });
      expect(cta).toHaveAttribute("data-variant", "ceremonial");
      fireEvent.keyDown(field, { key: "Enter", metaKey: true });
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    });

    it("Return twice, or a click while it runs, starts one create only", async () => {
      let finish!: (ws: typeof mockWorkspace) => void;
      const mockCreate = vi.fn(() => new Promise<typeof mockWorkspace>((r) => { finish = r; }));
      vi.mocked(useWorkspaceStore).mockReturnValue(mockCreate);
      open();
      const task = await gotoTask();
      await screen.findByTitle(/^Base branch: main/);
      fireEvent.keyDown(task, { key: "Enter" });
      fireEvent.keyDown(task, { key: "Enter" });
      fireEvent.keyDown(task, { key: "Enter", metaKey: true });
      fireEvent.click(begin());
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      await act(async () => {
        finish(mockWorkspace);
      });
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it("keeps the focus in the sheet across steps: each step's first field takes it", async () => {
      open();
      const sheet = screen.getByTestId("mission-sheet");
      // Step 1: the chosen card.
      expect(screen.getByRole("radio", { name: /Build something new/ })).toHaveFocus();
      fireEvent.click(screen.getByRole("radio", { name: /Fix something broken/ }));
      // While the body crossfades, the sheet holds the focus.
      expect(sheet.contains(document.activeElement)).toBe(true);
      // Step 2: the Task field.
      expect(await screen.findByPlaceholderText(TASK_PLACEHOLDER)).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(sheet.contains(document.activeElement)).toBe(true);
      await waitFor(() => expect(screen.getByRole("radio", { name: /Fix something broken/ })).toHaveFocus());
    });
  });

  it("offers a pull request as the other base, on the From row", async () => {
    open();
    await gotoTask();
    const link = screen.getByRole("button", { name: "Start from a pull request" });
    expect(link).toHaveTextContent("a pull request");
    expect(link.className).not.toMatch(/font-mono/);
    expect(link.parentElement!.parentElement).toContainElement(await screen.findByRole("button", { name: "From: main" }));
  });

  it("a failed create keeps the sheet and says why above the footer, with a way to copy it", async () => {
    vi.mocked(useWorkspaceStore).mockReturnValue(vi.fn().mockRejectedValue(new Error("worktree busy")));
    open();
    await gotoTask();
    beginMission();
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
    await openSetup();
    const link = await screen.findByRole("switch", { name: "Link node_modules into new missions" });
    expect(link).toHaveAttribute("aria-checked", "true");
    expect(link.textContent).toBe("");
    expect(screen.getByText("Share with new missions")).toHaveClass("octo-label");
    expect(screen.getByText("node_modules")).toHaveClass("font-mono");
    expect(screen.getByText(/^The main checkout's own folder/).className).not.toMatch(/font-mono/);
  });

  it("a tour finds the setup's fields only while the row is open", async () => {
    vi.mocked(ipcModule.ipc.shareWithMissions).mockResolvedValue({
      saved: { link: [], copy: [] },
      available: { link: ["node_modules"], copy: [] },
    });
    open();
    await gotoTask();
    await screen.findByTitle(/^Base branch: main/);
    const target = () => document.querySelector('[data-tour="mission-share"]');
    expect(document.querySelector('[data-tour="mission-setup-script"]')).toBe(setupRow());
    expect(target()).toBeNull();
    fireEvent.click(setupRow());
    expect(target()).not.toBeNull();
  });
});
