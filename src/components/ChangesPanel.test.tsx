import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Hoist the mocks so they are available when the vi.mock factories run.
const { ipcMock, pushToast } = vi.hoisted(() => ({
  ipcMock: {
    getGitStatus: vi.fn(),
    stageFile: vi.fn(), unstageFile: vi.fn(), unstageAllChanges: vi.fn(),
    commitChanges: vi.fn(), amendCommit: vi.fn(), pushBranch: vi.fn(),
    getStagedDiff: vi.fn(), getLastCommit: vi.fn(), discardFile: vi.fn(),
    aiComplete: vi.fn(), fetchChanges: vi.fn(), pull: vi.fn(),
    resolveConflictTake: vi.fn(), markConflictResolved: vi.fn(),
    continueOperation: vi.fn(), abortOperation: vi.fn(),
    githubShipReadiness: vi.fn(), listBranches: vi.fn(), findPrForBranch: vi.fn(),
    suggestModel: vi.fn(),
    provenanceTrailerFormat: vi.fn(), setProvenanceTrailerFormat: vi.fn(),
    listFileEdits: vi.fn(), getMessage: vi.fn(), listRuns: vi.fn(), getRun: vi.fn(), listRoles: vi.fn(),
    commitDiff: vi.fn(), gitLog: vi.fn(),
  },
  pushToast: vi.fn(),
}));
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));
vi.mock("./Toasts", () => ({ pushToast: (...a: unknown[]) => pushToast(...a) }));
// Stores referenced by handleCommitOrAmend — actual import paths used in ChangesPanel.tsx.
vi.mock("../stores/projectStore", () => ({ useProjectStore: { getState: () => ({ current: null }) } }));
vi.mock("../stores/workspaceStore", () => ({ useWorkspaceStore: { getState: () => ({ loadGitSummaries: vi.fn() }) } }));
// The AI modal has its own test file — here we only assert the wiring.
vi.mock("./ConflictAiModal", () => ({
  ConflictAiModal: ({ file, model }: { file: string; model: string }) => (
    <div data-testid="conflict-ai-modal">{file}:{model}</div>
  ),
}));
// The history browser has its own test file — here we only assert the wiring.
vi.mock("./HistoryModal", () => ({
  HistoryModal: ({ projectPath }: { projectPath: string }) => (
    <div data-testid="history-modal">{projectPath}</div>
  ),
}));

import { ChangesPanel } from "./ChangesPanel";
import { usePrStore } from "../stores/prStore";
import { _resetHelperModelsForTests } from "../lib/helperModels";
import { useMissionsStore } from "../stores/missionsStore";
import { PUBLISH_OFF } from "../lib/missionIntent";
import type { Mission } from "../lib/types";

const STATUS = {
  branch: "main", ahead: 0, behind: 0, hasUpstream: true,
  conflicted: 0, aheadBehindKnown: true,
  changedFiles: [
    { path: "a.ts", status: "modified", staged: true, unstaged: false, conflicted: false },
    { path: "b.ts", status: "modified", staged: false, unstaged: true, conflicted: false },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  _resetHelperModelsForTests();
  ipcMock.getGitStatus.mockResolvedValue(STATUS);
  ipcMock.provenanceTrailerFormat.mockResolvedValue(null);
  ipcMock.setProvenanceTrailerFormat.mockResolvedValue(undefined);
  ipcMock.listFileEdits.mockResolvedValue([]);
  ipcMock.listRuns.mockResolvedValue([]);
  ipcMock.listRoles.mockResolvedValue([]);
  ipcMock.gitLog.mockResolvedValue([]);
});

describe("ChangesPanel — provenance trailers (#1262)", () => {
  // A Talk turn on claude-sonnet-5-5 edited the staged a.ts; another model
  // edited only the unstaged b.ts, so it names nobody in this commit.
  function talkEdits() {
    ipcMock.listFileEdits.mockResolvedValue([
      { id: 1, workspaceId: "ws-1", filePath: "a.ts", toolName: "edit_file", messageId: 7, createdAt: "2026-11-28T10:00:00Z" },
      { id: 2, workspaceId: "ws-1", filePath: "b.ts", toolName: "edit_file", messageId: 8, createdAt: "2026-11-28T10:00:00Z" },
    ]);
    ipcMock.getMessage.mockImplementation((id: number) =>
      Promise.resolve({ model: id === 7 ? "claude-sonnet-5-5" : "claude-opus-5-5" }));
  }

  it("is off by default: no trailers are shown or sent", async () => {
    talkEdits();
    ipcMock.commitChanges.mockResolvedValue("c0ffee1");
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await screen.findByText("a.ts");
    const toggle = await screen.findByRole("switch", { name: "Add provenance trailers" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByText(/Assisted-by/)).toBeNull();
    await userEvent.type(screen.getByPlaceholderText(/describe the change/i), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: /^commit$/i }));
    await waitFor(() => expect(ipcMock.commitChanges).toHaveBeenCalledWith("/repo", "feat: x"));
  });

  it("turning it on saves the default format for the project and shows the writers' trailers", async () => {
    talkEdits();
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await screen.findByText("a.ts");
    const toggle = await screen.findByRole("switch", { name: "Add provenance trailers" });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(ipcMock.setProvenanceTrailerFormat).toHaveBeenCalledWith("ws-1", "Assisted-by: {model} ({tool})");
    expect(await screen.findByText("Assisted-by: claude-sonnet-5-5 (Octopush)")).toBeInTheDocument();
    expect(screen.queryByText(/claude-opus-5-5/)).toBeNull();
  });

  it("commits with the trailers shown, minus any left out", async () => {
    talkEdits();
    ipcMock.provenanceTrailerFormat.mockResolvedValue("Assisted-by: {model} ({tool})");
    ipcMock.commitChanges.mockResolvedValue("c0ffee1");
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await screen.findByText("Assisted-by: claude-sonnet-5-5 (Octopush)");
    await userEvent.type(screen.getByPlaceholderText(/describe the change/i), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: /^commit$/i }));
    await waitFor(() => expect(ipcMock.commitChanges).toHaveBeenCalledWith(
      "/repo", "feat: x", undefined, ["Assisted-by: claude-sonnet-5-5 (Octopush)"],
    ));

    ipcMock.commitChanges.mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Leave out Assisted-by: claude-sonnet-5-5 (Octopush)" }));
    expect(await screen.findByText("Every trailer left out.")).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText(/describe the change/i), "feat: y");
    await userEvent.click(screen.getByRole("button", { name: /^commit$/i }));
    await waitFor(() => expect(ipcMock.commitChanges).toHaveBeenCalledWith("/repo", "feat: y"));
  });

  it("refuses a Signed-off-by format and keeps the saved one", async () => {
    ipcMock.provenanceTrailerFormat.mockResolvedValue("Assisted-by: {model} ({tool})");
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    const field = await screen.findByLabelText("Trailer format");
    await userEvent.clear(field);
    await userEvent.type(field, "Signed-off-by: {{model}");
    await userEvent.tab();
    expect(screen.getByText(/never signs off for an agent/)).toBeInTheDocument();
    expect(ipcMock.setProvenanceTrailerFormat).not.toHaveBeenCalled();
  });
});

