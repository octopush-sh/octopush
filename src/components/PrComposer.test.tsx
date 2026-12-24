/** PrComposer — readiness dead ends, draft states, create (push first), errors, Escape. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Mission, Workspace } from "../lib/types";

const ipcMock = {
  githubShipReadiness: vi.fn(),
  listBranches: vi.fn(),
  getGitStatus: vi.fn(),
  prDraftContext: vi.fn(),
  listFileEdits: vi.fn(),
  getMessage: vi.fn(),
  aiComplete: vi.fn(),
  pushBranch: vi.fn(),
  createPullRequest: vi.fn(),
  openFileInSystem: vi.fn(),
  suggestModel: vi.fn(),
  getStack: vi.fn(),
};
vi.mock("../lib/ipc", () => ({ ipc: ipcMock }));
const pushToast = vi.fn();
vi.mock("./Toasts", () => ({ pushToast }));

const { PrComposer } = await import("./PrComposer");
const { usePrStore } = await import("../stores/prStore");
const { _resetHelperModelsForTests } = await import("../lib/helperModels");
const { useMissionsStore } = await import("../stores/missionsStore");
const { PUBLISH_OFF } = await import("../lib/missionIntent");

const WS: Workspace = {
  id: "ws-1",
  projectId: "p",
  name: "csv",
  task: "Export CSV",
  branch: "feat/csv",
  worktreePath: "/w",
  setupScript: "",
  status: "active",
  createdAt: "",
  lastActive: "",
  glyph: null,
  tint: null,
  linkedIssueKey: "42",
  fromBranch: "main",
};

const status = (over: Partial<{ hasUpstream: boolean; ahead: number }> = {}) => ({
  branch: "feat/csv",
  changedFiles: [],
  ahead: 0,
  behind: 0,
  hasUpstream: true,
  conflicted: 0,
  aheadBehindKnown: true,
  ...over,
});

function ready() {
  ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: true });
  ipcMock.listBranches.mockResolvedValue({ local: ["main", "feat/csv"], remote: ["origin/main"], repoDefault: "main" });
  ipcMock.getGitStatus.mockResolvedValue(status());
  ipcMock.prDraftContext.mockResolvedValue({
    branch: "feat/csv",
    diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
    commits: ["Add CSV export"],
    template: "## Summary\n\n## Checklist",
  });
  ipcMock.listFileEdits.mockResolvedValue([
    { id: 1, workspaceId: "ws-1", filePath: "src/a.ts", toolName: "Edit", messageId: 9, createdAt: "2026-11-01T10:00:00Z" },
  ]);
  ipcMock.getMessage.mockResolvedValue({ model: "claude-opus-4-1" });
  ipcMock.aiComplete.mockResolvedValue({ text: "Add CSV export\n\n## Summary\nExports.", inputTokens: 1, outputTokens: 1, costUsd: 0.02 });
}

const renderComposer = (onClose = vi.fn()) =>
  render(<PrComposer workspace={WS} workspacePath="/w" onClose={onClose} />);

beforeEach(() => {
  Object.values(ipcMock).forEach((m) => m.mockReset());
  _resetHelperModelsForTests();
  pushToast.mockReset();
  usePrStore.setState({ byWorkspace: {}, composerFor: null });
});

describe("PrComposer", () => {
  it("no GitHub remote → honest dead end, nothing drafted", async () => {
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: false, ghAuthenticated: false });
    renderComposer();
    expect(await screen.findByText(/no GitHub remote/)).toBeTruthy();
    expect(ipcMock.aiComplete).not.toHaveBeenCalled();
    expect(document.querySelector('[data-tour="pr-composer-create"]')).toBeNull();
  });

  it("gh missing or signed out → points at gh auth login", async () => {
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: true, ghAuthenticated: false });
    renderComposer();
    expect(await screen.findByText(/gh auth login/)).toBeTruthy();
    expect(ipcMock.prDraftContext).not.toHaveBeenCalled();
  });

  it("drafts from the diff, template, ticket and provenance into editable fields", async () => {
    ready();
    renderComposer();
    await waitFor(() =>
      expect((screen.getByLabelText("Pull request title") as HTMLInputElement).value).toBe("Add CSV export"),
    );
    expect(ipcMock.prDraftContext).toHaveBeenCalledWith("/w", "main");
    const prompt = ipcMock.aiComplete.mock.calls[0][2] as string;
    expect(prompt).toContain("## Checklist");
    expect(prompt).toContain("claude-opus-4-1: a.ts");
    expect(prompt).toContain("Linked ticket: 42");
    const body = screen.getByLabelText("Pull request description") as HTMLTextAreaElement;
    expect(body.value).toBe("Closes #42\n\n## Summary\nExports.");
    expect(screen.getByText(/from the repo's template · \$0\.02/)).toBeTruthy();
    fireEvent.change(body, { target: { value: "edited" } });
    expect(body.value).toBe("edited");
  });

  it("an unknown or zero draft cost reads 'unpriced', never $0 or nothing", async () => {
    ready();
    ipcMock.aiComplete.mockResolvedValue({ text: "Add CSV export\n\nBody.", inputTokens: 1, outputTokens: 1, costUsd: 0 });
    renderComposer();
    const note = await screen.findByText(/Drafted by claude-sonnet-5-5/);
    expect(note.textContent).toMatch(/ · unpriced$/);
    expect(note.textContent).not.toMatch(/\$/);
  });

  it("drafts with the review tier from the builtin tag lookup and names it", async () => {
    ready();
    ipcMock.suggestModel.mockResolvedValue({ modelId: "claude-sonnet-9", provider: "anthropic", reason: "", estimatedCostTier: "medium" });
    renderComposer();
    expect(await screen.findByText(/Drafted by claude-sonnet-9/)).toBeTruthy();
    expect(ipcMock.suggestModel).toHaveBeenCalledWith("code_review");
    expect(ipcMock.aiComplete.mock.calls[0][0]).toBe("claude-sonnet-9");
  });

  it("a sub-cent draft cost keeps four decimals; a large one is grouped", async () => {
    ready();
    ipcMock.aiComplete.mockResolvedValue({ text: "Add CSV export\n\nBody.", inputTokens: 1, outputTokens: 1, costUsd: 0.0042 });
    const { unmount } = renderComposer();
    expect((await screen.findByText(/Drafted by claude-sonnet-5-5/)).textContent).toMatch(/ · \$0\.0042$/);
    unmount();
    ready();
    ipcMock.aiComplete.mockResolvedValue({ text: "Add CSV export\n\nBody.", inputTokens: 1, outputTokens: 1, costUsd: 1234.5 });
    renderComposer();
    expect((await screen.findByText(/Drafted by claude-sonnet-5-5/)).textContent).toMatch(/ · \$1,234\.50$/);
  });

  it("a failed draft keeps the form usable and says why", async () => {
    ready();
    ipcMock.aiComplete.mockRejectedValue("budget exceeded");
    renderComposer();
    expect(await screen.findByText(/Couldn't draft: budget exceeded/)).toBeTruthy();
    expect((screen.getByLabelText("Pull request title") as HTMLInputElement).value).toBe("Export CSV");
    expect(screen.getByRole("button", { name: "Open the pull request" })).not.toHaveAttribute("aria-disabled");
  });

  it("in a mission that ships nothing, create (and the push before it) is off with its title (#1592)", async () => {
    ready();
    ipcMock.getGitStatus.mockResolvedValue(status({ ahead: 2 }));
    useMissionsStore.setState({ missionByWorkspaceId: { "ws-1": { intent: "test", gitIsolation: "ephemeral" } as Mission } });
    const { unmount } = renderComposer();
    await screen.findByDisplayValue("Add CSV export");
    const create = screen.getByRole("button", { name: "Open the pull request" });
    expect(create).toHaveAttribute("aria-disabled", "true");
    expect(create).toHaveAttribute("title", PUBLISH_OFF);
    fireEvent.click(create);
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
    expect(ipcMock.createPullRequest).not.toHaveBeenCalled();
    unmount();

    useMissionsStore.setState({ missionByWorkspaceId: { "ws-1": { intent: "build", gitIsolation: "worktree" } as Mission } });
    renderComposer();
    await screen.findByDisplayValue("Add CSV export");
    const live = screen.getByRole("button", { name: "Open the pull request" });
    expect(live).not.toHaveAttribute("aria-disabled");
    expect(live).not.toHaveAttribute("title");
    useMissionsStore.setState({ missionByWorkspaceId: {} });
  });

  it("pushes unpublished commits first, creates a draft PR and updates the chip store", async () => {
    ready();
    ipcMock.getGitStatus.mockResolvedValue(status({ ahead: 2 }));
    ipcMock.pushBranch.mockResolvedValue("ok");
    const pr = { number: 7, title: "Add CSV export", url: "https://github.com/o/r/pull/7", isDraft: true, state: "draft" };
    ipcMock.createPullRequest.mockResolvedValue(pr);
    const onClose = vi.fn();
    renderComposer(onClose);
    expect(await screen.findByText(/pushed first/)).toBeTruthy();
    await waitFor(() => expect(ipcMock.aiComplete).toHaveBeenCalled());
    await screen.findByDisplayValue("Add CSV export");
    const toggle = screen.getByRole("switch", { name: "Open as a draft" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Open the draft pull request" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(ipcMock.pushBranch).toHaveBeenCalledWith("/w");
    expect(ipcMock.pushBranch.mock.invocationCallOrder[0]).toBeLessThan(
      ipcMock.createPullRequest.mock.invocationCallOrder[0],
    );
    expect(ipcMock.createPullRequest).toHaveBeenCalledWith("/w", "main", "Add CSV export", "Closes #42\n\n## Summary\nExports.", true);
    expect(usePrStore.getState().byWorkspace["ws-1"]).toEqual(pr);
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Pull request #7 opened" }));
  });

  it("secret guard: the push and the PR each ask; one override never covers both", async () => {
    ready();
    // Ahead until the confirmed push lands, then published.
    let pushed = false;
    ipcMock.getGitStatus.mockImplementation(async () => status({ ahead: pushed ? 0 : 1 }));
    const finding = { file: "seed.js", line: 9, rule: "your-credential", kind: "your Anthropic API key", yours: true };
    const pushRefusal = { kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-push", findings: [finding] };
    const prRefusal = { kind: "SecretsFound", message: "m", total: 1, partial: false, fingerprint: "fp-pr", findings: [finding] };
    ipcMock.pushBranch
      .mockRejectedValueOnce(pushRefusal)
      .mockRejectedValueOnce(pushRefusal)
      .mockImplementationOnce(async () => { pushed = true; return "ok"; });
    const pr = { number: 8, title: "Add CSV export", url: "https://github.com/o/r/pull/8", isDraft: false, state: "open" };
    ipcMock.createPullRequest.mockRejectedValueOnce(prRefusal).mockResolvedValueOnce(pr);
    const onClose = vi.fn();
    renderComposer(onClose);
    await screen.findByDisplayValue("Add CSV export");
    const listen = vi.spyOn(window, "addEventListener");
    fireEvent.click(screen.getByRole("button", { name: "Open the pull request" }));
    // The push's own scan asks first.
    expect(await screen.findByText("This push adds what looks like your Anthropic API key in seed.js:9.")).toBeTruthy();
    expect(ipcMock.createPullRequest).not.toHaveBeenCalled();
    // The guard takes Escape in an effect that can land after it paints; an
    // Escape pressed before that goes to the composer and is lost (#1076).
    await waitFor(() => expect(listen).toHaveBeenCalledWith("keydown", expect.any(Function)));
    listen.mockRestore();
    // Escape closes only the guard, never the composer underneath.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(/your Anthropic API key/)).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open the pull request" }));
    fireEvent.click(await screen.findByRole("button", { name: "Push regardless" }));
    // The push went through on its fingerprint; the PR's scan asks on its own.
    expect(await screen.findByText("This pull request adds what looks like your Anthropic API key in seed.js:9.")).toBeTruthy();
    expect(ipcMock.pushBranch).toHaveBeenLastCalledWith("/w", "fp-push");
    expect(ipcMock.createPullRequest).toHaveBeenLastCalledWith("/w", "main", "Add CSV export", "Closes #42\n\n## Summary\nExports.", false);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open it regardless" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(ipcMock.pushBranch).toHaveBeenCalledTimes(3);
    expect(ipcMock.createPullRequest).toHaveBeenLastCalledWith("/w", "main", "Add CSV export", "Closes #42\n\n## Summary\nExports.", false, "fp-pr");
  });

  it("shows a create failure inline and stays open", async () => {
    ready();
    ipcMock.createPullRequest.mockRejectedValue("other: gh pr create failed: a pull request already exists\nhttps://git.example.test/pull/7\nhint: one\nhint: see the open one");
    const onClose = vi.fn();
    renderComposer(onClose);
    await screen.findByDisplayValue("Add CSV export");
    fireEvent.click(screen.getByRole("button", { name: "Open the pull request" }));
    expect((await screen.findByRole("alert")).textContent).toBe("gh pr create failed: a pull request already exists\nhttps://git.example.test/pull/7\nhint: one");
    fireEvent.click(screen.getByRole("button", { name: "Whole message" }));
    expect(screen.getByRole("alert")).toHaveTextContent("hint: see the open one");
    expect(onClose).not.toHaveBeenCalled();
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
  });

  it("re-drafts against a new base, upstream included", async () => {
    ready();
    ipcMock.listBranches.mockResolvedValue({
      local: ["main", "feat/csv"],
      remote: ["origin/main", "upstream/main"],
      repoDefault: "main",
    });
    renderComposer();
    await screen.findByText(/Drafted by/);
    fireEvent.click(screen.getByRole("button", { name: "main" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "upstream/main" }));
    await waitFor(() => expect(ipcMock.aiComplete).toHaveBeenCalledTimes(2));
    expect(ipcMock.prDraftContext).toHaveBeenLastCalledWith("/w", "upstream/main");
  });

  it("a stacked mission proposes its prerequisite's branch, says why, and can go back (#1767)", async () => {
    ready();
    ipcMock.listBranches.mockResolvedValue({ local: ["main", "auth-flow", "feat/csv"], remote: ["origin/main"], repoDefault: "main" });
    ipcMock.getStack.mockResolvedValue({
      on: { workspace: "auth", workspaceId: "ws-0", branch: "auth-flow" },
      landed: false,
      startedFrom: "auth-flow",
      ownBase: "main",
    });
    ipcMock.createPullRequest.mockResolvedValue({ number: 9, title: "t", url: "u", isDraft: false, state: "open" });
    renderComposer();
    await screen.findByText(/Drafted by/);
    expect(ipcMock.getStack).toHaveBeenCalledWith("ws-1");
    expect(ipcMock.prDraftContext).toHaveBeenCalledWith("/w", "auth-flow");
    expect(screen.getByText("auth isn't merged yet, so this PR stacks on its branch.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open it against main instead" }));
    await waitFor(() => expect(ipcMock.prDraftContext).toHaveBeenLastCalledWith("/w", "main"));
    expect(screen.queryByText(/stacks on its branch/)).toBeNull();
    await screen.findByText(/Drafted by/);
    fireEvent.click(screen.getByRole("button", { name: "Open the pull request" }));
    await waitFor(() => expect(ipcMock.createPullRequest).toHaveBeenCalled());
    expect(ipcMock.createPullRequest.mock.calls[0][1]).toBe("main");
  });

  it("a mission that isn't stacked keeps its own base and says nothing", async () => {
    ready();
    ipcMock.getStack.mockResolvedValue({ on: null, landed: true, startedFrom: "auth-flow", ownBase: "main" });
    renderComposer();
    await screen.findByText(/Drafted by/);
    expect(ipcMock.prDraftContext).toHaveBeenCalledWith("/w", "main");
    expect(document.querySelector('[data-tour="pr-composer-stacked"]')).toBeNull();
  });

  it("a new base keeps the human's edits and only re-checks the diff", async () => {
    ready();
    renderComposer();
    await screen.findByText(/Drafted by/);
    const body = screen.getByLabelText("Pull request description") as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: "my words" } });
    fireEvent.click(screen.getByRole("button", { name: "main" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "origin/main" }));
    expect(await screen.findByText(/Your edits are kept/)).toBeTruthy();
    expect(ipcMock.prDraftContext).toHaveBeenLastCalledWith("/w", "origin/main");
    expect(ipcMock.aiComplete).toHaveBeenCalledTimes(1);
    expect(body.value).toBe("my words");
  });

  it("no changes against the base → the create button stays disabled", async () => {
    ready();
    ipcMock.prDraftContext.mockResolvedValue({ branch: "feat/csv", diff: "", commits: [], template: null });
    renderComposer();
    expect(await screen.findByText(/no changes against main/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open the pull request" })).toHaveAttribute("aria-disabled", "true");
    expect(ipcMock.aiComplete).not.toHaveBeenCalled();
  });

  it("Escape closes", async () => {
    ipcMock.githubShipReadiness.mockResolvedValue({ githubRemote: false, ghAuthenticated: false });
    const onClose = vi.fn();
    renderComposer(onClose);
    await screen.findByText(/no GitHub remote/);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("PrComposer — never from the default branch", () => {
  it("refuses on the default branch and pushes nothing", async () => {
    ready();
    ipcMock.getGitStatus.mockResolvedValue({ ...status({ ahead: 3 }), branch: "main" });
    ipcMock.listBranches.mockResolvedValue({ local: ["main"], remote: ["origin/main"], repoDefault: "main" });
    renderComposer();
    expect(await screen.findByText(/open from a feature branch/)).toBeInTheDocument();
    expect(ipcMock.prDraftContext).not.toHaveBeenCalled();
    expect(ipcMock.pushBranch).not.toHaveBeenCalled();
    expect(ipcMock.createPullRequest).not.toHaveBeenCalled();
  });
});
