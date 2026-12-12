/**
 * #1164 — Talk: "Remember this" on a user turn. The sheet drafts one rule
 * from that exchange, lets the user edit it and choose where it goes (this
 * workspace's CLAUDE.local.md by default, or the project's CLAUDE.md),
 * appends it, offers Undo for 12 s and refreshes the Companion's "follows".
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

const toasts: Array<{ title: string; body?: string; timeout?: number; action?: { label: string; onClick: () => void } }> = [];
vi.mock("../Toasts", () => ({
  pushToast: (t: (typeof toasts)[number]) => toasts.push(t),
}));

const THREAD = { id: "t1", workspaceId: "ws-1", title: "Parser", createdAt: "2026-11-20T09:00:00Z", updatedAt: "2026-11-20T09:00:00Z" };

function row(id: number, role: "user" | "assistant", content: string, model: string | null = null) {
  return { id, workspaceId: "ws-1", role, content, model, inputTokens: null, outputTokens: null, costUsd: null, createdAt: `2026-11-20T10:00:0${id}Z` };
}
const ROWS = [
  row(1, "user", "Always use pnpm here."),
  row(2, "assistant", "Got it, pnpm.", "claude-opus-5-5"),
  row(3, "user", "Make it stream"),
  row(4, "assistant", "Streaming now.", "claude-opus-5-5"),
];

vi.mock("../../lib/ipc", () => ({
  ipc: {
    listChatThreads: vi.fn(),
    createChatThread: vi.fn(),
    listChatMessages: vi.fn(),
    listTalkCheckpoints: vi.fn(),
    draftInstructionRule: vi.fn(),
    appendInstruction: vi.fn(),
    undoAppendInstruction: vi.fn(),
  },
}));

const { ipc } = await import("../../lib/ipc");
const { useChatStore } = await import("../../stores/chatStore");
const { useInstructionsStore } = await import("../../stores/instructionsStore");
const { ChatCanvas } = await import("./ChatCanvas");

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

async function openOnFirstTurn() {
  render(<ChatCanvas workspaceId="ws-1" workspacePath="/repo" />);
  await flush();
  fireEvent.click(screen.getAllByRole("button", { name: "Remember this" })[0]);
  await flush();
}

beforeEach(() => {
  toasts.length = 0;
  vi.clearAllMocks();
  vi.mocked(ipc.listChatThreads).mockResolvedValue([THREAD]);
  vi.mocked(ipc.listChatMessages).mockResolvedValue(ROWS);
  vi.mocked(ipc.listTalkCheckpoints).mockResolvedValue({ turns: [], skipped: [], canUndo: false });
  vi.mocked(ipc.draftInstructionRule).mockResolvedValue({ text: "Use pnpm, never npm.", model: "claude-haiku-5-5", costUsd: 0.0004 });
  vi.mocked(ipc.appendInstruction).mockResolvedValue({ path: "/repo/CLAUDE.local.md", previous: null, written: "## Remembered in Talk\n\n- Use pnpm, never npm.\n" });
  vi.mocked(ipc.undoAppendInstruction).mockResolvedValue(undefined);
  useInstructionsStore.setState({ revByWs: {} });
  useChatStore.setState({
    messagesByWs: {},
    threadsByWs: {},
    activeThreadByWs: {},
    streamingByWs: {},
    streamingThreadsByWs: {},
    composerSeedByWs: {},
  });
});

describe("Talk: Remember this (#1164)", () => {
  it("is on every turn you sent, with its tooltip and tour id", async () => {
    render(<ChatCanvas workspaceId="ws-1" workspacePath="/repo" />);
    await flush();
    const buttons = screen.getAllByRole("button", { name: "Remember this" });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute("title", "Remember this");
    expect(buttons[0]).toHaveAttribute("data-tour", "talk-turn-remember");
  });

  it("drafts the rule from that exchange on the conversation's provider, then writes the edited rule to CLAUDE.local.md by default", async () => {
    await openOnFirstTurn();
    expect(ipc.draftInstructionRule).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: "t1", workspaceId: "ws-1", model: "claude-opus-5-5" }),
    );
    const prompt = vi.mocked(ipc.draftInstructionRule).mock.calls[0][0].prompt;
    expect(prompt).toContain("Always use pnpm here.");
    expect(prompt).not.toContain("Make it stream");
    const field = screen.getByLabelText("The rule") as HTMLInputElement;
    expect(field.value).toBe("Use pnpm, never npm.");
    expect(screen.getByText(/Drafted by claude-haiku-5-5 · \$0\.0004/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "A rule Talk keeps from now on" })).toHaveClass("font-serif");
    expect(screen.getByRole("radio", { name: /This workspace only \(CLAUDE\.local\.md\)/ })).toHaveAttribute("aria-checked", "true");

    fireEvent.change(field, { target: { value: "Use pnpm, never npm or yarn." } });
    fireEvent.click(screen.getByRole("button", { name: "Remember it" }));
    await flush();
    expect(ipc.appendInstruction).toHaveBeenCalledWith("/repo", "local", "Use pnpm, never npm or yarn.");
    expect(screen.queryByLabelText("The rule")).not.toBeInTheDocument();
    expect(useInstructionsStore.getState().revByWs["ws-1"]).toBe(1);
    const toast = toasts.at(-1)!;
    expect(toast.title).toBe("Remembered in CLAUDE.local.md.");
    expect(toast.timeout).toBe(12000);
    expect(toast.action?.label).toBe("Undo");
  });

  it("writes to the project's CLAUDE.md when chosen, and Undo restores the previous content", async () => {
    vi.mocked(ipc.appendInstruction).mockResolvedValue({ path: "/repo/CLAUDE.md", previous: "# Rules\n", written: "# Rules\n\n## Remembered in Talk\n\n- Use pnpm, never npm.\n" });
    await openOnFirstTurn();
    fireEvent.click(screen.getByRole("radio", { name: /The project \(CLAUDE\.md\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remember it" }));
    await flush();
    expect(ipc.appendInstruction).toHaveBeenCalledWith("/repo", "project", "Use pnpm, never npm.");
    const toast = toasts.at(-1)!;
    expect(toast.title).toBe("Remembered in CLAUDE.md.");

    toast.action!.onClick();
    await flush();
    expect(ipc.undoAppendInstruction).toHaveBeenCalledWith(
      "/repo",
      "project",
      "# Rules\n",
      "# Rules\n\n## Remembered in Talk\n\n- Use pnpm, never npm.\n",
    );
    expect(toasts.at(-1)!.title).toBe("The rule is out of CLAUDE.md.");
    expect(useInstructionsStore.getState().revByWs["ws-1"]).toBe(2);
  });

  it("keeps the sheet open with the reason when the write is refused", async () => {
    vi.mocked(ipc.appendInstruction).mockRejectedValue("other: Git ignores CLAUDE.md in this workspace, so a rule there would stay on this Mac.");
    await openOnFirstTurn();
    fireEvent.click(screen.getByRole("radio", { name: /The project \(CLAUDE\.md\)/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remember it" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("Git ignores CLAUDE.md in this workspace");
    expect(screen.getByLabelText("The rule")).toBeInTheDocument();
    expect(useInstructionsStore.getState().revByWs["ws-1"]).toBeUndefined();
  });

  it("shows the draft is on its way, with Remember it off, until the draft lands", async () => {
    let land!: (v: { text: string; model: string; costUsd: number }) => void;
    vi.mocked(ipc.draftInstructionRule).mockReturnValue(new Promise((resolve) => (land = resolve)));
    await openOnFirstTurn();
    const field = screen.getByLabelText("The rule") as HTMLInputElement;
    expect(field).toHaveAttribute("placeholder", "Drafting a rule from this exchange…");
    expect(field.value).toBe("");
    expect(screen.getByRole("button", { name: "Remember it" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText(/Drafted by/)).not.toBeInTheDocument();

    await act(async () => land({ text: "Use pnpm, never npm.", model: "claude-haiku-5-5", costUsd: 0.0004 }));
    await flush();
    expect(field.value).toBe("Use pnpm, never npm.");
    expect(field).toHaveAttribute("placeholder", "Write one rule, in a sentence");
    expect(screen.getByRole("button", { name: "Remember it" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("closes on Escape without writing anything", async () => {
    await openOnFirstTurn();
    const field = screen.getByLabelText("The rule");
    fireEvent.change(field, { target: { value: "Use pnpm, never npm or yarn." } });
    fireEvent.keyDown(field, { key: "Escape" });
    await flush();
    expect(screen.queryByLabelText("The rule")).not.toBeInTheDocument();
    expect(ipc.appendInstruction).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(0);
  });

  it("says so when Undo is refused, and leaves the Companion as it is", async () => {
    vi.mocked(ipc.undoAppendInstruction).mockRejectedValue("other: CLAUDE.local.md changed since the rule was added, so it was left as it is.");
    await openOnFirstTurn();
    fireEvent.click(screen.getByRole("button", { name: "Remember it" }));
    await flush();
    expect(useInstructionsStore.getState().revByWs["ws-1"]).toBe(1);

    toasts.at(-1)!.action!.onClick();
    await flush();
    expect(ipc.undoAppendInstruction).toHaveBeenCalledWith("/repo", "local", null, "## Remembered in Talk\n\n- Use pnpm, never npm.\n");
    const toast = toasts.at(-1)!;
    expect(toast.title).toBe("Couldn't undo the rule.");
    expect(toast.body).toBe("CLAUDE.local.md changed since the rule was added, so it was left as it is.");
    expect(useInstructionsStore.getState().revByWs["ws-1"]).toBe(1);
  });

  it("lets you write the rule yourself when no draft comes, and never sends an empty one", async () => {
    vi.mocked(ipc.draftInstructionRule).mockResolvedValue(null);
    await openOnFirstTurn();
    expect(screen.getByText(/no fast model to draft with/)).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Remember it" });
    expect(save).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(save);
    await flush();
    expect(ipc.appendInstruction).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("The rule"), { target: { value: "Run the tests first." } });
    fireEvent.keyDown(screen.getByLabelText("The rule"), { key: "Enter" });
    await flush();
    expect(ipc.appendInstruction).toHaveBeenCalledWith("/repo", "local", "Run the tests first.");
  });
});