describe("ChangesPanel G4", () => {
  it("Draft fills the message from the staged diff via aiComplete", async () => {
    ipcMock.getStagedDiff.mockResolvedValue("DIFF");
    ipcMock.suggestModel.mockResolvedValueOnce({ modelId: "claude-sonnet-9", provider: "anthropic", reason: "", estimatedCostTier: "medium" });
    ipcMock.aiComplete.mockResolvedValue({ text: "feat: drafted", inputTokens: 1, outputTokens: 1, costUsd: 0 });
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.click(screen.getByRole("button", { name: /draft/i }));
    await waitFor(() => expect(ipcMock.aiComplete).toHaveBeenCalled());
    expect(ipcMock.suggestModel).toHaveBeenCalledWith("code_review");
    expect(ipcMock.aiComplete.mock.calls[0][0]).toBe("claude-sonnet-9");
    expect(ipcMock.getStagedDiff).toHaveBeenCalledWith("/repo");
    expect((screen.getByPlaceholderText(/describe the change/i) as HTMLTextAreaElement).value).toBe("feat: drafted");
  });

  it("amend toggle pre-fills the last commit message and shows the pushed warning", async () => {
    ipcMock.getLastCommit.mockResolvedValue({ shortSha: "a3f12c8", subject: "fix: bug", body: "" });
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.click(screen.getByLabelText(/amend last commit/i));
    await waitFor(() => expect(ipcMock.getLastCommit).toHaveBeenCalledWith("/repo"));
    expect((screen.getByPlaceholderText(/describe the change/i) as HTMLTextAreaElement).value).toBe("fix: bug");
    expect(screen.getByText(/rewrites history/i)).toBeInTheDocument();
  });

  it("committing with amend on routes to amendCommit", async () => {
    ipcMock.getLastCommit.mockResolvedValue({ shortSha: "a3f12c8", subject: "fix: bug", body: "" });
    ipcMock.amendCommit.mockResolvedValue("b4c5d6e");
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.click(screen.getByLabelText(/amend last commit/i));
    await screen.findByDisplayValue("fix: bug");
    await userEvent.click(screen.getByRole("button", { name: /^amend$/i }));
    await waitFor(() => expect(ipcMock.amendCommit).toHaveBeenCalledWith("/repo", "fix: bug"));
    expect(ipcMock.commitChanges).not.toHaveBeenCalled();
  });

  it("discard opens a confirm and calls discardFile", async () => {
    ipcMock.discardFile.mockResolvedValue(undefined);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("b.ts");
    await userEvent.click(screen.getByLabelText(/discard changes to b\.ts/i));
    await userEvent.click(await screen.findByRole("button", { name: /^discard$/i }));
    await waitFor(() => expect(ipcMock.discardFile).toHaveBeenCalledWith("/repo", "b.ts"));
  });

  it("does not enable amend when there is no last commit", async () => {
    ipcMock.getLastCommit.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    const box = screen.getByLabelText(/amend last commit/i) as HTMLInputElement;
    await userEvent.click(box);
    await waitFor(() => expect(ipcMock.getLastCommit).toHaveBeenCalled());
    expect(box.checked).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Nothing to amend" }));
  });

  it("Pull (ff-only ok) calls ipc.pull and toasts", async () => {
    ipcMock.getGitStatus.mockResolvedValue({
      branch: "main", ahead: 0, behind: 2, hasUpstream: true,
      conflicted: 0, aheadBehindKnown: true, changedFiles: [],
    });
    ipcMock.pull.mockResolvedValue({ kind: "ok", output: "Updated." });
    render(<ChangesPanel projectPath="/repo" />);
    // The count is in the name: "Pull 2 commits".
    await screen.findByRole("button", { name: "Pull 2 commits" });
    await userEvent.click(screen.getByRole("button", { name: "Pull 2 commits" }));
    await waitFor(() => expect(ipcMock.pull).toHaveBeenCalledWith("/repo", "ffOnly"));
  });

  it("diverged pull opens the reconcile dialog and routes Rebase", async () => {
    ipcMock.getGitStatus.mockResolvedValue({
      branch: "main", ahead: 1, behind: 1, hasUpstream: true,
      conflicted: 0, aheadBehindKnown: true, changedFiles: [],
    });
    ipcMock.pull
      .mockResolvedValueOnce({ kind: "diverged", output: "Not possible to fast-forward" })
      .mockResolvedValueOnce({ kind: "ok", output: "Rebased." });
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /^pull 1 commit$/i }));
    await userEvent.click(await screen.findByRole("button", { name: /^rebase$/i }));
    await waitFor(() => expect(ipcMock.pull).toHaveBeenNthCalledWith(2, "/repo", "rebase"));
  });

  it("shows the conflict section header when conflicted > 0", async () => {
    ipcMock.getGitStatus.mockResolvedValue({
      branch: "main", ahead: 0, behind: 0, hasUpstream: true,
      conflicted: 2, aheadBehindKnown: true, operation: null,
      changedFiles: [{ path: "a.ts", status: "conflicted", staged: false, unstaged: true, conflicted: true }],
    });
    render(<ChangesPanel projectPath="/repo" />);
    expect(await screen.findByText(/2 conflicts/i)).toBeInTheDocument();
  });

  it("Commit history left the panel for the Review toolbar's history icon (#1352)", async () => {
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByRole("button", { name: /fetch/i });
    expect(screen.queryByRole("button", { name: /commit history/i })).not.toBeInTheDocument();
  });

  it("is clipped to its own box so a narrow navigator can't spill it, and draws no header of its own", async () => {
    // Visual audit #316: nothing in the panel may paint into the canvas. The
    // navigator's head (Changes | Files) is ReviewSidebar's.
    const { container } = render(<ChangesPanel projectPath="/repo" />);
    await screen.findByRole("button", { name: /fetch/i });
    const aside = container.querySelector("aside")!;
    expect(aside).toHaveClass("min-w-0", "overflow-hidden");
    expect(container.querySelector("header")).toBeNull();
  });

  it("never renders an ahead/behind badge in the header (it lives in the companion now)", async () => {
    ipcMock.getGitStatus.mockResolvedValue({
      branch: "main", ahead: 3, behind: 1, hasUpstream: true,
      conflicted: 0, aheadBehindKnown: true, changedFiles: [],
    });
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByRole("button", { name: /fetch/i });
    expect(screen.queryByTestId("ahead-behind")).not.toBeInTheDocument();
  });
});

