import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatMessage } from "./types";

vi.mock("./ipc", () => ({
  ipc: { draftInstructionRule: vi.fn() },
}));

const { ipc } = await import("./ipc");
const { ruleRequest, cleanRule, requestRuleDraft, draftNote, draftFailureNote, targetFile, TARGETS } = await import(
  "./rememberRule"
);

const draft = vi.mocked(ipc.draftInstructionRule);

let nextId = 1;
function msg(role: ChatMessage["role"], content: string, model: string | null = null): ChatMessage {
  return { id: nextId++, role, content, model, inputTokens: null, outputTokens: null } as ChatMessage;
}

beforeEach(() => {
  draft.mockReset();
  nextId = 1;
});

describe("ruleRequest", () => {
  it("reads the chosen ask and only its own answer", () => {
    const first = msg("user", "Use pnpm here, not npm.");
    const answer = msg("assistant", "Understood: pnpm from now on.");
    const second = msg("user", "Now fix the build.");
    const later = msg("assistant", "Fixed.");
    const req = ruleRequest([first, answer, second, later], first.id)!;
    expect(req.prompt).toBe("The developer asked:\nUse pnpm here, not npm.\n\nThe assistant answered:\nUnderstood: pnpm from now on.");
    expect(req.prompt).not.toContain("Fixed.");
    expect(req.system).toContain("one imperative sentence");
  });

  it("is null for a turn with no answer yet, or no such turn", () => {
    const ask = msg("user", "Use pnpm.");
    expect(ruleRequest([ask], ask.id)).toBeNull();
    expect(ruleRequest([ask, msg("assistant", "ok")], 999)).toBeNull();
  });
});

describe("cleanRule", () => {
  it("keeps the first line, without a label, a list marker or quotes", () => {
    expect(cleanRule('Rule: "Run npm test before you commit."\nBecause…')).toBe("Run npm test before you commit.");
    expect(cleanRule("- Use pnpm, never npm")).toBe("Use pnpm, never npm");
    expect(cleanRule("**Never** push to main")).toBe("**Never** push to main");
    expect(cleanRule("  \n \"\" ")).toBeNull();
    expect(cleanRule("x".repeat(900))!.length).toBe(500);
  });
});

describe("requestRuleDraft", () => {
  const ask = () => {
    const a = msg("user", "Use pnpm.");
    return { messages: [a, msg("assistant", "Will do.", "claude-opus-5-5")], askId: a.id };
  };

  it("asks the conversation's own model's provider, for the thread, and cleans the reply", async () => {
    draft.mockResolvedValue({ text: "Use pnpm, never npm.", model: "claude-haiku-5-5", costUsd: 0.0004 });
    const { messages, askId } = ask();
    const out = await requestRuleDraft({ threadId: "t-1", workspaceId: "ws-1", model: "claude-opus-5-5", messages, askId });
    expect(out).toEqual({ rule: "Use pnpm, never npm.", model: "claude-haiku-5-5", costUsd: 0.0004 });
    expect(draft).toHaveBeenCalledWith(expect.objectContaining({ threadId: "t-1", workspaceId: "ws-1", model: "claude-opus-5-5" }));
  });

  it("says why when nothing usable came back", async () => {
    const { messages, askId } = ask();
    const args = { threadId: "t", workspaceId: "w", model: "m", messages, askId };
    draft.mockResolvedValue(null);
    expect(await requestRuleDraft(args)).toEqual({ failure: "no-fast-tier" });
    draft.mockRejectedValue({ kind: "BudgetExceeded", scope: "global", spent: 5, limit: 5 });
    expect(await requestRuleDraft(args)).toEqual({ failure: "budget" });
    draft.mockRejectedValue(new Error("boom"));
    expect(await requestRuleDraft(args)).toEqual({ failure: "failed" });
    draft.mockImplementation(() => new Promise(() => {}));
    expect(await requestRuleDraft(args, 5)).toEqual({ failure: "failed" });
    expect(await requestRuleDraft({ ...args, messages: [messages[0]] })).toEqual({ failure: "no-answer" });
  });
});

describe("copy", () => {
  it("names the model and the cost, never $0", () => {
    expect(draftNote("claude-haiku-5-5", 0.0004)).toBe("Drafted by claude-haiku-5-5 · $0.0004, on this conversation's receipt");
    expect(draftNote("local-model", 0)).toContain("unpriced");
    expect(draftFailureNote("no-fast-tier")).toContain("Settings › Models");
  });

  it("defaults to this workspace's CLAUDE.local.md, the project's CLAUDE.md second", () => {
    expect(TARGETS.map((t) => t.label)).toEqual(["This workspace only (CLAUDE.local.md)", "The project (CLAUDE.md)"]);
    expect([targetFile("local"), targetFile("project")]).toEqual(["CLAUDE.local.md", "CLAUDE.md"]);
  });

  it("says what each target does, and no more: the local file is ignored by git, the project file is only shared once committed", () => {
    const [local, project] = TARGETS;
    expect(local.help).toBe("Stays in this worktree. Octopush tells git to ignore it, so it never gets committed.");
    expect(project.help).toBe("Added to the project's CLAUDE.md in this worktree. Commit it to share it.");
    expect(project.help).not.toMatch(/teammate|every workspace/);
  });
});