// ─── G7 Slice II — conflict resolution ────────────────────────────

const CONFLICT_STATUS = {
  branch: "main", ahead: 0, behind: 0, hasUpstream: true,
  conflicted: 2, aheadBehindKnown: true, operation: "merge",
  changedFiles: [
    { path: "src/a.ts", status: "conflicted", staged: false, unstaged: true, conflicted: true },
    { path: "src/b.ts", status: "conflicted", staged: false, unstaged: true, conflicted: true },
  ],
};

const RESOLVED_PENDING_STATUS = {
  branch: "main", ahead: 0, behind: 0, hasUpstream: true,
  conflicted: 0, aheadBehindKnown: true, operation: "merge",
  changedFiles: [],
};

describe("ChangesPanel G7 conflicts", () => {
  it("renders a row per conflicted file with Ours/Theirs and tooltips, in sans (#1352)", async () => {
    ipcMock.getGitStatus.mockResolvedValue(CONFLICT_STATUS);
    render(<ChangesPanel projectPath="/repo" />);
    expect(await screen.findByText(/2 conflicts · merge/i)).toHaveClass("octo-label", "text-octo-rouge");
    const ours = screen.getAllByRole("button", { name: "Ours" });
    const theirs = screen.getAllByRole("button", { name: "Theirs" });
    expect(ours[0]).toHaveClass("font-sans");
    expect(ours[0]).not.toHaveClass("uppercase");
    expect(screen.getAllByRole("button", { name: "Resolve with AI" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Open in editor" })).toHaveLength(2);
    expect(ours).toHaveLength(2);
    expect(theirs).toHaveLength(2);
    expect(ours[0].title).toMatch(/keep our version/i);
    expect(theirs[0].title).toMatch(/keep their version/i);
  });

  it("Ours calls resolveConflictTake with side 'ours' and refreshes", async () => {
    ipcMock.getGitStatus.mockResolvedValue(CONFLICT_STATUS);
    ipcMock.resolveConflictTake.mockResolvedValue(undefined);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText(/2 conflicts · merge/i);
    const callsBefore = ipcMock.getGitStatus.mock.calls.length;
    await userEvent.click(screen.getAllByRole("button", { name: "Ours" })[0]);
    await waitFor(() =>
      expect(ipcMock.resolveConflictTake).toHaveBeenCalledWith("/repo", "src/a.ts", "ours"),
    );
    await waitFor(() =>
      expect(ipcMock.getGitStatus.mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });

  it("labels them Upstream/Mine during a rebase and Mine still takes 'theirs'", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...CONFLICT_STATUS, operation: "rebase" });
    ipcMock.resolveConflictTake.mockResolvedValue(undefined);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText(/2 conflicts · rebase/i);
    const upstream = screen.getAllByRole("button", { name: "Upstream" });
    const mine = screen.getAllByRole("button", { name: "Mine" });
    expect(upstream).toHaveLength(2);
    expect(mine).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Ours" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Theirs" })).not.toBeInTheDocument();
    expect(upstream[0].title).toMatch(/keep the upstream version/i);
    expect(mine[0].title).toMatch(/keep your commit's version/i);
    await userEvent.click(mine[0]);
    await waitFor(() =>
      expect(ipcMock.resolveConflictTake).toHaveBeenCalledWith("/repo", "src/a.ts", "theirs"),
    );
  });

  it("Theirs calls resolveConflictTake with side 'theirs'", async () => {
    ipcMock.getGitStatus.mockResolvedValue(CONFLICT_STATUS);
    ipcMock.resolveConflictTake.mockResolvedValue(undefined);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText(/2 conflicts · merge/i);
    await userEvent.click(screen.getAllByRole("button", { name: "Theirs" })[1]);
    await waitFor(() =>
      expect(ipcMock.resolveConflictTake).toHaveBeenCalledWith("/repo", "src/b.ts", "theirs"),
    );
  });

  it("shows Continue/Abort when all conflicts are resolved but the operation is pending", async () => {
    ipcMock.getGitStatus.mockResolvedValue(RESOLVED_PENDING_STATUS);
    render(<ChangesPanel projectPath="/repo" />);
    expect(await screen.findByText(/all conflicts resolved · merge/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /continue merge/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^abort$/i })).toBeInTheDocument();
  });

  it("Abort asks for confirmation before calling abortOperation", async () => {
    ipcMock.getGitStatus.mockResolvedValue(RESOLVED_PENDING_STATUS);
    ipcMock.abortOperation.mockResolvedValue("ok");
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /^abort$/i }));
    expect(ipcMock.abortOperation).not.toHaveBeenCalled();
    expect(
      screen.getByText(/abort the merge\? conflict resolutions in progress are discarded\./i),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /abort merge/i }));
    await waitFor(() => expect(ipcMock.abortOperation).toHaveBeenCalledWith("/repo"));
  });

  it("Continue with moreConflicts pushes a warning toast and refreshes", async () => {
    ipcMock.getGitStatus.mockResolvedValue(RESOLVED_PENDING_STATUS);
    ipcMock.continueOperation.mockResolvedValue({ kind: "moreConflicts", output: "CONFLICT (content)" });
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /continue merge/i }));
    await waitFor(() => expect(ipcMock.continueOperation).toHaveBeenCalledWith("/repo"));
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning", title: "Next step has conflicts" }),
    );
  });

  it("Continue ok pushes a success toast", async () => {
    ipcMock.getGitStatus.mockResolvedValue(RESOLVED_PENDING_STATUS);
    ipcMock.continueOperation.mockResolvedValue({ kind: "ok", output: "All done." });
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /continue merge/i }));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        expect.objectContaining({ level: "success", title: "Merge completed" }),
      ),
    );
  });

  it("Continue during a rebase toasts 'Rebase continued'", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...RESOLVED_PENDING_STATUS, operation: "rebase" });
    ipcMock.continueOperation.mockResolvedValue({ kind: "ok", output: "Done." });
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /continue rebase/i }));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        expect.objectContaining({ level: "success", title: "Rebase continued" }),
      ),
    );
  });

  it("Continue during a cherry-pick toasts 'Cherry-pick continued'", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...RESOLVED_PENDING_STATUS, operation: "cherry-pick" });
    ipcMock.continueOperation.mockResolvedValue({ kind: "ok", output: "Done." });
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /continue cherry-pick/i }));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        expect.objectContaining({ level: "success", title: "Cherry-pick continued" }),
      ),
    );
  });

  it("Abort during a cherry-pick toasts 'Cherry-pick aborted'", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...RESOLVED_PENDING_STATUS, operation: "cherry-pick" });
    ipcMock.abortOperation.mockResolvedValue("ok");
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /^abort$/i }));
    await userEvent.click(screen.getByRole("button", { name: /abort cherry-pick/i }));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        expect.objectContaining({ level: "success", title: "Cherry-pick aborted" }),
      ),
    );
  });

  it("Continue error pushes an error toast with the output", async () => {
    ipcMock.getGitStatus.mockResolvedValue(RESOLVED_PENDING_STATUS);
    ipcMock.continueOperation.mockResolvedValue({ kind: "error", output: "fatal: oops" });
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: /continue merge/i }));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        expect.objectContaining({ level: "error", body: "fatal: oops" }),
      ),
    );
  });

  it("Sparkles opens the AI resolution modal for that file with the review model", async () => {
    ipcMock.getGitStatus.mockResolvedValue(CONFLICT_STATUS);
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await screen.findByText(/2 conflicts · merge/i);
    await userEvent.click(screen.getAllByRole("button", { name: /resolve with ai/i })[0]);
    const modal = await screen.findByTestId("conflict-ai-modal");
    expect(modal.textContent).toBe("src/a.ts:claude-sonnet-5-5");
  });

  it("Pencil routes through the panel's file-open path", async () => {
    ipcMock.getGitStatus.mockResolvedValue(CONFLICT_STATUS);
    const onFileClick = vi.fn();
    render(<ChangesPanel projectPath="/repo" onFileClick={onFileClick} />);
    await screen.findByText(/2 conflicts · merge/i);
    await userEvent.click(screen.getAllByRole("button", { name: /open in editor/i })[0]);
    expect(onFileClick).toHaveBeenCalledWith("src/a.ts");
  });
});

// ─── Open a pull request (#300) ───────────────────────────────────

describe("ChangesPanel — Open a pull request", () => {
  const FEATURE = { ...STATUS, branch: "feat/csv" };

  beforeEach(() => {
    usePrStore.setState({ byWorkspace: {}, composerFor: null });
    ipcMock.getGitStatus.mockResolvedValue(FEATURE);
    ipcMock.listBranches.mockResolvedValue({ local: ["main", "feat/csv"], remote: [], repoDefault: "main" });
  });

  it("offers the composer for a published branch with no PR", async () => {
    usePrStore.getState().setPr("ws-1", null);
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: true });
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await userEvent.click(await screen.findByRole("button", { name: "Open a pull request" }));
    expect(usePrStore.getState().composerFor).toBe("ws-1");
  });

  it("offers it from a worktree, where the checked-out branch is listed first", async () => {
    // list_branches puts HEAD first; only repoDefault says what the default is.
    usePrStore.getState().setPr("ws-1", null);
    ipcMock.listBranches.mockResolvedValue({ local: ["feat/csv", "main"], remote: [], repoDefault: "main" });
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: true });
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    expect(await screen.findByRole("button", { name: "Open a pull request" })).toBeInTheDocument();
  });

  it("shows gh guidance instead when the CLI isn't signed in", async () => {
    usePrStore.getState().setPr("ws-1", null);
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: false });
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    expect(await screen.findByText(/to open a pull request from here/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open a pull request" })).not.toBeInTheDocument();
  });

  it("stays hidden on the default branch, off GitHub, or while the PR is unknown", async () => {
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: true });
    const { unmount } = render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await screen.findByRole("button", { name: /fetch/i });
    expect(ipcMock.githubShipReadiness).not.toHaveBeenCalled(); // PR unknown → no offer
    unmount();

    usePrStore.getState().setPr("ws-1", null);
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, branch: "main" });
    const second = render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await waitFor(() => expect(ipcMock.listBranches).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Open a pull request" })).not.toBeInTheDocument();
    second.unmount();

    ipcMock.getGitStatus.mockResolvedValue(FEATURE);
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: false, ghAuthenticated: false });
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await waitFor(() => expect(ipcMock.githubShipReadiness).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "Open a pull request" })).not.toBeInTheDocument();
  });

  it("looks the PR up right after publishing", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...FEATURE, ahead: 1 });
    ipcMock.pushBranch.mockResolvedValue("done");
    ipcMock.findPrForBranch.mockResolvedValue(null);
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: true });
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    await userEvent.click(await screen.findByRole("button", { name: "Push 1 commit" }));
    await waitFor(() => expect(ipcMock.findPrForBranch).toHaveBeenCalledWith("/repo"));
    expect(await screen.findByRole("button", { name: "Open a pull request" })).toBeInTheDocument();
    expect(usePrStore.getState().byWorkspace["ws-1"]).toBeNull();
  });

  it("in a mission that ships nothing, push and the PR offer are off with their title (#1592)", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...FEATURE, ahead: 1 });
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: true });
    usePrStore.getState().setPr("ws-1", null);
    useMissionsStore.setState({ missionByWorkspaceId: { "ws-1": { intent: "test", gitIsolation: "ephemeral" } as Mission } });
    const { unmount } = render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    const push = await screen.findByRole("button", { name: "Push 1 commit" });
    expect(push).toHaveAttribute("aria-disabled", "true");
    expect(push).toHaveAttribute("title", PUBLISH_OFF);
    expect(push).toHaveAttribute("data-tour", "review-push-ships-nothing");
    await userEvent.click(push);
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
    const offer = await screen.findByRole("button", { name: "Open a pull request" });
    expect(offer).toHaveAttribute("aria-disabled", "true");
    expect(offer).toHaveAttribute("title", PUBLISH_OFF);
    await userEvent.click(offer);
    expect(usePrStore.getState().composerFor).toBeNull();
    unmount();

    // A mission that delivers: the same controls work, with no such title.
    useMissionsStore.setState({ missionByWorkspaceId: { "ws-1": { intent: "build", gitIsolation: "worktree" } as Mission } });
    render(<ChangesPanel projectPath="/repo" workspaceId="ws-1" />);
    const live = await screen.findByRole("button", { name: "Push 1 commit" });
    expect(live).not.toHaveAttribute("aria-disabled");
    expect(live).not.toHaveAttribute("title", PUBLISH_OFF);
    expect(live).not.toHaveAttribute("data-tour");
    useMissionsStore.setState({ missionByWorkspaceId: {} });
  });
  it("secret guard: a refused commit asks first, and the override commits this once", async () => {
    const refusal = { kind: "SecretsFound", message: "possible secret", total: 1, partial: false, fingerprint: "fp-commit", findings: [
      { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false },
    ] };
    ipcMock.commitChanges.mockRejectedValueOnce(refusal).mockResolvedValueOnce("c0ffee1");
    const onFileClick = vi.fn();
    render(<ChangesPanel projectPath="/repo" onFileClick={onFileClick} />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByPlaceholderText(/describe the change/i), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: /^commit$/i }));
    expect(await screen.findByText("This change adds what looks like a GitHub token in a.ts:4.")).toBeInTheDocument();
    expect(ipcMock.commitChanges).toHaveBeenCalledWith("/repo", "feat: x");
    expect(pushToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Commit failed" }));
    await userEvent.click(screen.getByRole("button", { name: "Commit regardless" }));
    await waitFor(() => expect(ipcMock.commitChanges).toHaveBeenLastCalledWith("/repo", "feat: x", "fp-commit"));
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Committed" }));
  });

  it("secret guard: Leave it out takes you to the file and commits nothing", async () => {
    ipcMock.commitChanges.mockRejectedValueOnce({ kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "f", findings: [
      { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false },
    ] });
    const onFileClick = vi.fn();
    render(<ChangesPanel projectPath="/repo" onFileClick={onFileClick} />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByPlaceholderText(/describe the change/i), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: /^commit$/i }));
    await userEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    expect(onFileClick).toHaveBeenCalledWith("a.ts");
    expect(ipcMock.commitChanges).toHaveBeenCalledTimes(1);
  });

  it("secret guard: a refused push asks first", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, branch: "feat/x", ahead: 1 });
    ipcMock.pushBranch.mockRejectedValueOnce({ kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-push", findings: [
      { file: ".env", line: 2, rule: "env-credential", kind: "credential in a .env file (DB_PASSWORD)", yours: false },
    ] }).mockResolvedValueOnce("done");
    ipcMock.findPrForBranch.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await userEvent.click(await screen.findByRole("button", { name: "Push 1 commit" }));
    await userEvent.click(await screen.findByRole("button", { name: "Push regardless" }));
    await waitFor(() => expect(ipcMock.pushBranch).toHaveBeenLastCalledWith("/repo", "fp-push"));
    expect(pushToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Push failed" }));
  });

  it("secret guard: findings that changed after the dialog ask again with the new ones", async () => {
    const first = { kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-1", findings: [
      { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false },
    ] };
    const second = { kind: "SecretsFound", message: "m", total: 2, partial: false, fingerprint: "fp-2", findings: [
      { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false },
      { file: "b.ts", line: 1, rule: "npm-token", kind: "npm token", yours: false },
    ] };
    ipcMock.commitChanges.mockRejectedValueOnce(first).mockRejectedValueOnce(second).mockResolvedValueOnce("c0ffee2");
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByPlaceholderText(/describe the change/i), "feat: y");
    await userEvent.click(screen.getByRole("button", { name: /^commit$/i }));
    await userEvent.click(await screen.findByRole("button", { name: "Commit regardless" }));
    expect(await screen.findByText("This change adds 2 things that look like secrets.")).toBeInTheDocument();
    expect(ipcMock.commitChanges).toHaveBeenLastCalledWith("/repo", "feat: y", "fp-1");
    await userEvent.click(screen.getByRole("button", { name: "Commit regardless" }));
    await waitFor(() => expect(ipcMock.commitChanges).toHaveBeenLastCalledWith("/repo", "feat: y", "fp-2"));
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Committed" }));
  });
});

// ─── Atelier, refined (#1352, PR 9): the commit card and Commit and push ──

describe("ChangesPanel — the commit card (#1352)", () => {
  it("is one card: the message, then a bar with Draft, Amend and the git menu", async () => {
    render(<ChangesPanel projectPath="/repo" />);
    const card = await screen.findByTestId("commit-card");
    expect(card).toHaveClass("rounded-card", "bg-octo-panel", "border-octo-hairline-soft", "focus-within:border-octo-border-strong");
    const message = screen.getByRole("textbox", { name: "Commit message" });
    expect(message).toHaveAttribute("placeholder", "Describe the change");
    // Sans, not mono; no serif placeholder.
    expect(message).not.toHaveClass("font-mono");
    expect(message.className).not.toMatch(/placeholder:font-serif/);
    expect(card).toContainElement(screen.getByRole("button", { name: "Draft the message from the staged diff" }));
    expect(card).toContainElement(screen.getByRole("checkbox", { name: "Amend last commit" }));
    expect(card).toContainElement(screen.getByRole("button", { name: "Branches & more" }));
    // The retired sparkle is gone from Draft.
    expect(screen.queryByText(/✨/)).not.toBeInTheDocument();
  });

  it("Commit is a split ink button; it says why it can't commit yet", async () => {
    render(<ChangesPanel projectPath="/repo" />);
    const commit = await screen.findByRole("button", { name: /^commit$/i });
    const more = screen.getByRole("button", { name: "More ways to commit" });
    for (const b of [commit, more]) expect(b).toHaveAttribute("data-variant", "ink");
    expect(commit).toHaveAttribute("aria-disabled", "true");
    expect(commit).toHaveAttribute("title", "Describe the change first");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    expect(commit).not.toHaveAttribute("aria-disabled");
  });

  it("asks for a staged change before it commits", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, changedFiles: [STATUS.changedFiles[1]] });
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("b.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    const commit = screen.getByRole("button", { name: /^commit$/i });
    expect(commit).toHaveAttribute("aria-disabled", "true");
    expect(commit.getAttribute("title")).toMatch(/^Stage a change first/);
    await userEvent.click(commit);
    expect(ipcMock.commitChanges).not.toHaveBeenCalled();
  });

  it("Commit and push commits, then pushes", async () => {
    ipcMock.commitChanges.mockResolvedValue("c0ffee1");
    ipcMock.pushBranch.mockResolvedValue("done");
    ipcMock.findPrForBranch.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    const menu = screen.getByRole("menu", { name: "More ways to commit" });
    expect(menu).toHaveClass("octo-menu-enter");
    await userEvent.click(screen.getByRole("menuitem", { name: "Commit and push" }));
    await waitFor(() => expect(ipcMock.pushBranch).toHaveBeenCalledWith("/repo"));
    expect(ipcMock.commitChanges).toHaveBeenCalledWith("/repo", "feat: x");
    expect(ipcMock.commitChanges.mock.invocationCallOrder[0]).toBeLessThan(ipcMock.pushBranch.mock.invocationCallOrder[0]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("Commit and push says publish for a branch with no upstream, and Escape closes the menu", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, hasUpstream: false });
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    expect(screen.getByRole("menuitem", { name: "Commit and publish" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(ipcMock.commitChanges).not.toHaveBeenCalled();
  });

  it("a failed commit doesn't push", async () => {
    ipcMock.commitChanges.mockRejectedValue("hook failed");
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Commit and push" }));
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Commit failed" })));
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
  });

  it("Commit and push held by the secret guard pushes once the commit is confirmed", async () => {
    ipcMock.commitChanges
      .mockRejectedValueOnce({ kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-c", findings: [
        { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false },
      ] })
      .mockResolvedValueOnce("c0ffee1");
    ipcMock.pushBranch.mockResolvedValue("done");
    ipcMock.findPrForBranch.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Commit and push" }));
    await userEvent.click(await screen.findByRole("button", { name: "Commit regardless" }));
    await waitFor(() => expect(ipcMock.commitChanges).toHaveBeenLastCalledWith("/repo", "feat: x", "fp-c"));
    await waitFor(() => expect(ipcMock.pushBranch).toHaveBeenCalledWith("/repo"));
  });

  // Review of #1381: the push's guard scans everything the push sends, a
  // scope of its own, so the commit's confirmation doesn't cover it. The
  // push asks again (FEATURES.md says so); its guard is never bypassed.
  it("Commit and push asks again at the push when the push's guard finds something too", async () => {
    const finding = { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false };
    ipcMock.commitChanges
      .mockRejectedValueOnce({ kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-c", findings: [finding] })
      .mockResolvedValueOnce("c0ffee1");
    ipcMock.pushBranch
      .mockRejectedValueOnce({ kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-p", findings: [finding] })
      .mockResolvedValueOnce("done");
    ipcMock.findPrForBranch.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Commit and push" }));
    await userEvent.click(await screen.findByRole("button", { name: "Commit regardless" }));
    await userEvent.click(await screen.findByRole("button", { name: "Push regardless" }));
    await waitFor(() => expect(ipcMock.pushBranch).toHaveBeenLastCalledWith("/repo", "fp-p"));
    // The commit's fingerprint never reaches the push.
    expect(ipcMock.pushBranch).not.toHaveBeenCalledWith("/repo", "fp-c");
    expect(ipcMock.pushBranch).toHaveBeenCalledTimes(2);
  });

  it("a held Commit and push left out pushes nothing", async () => {
    ipcMock.commitChanges.mockRejectedValueOnce({ kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-c", findings: [
      { file: "a.ts", line: 4, rule: "github-token", kind: "GitHub token", yours: false },
    ] });
    const onFileClick = vi.fn();
    render(<ChangesPanel projectPath="/repo" onFileClick={onFileClick} />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Commit and push" }));
    await userEvent.click(await screen.findByRole("button", { name: "Leave it out" }));
    expect(onFileClick).toHaveBeenCalledWith("a.ts");
    expect(screen.queryByRole("button", { name: "Commit regardless" })).not.toBeInTheDocument();
    // Let anything still queued settle before asserting nothing was sent.
    await act(async () => {});
    expect(ipcMock.commitChanges).toHaveBeenCalledTimes(1);
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
  });

  it("Amend and push can't run when the last commit is pushed: it says why, and a pick does nothing", async () => {
    ipcMock.getLastCommit.mockResolvedValue({ shortSha: "a3f12c8", subject: "fix: bug", body: "" });
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.click(screen.getByLabelText(/amend last commit/i));
    await screen.findByDisplayValue("fix: bug");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    const item = screen.getByRole("menuitem", { name: "Amend and push" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("The last commit is pushed: git would refuse to push the amend.");
    expect(item).toHaveFocus();
    await userEvent.click(item);
    expect(ipcMock.amendCommit).not.toHaveBeenCalled();
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
  });

  it("Amend and push runs while the last commit is still local", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, ahead: 1 });
    ipcMock.getLastCommit.mockResolvedValue({ shortSha: "a3f12c8", subject: "fix: bug", body: "" });
    ipcMock.amendCommit.mockResolvedValue("b4c5d6e");
    ipcMock.pushBranch.mockResolvedValue("done");
    ipcMock.findPrForBranch.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.click(screen.getByLabelText(/amend last commit/i));
    await screen.findByDisplayValue("fix: bug");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    const item = screen.getByRole("menuitem", { name: "Amend and push" });
    expect(item).not.toHaveAttribute("aria-disabled");
    await userEvent.click(item);
    await waitFor(() => expect(ipcMock.pushBranch).toHaveBeenCalledWith("/repo"));
    expect(ipcMock.amendCommit).toHaveBeenCalledWith("/repo", "fix: bug");
  });

  it("Commit and push waits while a push is running", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, ahead: 1 });
    let finishPush: (v: string) => void = () => {};
    ipcMock.pushBranch.mockReturnValueOnce(new Promise<string>((r) => { finishPush = r; }));
    ipcMock.findPrForBranch.mockResolvedValue(null);
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.click(screen.getByRole("button", { name: "Push 1 commit" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
    const item = screen.getByRole("menuitem", { name: "Commit and push" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAccessibleDescription("Pushing…");
    await userEvent.click(item);
    expect(ipcMock.commitChanges).not.toHaveBeenCalled();
    expect(ipcMock.pushBranch).toHaveBeenCalledTimes(1);
    await act(async () => finishPush("done"));
  });

  it("the menu hands focus back to the chevron on Escape, and fits a narrow navigator", async () => {
    render(<ChangesPanel projectPath="/repo" />);
    await screen.findByText("a.ts");
    await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
    const chevron = screen.getByRole("button", { name: "More ways to commit" });
    await userEvent.click(chevron);
    const menu = screen.getByRole("menu", { name: "More ways to commit" });
    expect(screen.getByRole("menuitem", { name: "Commit and push" })).toHaveFocus();
    // 224px where there is room; never wider than the commit row it hangs from
    // (the navigator's 200px minimum), anchored at the chevron's edge.
    expect(menu).toHaveClass("w-56", "max-w-full", "right-0");
    expect(menu.parentElement).toContainElement(chevron);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(chevron).toHaveFocus();
  });

  it("the menu closes on a press that starts a window drag, which Tauri stops at the document (#1429)", async () => {
    const drag = document.createElement("header");
    drag.setAttribute("data-tauri-drag-region", "deep");
    document.body.appendChild(drag);
    // A stand-in for Tauri's drag handler: it stops the press at the document.
    const stop = (e: MouseEvent) => {
      if ((e.target as Element).closest?.("[data-tauri-drag-region]")) e.stopImmediatePropagation();
    };
    document.addEventListener("mousedown", stop);
    try {
      render(<ChangesPanel projectPath="/repo" />);
      await screen.findByText("a.ts");
      await userEvent.type(screen.getByRole("textbox", { name: "Commit message" }), "feat: x");
      await userEvent.click(screen.getByRole("button", { name: "More ways to commit" }));
      expect(screen.getByRole("menu", { name: "More ways to commit" })).toBeInTheDocument();
      fireEvent.mouseDown(drag);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    } finally {
      document.removeEventListener("mousedown", stop);
      drag.remove();
    }
  });

  it("Push is the ghost casting with the ahead count in its name; Fetch and Pull are quiet", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, ahead: 2, behind: 0 });
    render(<ChangesPanel projectPath="/repo" />);
    const push = await screen.findByRole("button", { name: "Push 2 commits" });
    expect(push).toHaveAttribute("data-variant", "ghost");
    expect(push).toHaveAttribute("title", "Push 2 commits to origin");
    expect(screen.getByRole("button", { name: "Fetch" })).toHaveAttribute("data-variant", "quiet");
    const pull = screen.getByRole("button", { name: "Pull" });
    expect(pull).toHaveAttribute("data-variant", "quiet");
    expect(pull).toHaveAttribute("aria-disabled", "true");
    expect(pull).toHaveAttribute("title", "Nothing to pull from remote");
  });
});

describe("ChangesPanel — the lists (#1352)", () => {
  const DIFF = ["diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1,2 +1,2 @@", "-old", "+new", "+more", ""].join("\n");

  it("names the lists in the label voice, with the unstaged diff's line totals at Unstaged", async () => {
    render(<ChangesPanel projectPath="/repo" diff={DIFF} />);
    const staged = await screen.findByText("Staged");
    expect(staged).toHaveClass("octo-label");
    const unstaged = screen.getByText("Unstaged");
    expect(unstaged).toHaveClass("octo-label");
    const heading = unstaged.parentElement!;
    expect(heading).toHaveTextContent("+2");
    expect(heading).toHaveTextContent("−1");
    expect(staged.parentElement).not.toHaveTextContent("+2");
  });

  it("each file shows its status letter, modified in mute, never brass (#398)", async () => {
    ipcMock.getGitStatus.mockResolvedValue({
      ...STATUS,
      changedFiles: [
        { path: "src/x/a.ts", status: "modified", staged: false, unstaged: true, conflicted: false },
        { path: "src/x/n.ts", status: "new", staged: false, unstaged: true, conflicted: false },
      ],
    });
    render(<ChangesPanel projectPath="/repo" />);
    const modified = await screen.findByLabelText("Modified");
    expect(modified).toHaveTextContent("M");
    expect(modified).toHaveClass("text-octo-mute");
    expect(screen.getByLabelText("New file")).toHaveClass("text-octo-verdigris");
    expect(screen.getByRole("button", { name: "Discard changes to a.ts" })).toBeInTheDocument();
  });

  it("says the working tree is clean in sans, with no brass rule", async () => {
    ipcMock.getGitStatus.mockResolvedValue({ ...STATUS, changedFiles: [] });
    const { container } = render(<ChangesPanel projectPath="/repo" />);
    const clean = await screen.findByText("The working tree is clean.");
    expect(clean).not.toHaveClass("font-serif");
    expect(container.querySelector(".bg-octo-brass\\/40")).toBeNull();
  });
});
