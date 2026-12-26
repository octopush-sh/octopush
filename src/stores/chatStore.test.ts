/**
 * Regression tests for chatStore.
 *
 * Architectural invariants under test:
 * 1. Every chat message has a stable, unique id supplied by the backend
 *    (DB rowid). The frontend never invents ids via Date.now().
 * 2. State is SCOPED PER WORKSPACE. Two workspaces never share messages,
 *    streaming flag, streamBuffer, or error.
 *
 * If any future change reintroduces Date.now() ids, strips messages on the
 * done event, or globalizes state, these tests fail loudly.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChatStreamEvent } from "../lib/types";
import type { MessageAddedEvent } from "./chatStore";

// ─── Mocks ────────────────────────────────────────────────────────────
type EventHandler = (ev: { payload: unknown }) => void;
const handlers: Record<string, EventHandler> = {};

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((eventName: string, handler: EventHandler) => {
    handlers[eventName] = handler;
    return Promise.resolve(() => {});
  }),
}));

vi.mock("../lib/ipc", () => ({
  ipc: {
    sendChatMessage: vi.fn().mockResolvedValue(undefined),
    truncateChatAfter: vi.fn().mockResolvedValue(undefined),
    listChatMessages: vi.fn().mockResolvedValue([]),
    cancelChat: vi.fn().mockResolvedValue(undefined),
    listRunningThreads: vi.fn().mockResolvedValue([]),
    listChatThreads: vi.fn().mockResolvedValue([]),
    createChatThread: vi.fn().mockResolvedValue({
      id: "t1", workspaceId: "ws-1", title: "New conversation",
      createdAt: "2026-05-17T09:00:00Z", updatedAt: "2026-05-17T09:00:00Z",
    }),
    renameChatThread: vi.fn().mockResolvedValue(undefined),
    deleteChatThread: vi.fn().mockResolvedValue(undefined),
    respondSubagentCap: vi.fn().mockResolvedValue(undefined),
    pendingSubagentCaps: vi.fn().mockResolvedValue([]),
  },
}));

const { useChatStore, EFFORT_MAX_TOKENS, EFFORT_REASONING } = await import("./chatStore");
const { ipc } = await import("../lib/ipc");

function emit(eventName: string, payload: unknown) {
  const h = handlers[eventName];
  if (!h) throw new Error(`No handler registered for ${eventName}`);
  h({ payload });
}

function resetStore() {
  useChatStore.setState({
    messagesByWs: {},
    streamingByWs: {},
    streamSinceByWs: {},
    streamBufferByWs: {},
    errorByWs: {},
    budgetCapByWs: {},
    liveToolsByWs: {},
    threadsByWs: {},
    activeThreadByWs: {},
    streamingThreadsByWs: {},
    skillNamesByWs: {},
    attachmentsByWs: {},
  });
}

function makeMsg(overrides: Partial<MessageAddedEvent>): MessageAddedEvent {
  return {
    workspaceId: "ws-1",
    id: 1,
    role: "user",
    content: "",
    model: null,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    createdAt: "2026-05-17T10:00:00Z",
    ...overrides,
  };
}

describe("chatStore — live `$`-direct process lifecycle", () => {
  beforeEach(() => resetStore());

  it("opens a live process on shell-live-start and closes it on shell-exit", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });

    emit("chat://shell-live-start", {
      workspaceId: "ws-1",
      threadId: "t1",
      callId: "shell-1",
      command: "npm run dev",
    });

    const live = useChatStore.getState().getLiveProcess("ws-1");
    expect(live).not.toBeNull();
    expect(live?.command).toBe("npm run dev");
    expect(live?.callId).toBe("shell-1");

    emit("chat://shell-exit", {
      threadId: "t1",
      callId: "shell-1",
      exitCode: 0,
      cwd: "/repo/packages/api",
      cwdLabel: "packages/api",
    });

    expect(useChatStore.getState().getLiveProcess("ws-1")).toBeNull();
    // The exit's backend-computed label updates the badge source.
    expect(useChatStore.getState().getShellCwd("ws-1")).toBe("packages/api");
  });

  it("surfaces a dangerous-command approval and retires it on resolve", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });

    emit("chat://approval-request", {
      workspaceId: "ws-1",
      threadId: "t1",
      callId: "call-1",
      command: "rm -rf build",
      reason: "recursive force delete (rm -rf)",
    });
    let pending = useChatStore.getState().getPendingApprovals("ws-1");
    expect(pending).toHaveLength(1);
    expect(pending[0].command).toBe("rm -rf build");
    expect(pending[0].reason).toContain("rm -rf");

    emit("chat://approval-resolved", { workspaceId: "ws-1", callId: "call-1" });
    expect(useChatStore.getState().getPendingApprovals("ws-1")).toHaveLength(0);
  });

  it("marks the secret guard's card, and only it (#819)", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });
    emit("chat://approval-request", {
      workspaceId: "ws-1", threadId: "t1", callId: "call-s",
      command: "git add -A && git commit -m x", reason: "possible secret · GitHub token in a.ts:3",
      secret: true, coversUncommitted: true,
    });
    emit("chat://approval-request", {
      workspaceId: "ws-1", threadId: "t1", callId: "call-d",
      command: "rm -rf x", reason: "rm -rf",
    });
    const [s, d] = useChatStore.getState().getPendingApprovals("ws-1");
    expect(s).toMatchObject({ secret: true, coversUncommitted: true });
    expect(s.nothingFound).toBeUndefined();
    expect(d.secret).toBeUndefined();
    emit("chat://approval-request", {
      workspaceId: "ws-1", threadId: "t1", callId: "call-u",
      command: "git fetch fork && git push", reason: "secret scan incomplete", secret: true, nothingFound: true,
    });
    expect(useChatStore.getState().getPendingApprovals("ws-1")[2]).toMatchObject({ secret: true, nothingFound: true });
    emit("chat://approval-resolved", { workspaceId: "ws-1", callId: "call-u" });
    emit("chat://approval-resolved", { workspaceId: "ws-1", callId: "call-s" });
    emit("chat://approval-resolved", { workspaceId: "ws-1", callId: "call-d" });
  });

  it("a `$` command the guard refuses asks, and Run regardless re-runs it with the fingerprint (#819)", async () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" }, shellSecretByWs: {} });
    const refusal = {
      kind: "SecretsFound", message: "possible secret", total: 1, partial: false, fingerprint: "fp-1",
      findings: [{ file: "a.ts", line: 3, rule: "github-token", kind: "GitHub token", yours: false }],
    };
    const run = vi.fn()
      .mockRejectedValueOnce(refusal)
      .mockResolvedValueOnce({ output: "", exitCode: 0, ok: true, cwd: "/r", cwdLabel: "", live: false });
    Object.assign(ipc, { runShellCommand: run, listShellHistory: vi.fn().mockResolvedValue([]) });

    // Held for the confirm, not run: the caller mustn't count it as sent.
    await expect(useChatStore.getState().runShell("ws-1", "/r", "git commit -m x")).resolves.toBe("held");
    const pending = useChatStore.getState().shellSecretByWs["ws-1"];
    expect(pending?.refusal.fingerprint).toBe("fp-1");
    expect(pending?.command).toBe("git commit -m x");
    expect(useChatStore.getState().getError("ws-1")).toBeNull();
    expect(run.mock.calls[0][0].allowFindings).toBeUndefined();

    await useChatStore.getState().resolveShellSecret("ws-1", true);
    expect(useChatStore.getState().shellSecretByWs["ws-1"]).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toMatchObject({ command: "git commit -m x", allowFindings: "fp-1" });
  });

  it("leaving a refused `$` command out runs nothing", async () => {
    useChatStore.setState({
      shellSecretByWs: { "ws-1": { workspacePath: "/r", command: "git push", refusal: { findings: [], total: 0, partial: true, fingerprint: "f" } } },
    });
    const run = vi.fn();
    Object.assign(ipc, { runShellCommand: run });
    await useChatStore.getState().resolveShellSecret("ws-1", false);
    expect(useChatStore.getState().shellSecretByWs["ws-1"]).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("surfaces approvals workspace-wide (not hidden by a thread switch)", () => {
    // A destructive-command prompt is a safety signal — it must stay visible
    // even if the user navigates to another thread while it's pending.
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t-other" } });
    emit("chat://approval-request", {
      workspaceId: "ws-1",
      threadId: "t1",
      callId: "call-1",
      command: "rm -rf x",
      reason: "rm -rf",
    });
    expect(useChatStore.getState().getPendingApprovals("ws-1")).toHaveLength(1);
  });

  it("stop() retires the active thread's pending approval, not other threads'", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });
    emit("chat://approval-request", {
      workspaceId: "ws-1", threadId: "t1", callId: "call-1",
      command: "rm -rf x", reason: "rm -rf",
    });
    // A pending approval on a DIFFERENT thread must survive Stop on the active one.
    emit("chat://approval-request", {
      workspaceId: "ws-1", threadId: "t2", callId: "call-2",
      command: "git push --force", reason: "force-push",
    });
    useChatStore.getState().stop("ws-1");
    const remaining = useChatStore.getState().getPendingApprovals("ws-1");
    expect(remaining.map((a) => a.callId)).toEqual(["call-2"]);
  });

  it("scopes the live process to its thread", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t-other" } });
    emit("chat://shell-live-start", {
      workspaceId: "ws-1",
      threadId: "t1",
      callId: "shell-1",
      command: "tail -f log",
    });
    // Active thread is t-other, so the t1 process isn't surfaced here.
    expect(useChatStore.getState().getLiveProcess("ws-1")).toBeNull();
  });
});

// ─── Tests ────────────────────────────────────────────────────────────
describe("chatStore — single workspace tool-card persistence", () => {
  beforeEach(() => resetStore());

  it("preserves tool messages through the full agentic loop sequence", async () => {
    const workspaceId = "ws-1";
    const workspacePath = "/tmp/octopus-test";

    await useChatStore.getState().send(workspaceId, workspacePath, "build me a thing");
    expect(useChatStore.getState().getStreaming(workspaceId)).toBe(true);
    expect(useChatStore.getState().getMessages(workspaceId)).toHaveLength(0);

    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "build me a thing" }));
    expect(useChatStore.getState().getMessages(workspaceId)).toHaveLength(1);
    expect(useChatStore.getState().getMessages(workspaceId)[0].role).toBe("user");

    const tools = [
      { toolName: "list_files", toolInput: { path: "." }, result: "a\nb\nc" },
      { toolName: "read_file", toolInput: { path: "a" }, result: "// file a" },
      { toolName: "write_file", toolInput: { path: "b", content: "(123 chars)" }, result: "wrote" },
    ];
    tools.forEach((tool, i) => {
      emit("chat://message-added", makeMsg({
        id: 2 + i,
        role: "tool",
        content: JSON.stringify(tool),
      }));
    });

    expect(useChatStore.getState().getMessages(workspaceId)).toHaveLength(4);

    emit("chat://stream", {
      workspaceId,
      delta: "Done. Built the thing.",
      done: false,
      inputTokens: null,
      outputTokens: null,
    } satisfies ChatStreamEvent);

    emit("chat://message-added", makeMsg({
      id: 5,
      role: "assistant",
      content: "Done. Built the thing.",
      model: "claude-sonnet-4-6",
      inputTokens: 1000,
      outputTokens: 200,
    }));

    emit("chat://stream", {
      workspaceId,
      delta: "",
      done: true,
      inputTokens: 1000,
      outputTokens: 200,
    } satisfies ChatStreamEvent);

    const afterDone = useChatStore.getState().getMessages(workspaceId);
    const roleCounts = afterDone.reduce<Record<string, number>>((acc, m) => {
      const r = String(m.role);
      acc[r] = (acc[r] ?? 0) + 1;
      return acc;
    }, {});

    expect(roleCounts).toEqual({ user: 1, tool: 3, assistant: 1 });
    expect(afterDone).toHaveLength(5);
    expect(useChatStore.getState().getStreaming(workspaceId)).toBe(false);
    expect(useChatStore.getState().getStreamBuffer(workspaceId)).toBe("");
  });

  it("uses unique backend-provided ids — no Date.now() collisions", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "hi" }));
    emit("chat://message-added", makeMsg({ id: 2, role: "tool", content: JSON.stringify({ toolName: "read_file", toolInput: {}, result: "" }) }));
    emit("chat://message-added", makeMsg({ id: 3, role: "assistant", content: "done" }));

    const ids = useChatStore.getState().getMessages("ws-1").map((m) => m.id);
    expect(ids).toEqual([1, 2, 3]);
    expect(new Set(ids).size).toBe(3);
  });

  it("React keys are unique across timeline", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "hi" }));
    emit("chat://message-added", makeMsg({ id: 2, role: "tool", content: JSON.stringify({ toolName: "read_file", toolInput: {}, result: "" }) }));
    emit("chat://message-added", makeMsg({ id: 3, role: "assistant", content: "done" }));

    const timeline = useChatStore.getState().getTimeline("ws-1");
    const keys = timeline.map((it) =>
      it.kind === "tool" || it.kind === "crew" || it.kind === "narration" ? `${it.kind}-${it.id}` : String(it.message.id),
    );
    const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
    expect(dupes, `Duplicate React keys: ${JSON.stringify(keys)}`).toEqual([]);
  });

  it("is idempotent under duplicate message-added events", () => {
    const ev = makeMsg({ id: 42, role: "user", content: "hi" });
    emit("chat://message-added", ev);
    emit("chat://message-added", ev);
    emit("chat://message-added", ev);

    expect(useChatStore.getState().getMessages("ws-1")).toHaveLength(1);
  });

  it("getTimeline parses tool messages into tool items", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "hi" }));
    emit("chat://message-added", makeMsg({
      id: 2,
      role: "tool",
      content: JSON.stringify({ toolName: "read_file", toolInput: { path: "x" }, result: "ok" }),
    }));
    emit("chat://message-added", makeMsg({ id: 3, role: "assistant", content: "done" }));

    const timeline = useChatStore.getState().getTimeline("ws-1");
    expect(timeline).toHaveLength(3);
    expect(timeline[0].kind).toBe("message");
    expect(timeline[1].kind).toBe("tool");
    expect(timeline[2].kind).toBe("message");
  });

  it("error message received via chat://message-added is stored in messagesByWs", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "hi" }));
    emit("chat://message-added", makeMsg({
      id: 2,
      role: "error",
      content: "401 unauthorized — API key not configured",
    }));

    const messages = useChatStore.getState().getMessages("ws-1");
    expect(messages).toHaveLength(2);
    const errMsg = messages.find((m) => (m.role as string) === "error");
    expect(errMsg).toBeDefined();
    expect(errMsg!.content).toContain("API key not configured");
  });

  it("getTimeline emits an error kind for role=error messages", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "go" }));
    emit("chat://message-added", makeMsg({
      id: 2,
      role: "error",
      content: "Network timeout",
    }));

    const timeline = useChatStore.getState().getTimeline("ws-1");
    expect(timeline).toHaveLength(2);
    expect(timeline[0].kind).toBe("message");
    expect(timeline[1].kind).toBe("error");
    if (timeline[1].kind === "error") {
      expect(timeline[1].message.content).toBe("Network timeout");
    }
  });
});

describe("chatStore — live tool cards (P2)", () => {
  beforeEach(() => resetStore());

  it("tool-start adds a live tool; tool-end marks it done with timing", () => {
    emit("chat://tool-start", {
      workspaceId: "ws-1",
      callId: "call_a",
      toolName: "run_command",
      toolInput: { command: "npm test" },
      startedAt: "2026-05-17T10:00:00Z",
    });

    let live = useChatStore.getState().getLiveTools("ws-1");
    expect(live).toHaveLength(1);
    expect(live[0].callId).toBe("call_a");
    expect(live[0].done).toBe(false);

    emit("chat://tool-end", {
      workspaceId: "ws-1",
      callId: "call_a",
      ok: true,
      durationMs: 1234,
    });

    live = useChatStore.getState().getLiveTools("ws-1");
    expect(live[0].done).toBe(true);
    expect(live[0].ok).toBe(true);
    expect(live[0].durationMs).toBe(1234);
  });

  it("a resolved tool row (message-added) retires its live card by callId", () => {
    emit("chat://tool-start", {
      workspaceId: "ws-1", callId: "call_b", toolName: "read_file",
      toolInput: { path: "a.ts" }, startedAt: "2026-05-17T10:00:00Z",
    });
    expect(useChatStore.getState().getLiveTools("ws-1")).toHaveLength(1);

    emit("chat://message-added", makeMsg({
      id: 7, role: "tool",
      content: JSON.stringify({ callId: "call_b", toolName: "read_file", toolInput: { path: "a.ts" }, result: "ok" }),
    }));

    // Live card gone; resolved row present.
    expect(useChatStore.getState().getLiveTools("ws-1")).toHaveLength(0);
    expect(useChatStore.getState().getMessages("ws-1")).toHaveLength(1);
  });

  it("live tools are scoped per workspace and cleared on done", () => {
    emit("chat://tool-start", {
      workspaceId: "ws-A", callId: "c1", toolName: "list_files",
      toolInput: { path: "." }, startedAt: "2026-05-17T10:00:00Z",
    });
    expect(useChatStore.getState().getLiveTools("ws-A")).toHaveLength(1);
    expect(useChatStore.getState().getLiveTools("ws-B")).toHaveLength(0);

    emit("chat://stream", { workspaceId: "ws-A", delta: "", done: true, inputTokens: null, outputTokens: null });
    expect(useChatStore.getState().getLiveTools("ws-A")).toHaveLength(0);
  });

  it("getLiveTools returns a stable empty reference for unknown workspaces", () => {
    const a = useChatStore.getState().getLiveTools("never");
    const b = useChatStore.getState().getLiveTools("never");
    expect(a).toBe(b);
  });
});

describe("chatStore — the director's retry notice", () => {
  beforeEach(() => {
    resetStore();
    useChatStore.setState({ turnNoticeByThread: {} });
  });

  const notice = (threadId: string, text: string, delaySecs: number) =>
    emit("chat://notice", { workspaceId: "ws-1", threadId, text, delaySecs });

  it("shows the notice for its thread until the wait is over", () => {
    vi.useFakeTimers();
    try {
      notice("t1", "Model overloaded — retrying in 8s (retry 1 of 5)", 8);
      expect(useChatStore.getState().turnNoticeByThread.t1?.text).toBe(
        "Model overloaded — retrying in 8s (retry 1 of 5)",
      );
      expect(useChatStore.getState().turnNoticeByThread.t2).toBeUndefined();
      vi.advanceTimersByTime(7_900);
      expect(useChatStore.getState().turnNoticeByThread.t1).toBeDefined();
      vi.advanceTimersByTime(200);
      expect(useChatStore.getState().turnNoticeByThread.t1).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an older notice's timer never clears a newer one", () => {
    vi.useFakeTimers();
    try {
      notice("t1", "Model overloaded — retrying in 2s (retry 1 of 5)", 2);
      notice("t1", "Model overloaded — retrying in 4s (retry 2 of 5)", 4);
      vi.advanceTimersByTime(2_500);
      expect(useChatStore.getState().turnNoticeByThread.t1?.text).toContain("retry 2 of 5");
    } finally {
      vi.useRealTimers();
    }
  });

  it("the turn moving on (a row, a delta, a tool, the end) clears it", () => {
    const moves: Array<[string, unknown]> = [
      ["chat://message-added", makeMsg({ threadId: "t1", id: 9, role: "assistant", content: "done" })],
      ["chat://stream", { workspaceId: "ws-1", threadId: "t1", delta: "", done: true, inputTokens: null, outputTokens: null }],
      ["chat://tool-start", { workspaceId: "ws-1", threadId: "t1", callId: "c", toolName: "read_file", toolInput: {}, startedAt: "" }],
    ];
    for (const [event, payload] of moves) {
      notice("t1", "Rate limit reached — retrying in 2s (retry 1 of 5)", 2);
      notice("t2", "Rate limit reached — retrying in 2s (retry 1 of 5)", 2);
      emit(event, payload);
      expect(useChatStore.getState().turnNoticeByThread.t1, event).toBeUndefined();
      expect(useChatStore.getState().turnNoticeByThread.t2, `${event} leaves other threads alone`).toBeDefined();
    }
  });
});

describe("chatStore — a tool call the director is still writing", () => {
  beforeEach(() => {
    resetStore();
    useChatStore.setState({ toolDraftByThread: {} });
  });

  const draft = (threadId: string, index: number, bytes: number, target: string | null, done = false) =>
    emit("chat://tool-draft", { workspaceId: "ws-1", threadId, index, toolName: "write_file", target, bytes, done });

  it("names the call as it grows, keeps when it began, and clears at its end", () => {
    draft("t1", 1, 0, null);
    const first = useChatStore.getState().toolDraftByThread.t1;
    expect(first).toMatchObject({ index: 1, toolName: "write_file", target: null, bytes: 0 });
    draft("t1", 1, 14_336, "docs/report.md");
    const grown = useChatStore.getState().toolDraftByThread.t1;
    expect(grown).toMatchObject({ target: "docs/report.md", bytes: 14_336 });
    expect(grown.since).toBe(first.since);
    expect(useChatStore.getState().toolDraftByThread.t2).toBeUndefined();

    // The end of an older call leaves the newer one shown.
    draft("t1", 2, 10, null);
    draft("t1", 1, 20_000, "docs/report.md", true);
    expect(useChatStore.getState().toolDraftByThread.t1?.index).toBe(2);
    draft("t1", 2, 40, null, true);
    expect(useChatStore.getState().toolDraftByThread.t1).toBeUndefined();
  });

  it("the turn moving on (a row, a delta, a tool, the end) clears it", () => {
    const moves: Array<[string, unknown]> = [
      ["chat://message-added", makeMsg({ threadId: "t1", id: 9, role: "assistant", content: "done" })],
      ["chat://stream", { workspaceId: "ws-1", threadId: "t1", delta: "", done: true, inputTokens: null, outputTokens: null }],
      ["chat://tool-start", { workspaceId: "ws-1", threadId: "t1", callId: "c", toolName: "write_file", toolInput: {}, startedAt: "" }],
    ];
    for (const [event, payload] of moves) {
      draft("t1", 1, 100, "a.md");
      draft("t2", 1, 100, "b.md");
      emit(event, payload);
      expect(useChatStore.getState().toolDraftByThread.t1, event).toBeUndefined();
      expect(useChatStore.getState().toolDraftByThread.t2, `${event} leaves other threads alone`).toBeDefined();
    }
  });
});

describe("chatStore — assistant_tool_use rendering", () => {
  beforeEach(() => resetStore());

  it("strips the [tool_calls: …] suffix and keeps the lead text", () => {
    emit("chat://message-added", makeMsg({
      id: 1, role: "assistant_tool_use",
      content: "Let me check the files.\n\n[tool_calls: [{\"toolName\":\"list_files\"}]]",
    }));

    const timeline = useChatStore.getState().getTimeline("ws-1");
    expect(timeline).toHaveLength(1);
    // The model's pre-tool text is narration — a quiet line, not a bubble.
    expect(timeline[0].kind).toBe("narration");
    if (timeline[0].kind === "narration") {
      expect(timeline[0].text).toBe("Let me check the files.");
    }
  });

  it("hides pure-bookkeeping assistant_tool_use rows (no lead text)", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "go" }));
    emit("chat://message-added", makeMsg({
      id: 2, role: "assistant_tool_use",
      content: "[tool_calls: [{\"toolName\":\"read_file\"}]]",
    }));

    const timeline = useChatStore.getState().getTimeline("ws-1");
    // Only the user message survives — the bookkeeping row is hidden.
    expect(timeline).toHaveLength(1);
    expect(timeline[0].kind).toBe("message");
  });
});

describe("chatStore — stop + effort (P3)", () => {
  beforeEach(() => {
    resetStore();
    useChatStore.setState({ effort: "standard" });
    vi.clearAllMocks();
  });

  it("stop() cancels the workspace's active thread", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });
    useChatStore.getState().stop("ws-1");
    expect(ipc.cancelChat).toHaveBeenCalledWith("t1");
  });

  it("send() pins no skill to the conversation — skills ride as /name tokens in the text", async () => {
    useChatStore.getState().setSkillNames("ws-1", ["write-tests"]);
    await useChatStore.getState().send("ws-1", "/tmp", "/write-tests for the parser");
    const req = (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(req.userMessage).toBe("/write-tests for the parser");
    expect("skill" in req).toBe(false);
    expect(useChatStore.getState().getSkillNames("ws-1")).toEqual(["write-tests"]);
  });

  it("send() passes pending attachments then clears them (P7)", async () => {
    useChatStore.getState().addAttachment("ws-1", { mediaType: "image/png", data: "QUJD", name: "a.png" });
    expect(useChatStore.getState().getAttachments("ws-1")).toHaveLength(1);
    await useChatStore.getState().send("ws-1", "/tmp", "look at this");
    expect(ipc.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [{ mediaType: "image/png", data: "QUJD" }] }),
    );
    expect(useChatStore.getState().getAttachments("ws-1")).toHaveLength(0);
  });

  it("send() with attachments: false leaves the staged attachments staged and reports delivery", async () => {
    useChatStore.getState().addAttachment("ws-1", { mediaType: "image/png", data: "QUJD", name: "a.png" });
    await expect(
      useChatStore.getState().send("ws-1", "/tmp", "review notes", undefined, { attachments: false }),
    ).resolves.toBe(true);
    const req = (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(req.attachments).toBeUndefined();
    expect(useChatStore.getState().getAttachments("ws-1")).toHaveLength(1);
  });

  it("send() reports dispatch long before the turn ends, once", async () => {
    let end!: () => void;
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise<void>((r) => { end = r; }));
    const onDispatched = vi.fn();
    let ended = false;
    const turn = useChatStore.getState().send("ws-1", "/tmp", "hi", undefined, { onDispatched }).then((ok) => { ended = true; return ok; });
    await vi.waitFor(() => expect(onDispatched).toHaveBeenCalledTimes(1));
    // The turn is running: marked as streaming, the IPC in flight, `send` still pending.
    expect(useChatStore.getState().streamingByWs["ws-1"]).toBe(true);
    expect(ipc.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(ended).toBe(false);
    end();
    await expect(turn).resolves.toBe(true);
    expect(onDispatched).toHaveBeenCalledTimes(1);
  });

  it("send() never reports dispatch for a pre-flight refusal", async () => {
    const { ensureThread } = useChatStore.getState();
    const onDispatched = vi.fn();
    useChatStore.setState({ ensureThread: async () => "" });
    try {
      await expect(useChatStore.getState().send("ws-1", "/tmp", "hi", undefined, { onDispatched })).resolves.toBe(false);
    } finally {
      useChatStore.setState({ ensureThread });
    }
    expect(onDispatched).not.toHaveBeenCalled();
  });

  it("send() resolves false when the turn fails to dispatch", async () => {
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce("boom");
    await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
  });

  it("send() resolves false at the budget cap", async () => {
    const { useBudgetsStore, BUDGET_CAP_MSG } = await import("./budgetsStore");
    useBudgetsStore.setState({
      budgets: [{ scopeType: "global", scopeId: "", period: "daily", limitUsd: 0.1, updatedAt: "" }],
      spend: { "global::daily": { costUsd: 0.12, tokens: 1 } },
      overrideActive: false,
    });
    try {
      await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
      expect(useChatStore.getState().getError("ws-1")).toBe(BUDGET_CAP_MSG);
      expect(ipc.sendChatMessage).not.toHaveBeenCalled();
    } finally {
      useBudgetsStore.setState({ budgets: [], spend: {} });
    }
  });

  it("send() resolves false when no thread can be started", async () => {
    const { ensureThread } = useChatStore.getState();
    useChatStore.setState({ ensureThread: async () => "" });
    try {
      await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
      expect(useChatStore.getState().getError("ws-1")).toBe("Could not start a conversation.");
    } finally {
      useChatStore.setState({ ensureThread });
    }
  });

  it("send() sends the preset's reasoning effort: Swift low, Standard none, Deep max", async () => {
    expect(EFFORT_REASONING).toEqual({ swift: "low", standard: null, deep: "max" });
    for (const [preset, effort] of [["swift", "low"], ["standard", undefined], ["deep", "max"]] as const) {
      vi.clearAllMocks();
      useChatStore.getState().setEffort(preset);
      await useChatStore.getState().send("ws-1", "/tmp", "hi");
      const req = (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Record<string, unknown>;
      // Standard sends no effort at all, so the model keeps its own default.
      expect(req.effort).toBe(effort);
      expect(req.maxTokens).toBe(EFFORT_MAX_TOKENS[preset]);
    }
  });

  it("send() uses the effort's max-tokens budget", async () => {
    useChatStore.getState().setEffort("deep");
    await useChatStore.getState().send("ws-1", "/tmp", "hi");
    expect(ipc.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: EFFORT_MAX_TOKENS.deep }),
    );

    vi.clearAllMocks();
    useChatStore.getState().setEffort("swift");
    await useChatStore.getState().send("ws-1", "/tmp", "hi");
    expect(ipc.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: EFFORT_MAX_TOKENS.swift }),
    );
  });
});

describe("chatStore — conversation threads (P5)", () => {
  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  it("loadHistory ensures a thread, sets it active, and loads its messages", async () => {
    (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    (ipc.listChatMessages as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    await useChatStore.getState().loadHistory("ws-1");
    // No threads existed → one was created and made active.
    expect(ipc.createChatThread).toHaveBeenCalledWith("ws-1", "New conversation");
    expect(useChatStore.getState().getActiveThread("ws-1")).toBe("t1");
    expect(useChatStore.getState().getThreads("ws-1")).toHaveLength(1);
  });

  it("a send that lands while the canvas loads a new workspace uses the one conversation it makes (#1950)", async () => {
    let list!: (threads: never[]) => void;
    (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise((r) => (list = r)));
    const onRefused = vi.fn();
    const canvas = useChatStore.getState().loadHistory("ws-1");
    const sent = useChatStore.getState().send("ws-1", "/tmp", "a habit tracker", undefined, { onRefused });
    list([]);
    await Promise.all([canvas, sent]);
    expect(ipc.createChatThread).toHaveBeenCalledTimes(1);
    expect(ipc.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: "t1", userMessage: "a habit tracker" }));
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("a send whose conversation can't be loaded gives its draft back, whichever load failed", async () => {
    for (const canvasFirst of [true, false]) {
      (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockRejectedValueOnce("other: database is locked");
      const canvas = canvasFirst ? useChatStore.getState().loadHistory("ws-1").catch(() => {}) : null;
      const onRefused = vi.fn();
      expect(await useChatStore.getState().send("ws-1", "/tmp", "a draft", undefined, { onRefused })).toBe(false);
      await canvas;
      expect(onRefused).toHaveBeenCalledTimes(1);
      expect(useChatStore.getState().errorByWs["ws-1"]).toBe("Could not start a conversation.");
    }
    expect(ipc.sendChatMessage).not.toHaveBeenCalled();
  });

  it("a `$` command whose conversation can't be loaded is refused, not lost, and runs nothing (#1950)", async () => {
    (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockRejectedValueOnce("other: database is locked");
    const run = vi.fn();
    Object.assign(ipc, { runShellCommand: run });
    await expect(useChatStore.getState().runShell("ws-1", "/r", "git status")).resolves.toBe("refused");
    expect(useChatStore.getState().errorByWs["ws-1"]).toBe("Could not start a conversation.");
    expect(run).not.toHaveBeenCalled();
  });

  it("newThread prepends, activates, and clears the view", async () => {
    useChatStore.setState({
      messagesByWs: { "ws-1": [{ id: 9 } as never] },
      threadsByWs: { "ws-1": [{ id: "old", workspaceId: "ws-1", title: "Old", createdAt: "", updatedAt: "" }] },
      activeThreadByWs: { "ws-1": "old" },
    });
    await useChatStore.getState().newThread("ws-1");
    expect(useChatStore.getState().getActiveThread("ws-1")).toBe("t1");
    expect(useChatStore.getState().getThreads("ws-1")[0].id).toBe("t1");
    expect(useChatStore.getState().getMessages("ws-1")).toHaveLength(0);
  });

  it("events for a non-active thread are ignored (filtered by threadId)", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "active" } });
    // An event for a DIFFERENT thread must not append to the shown view.
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "bg", threadId: "other" }));
    expect(useChatStore.getState().getMessages("ws-1")).toHaveLength(0);
    // An event for the active thread applies.
    emit("chat://message-added", makeMsg({ id: 2, role: "user", content: "fg", threadId: "active" }));
    expect(useChatStore.getState().getMessages("ws-1")).toHaveLength(1);
  });

  it("deleteThread falls back to the remaining thread when the active one is removed", async () => {
    useChatStore.setState({
      threadsByWs: {
        "ws-1": [
          { id: "a", workspaceId: "ws-1", title: "A", createdAt: "", updatedAt: "" },
          { id: "b", workspaceId: "ws-1", title: "B", createdAt: "", updatedAt: "" },
        ],
      },
      activeThreadByWs: { "ws-1": "a" },
    });
    (ipc.listChatMessages as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    await useChatStore.getState().deleteThread("ws-1", "a");
    expect(ipc.deleteChatThread).toHaveBeenCalledWith("a");
    expect(useChatStore.getState().getThreads("ws-1").map((t) => t.id)).toEqual(["b"]);
    expect(useChatStore.getState().getActiveThread("ws-1")).toBe("b");
  });
});

describe("chatStore — workspace isolation", () => {
  beforeEach(() => resetStore());

  it("messages are scoped per workspace", () => {
    emit("chat://message-added", makeMsg({ workspaceId: "ws-A", id: 1, role: "user", content: "hello from A" }));
    emit("chat://message-added", makeMsg({ workspaceId: "ws-B", id: 2, role: "user", content: "hello from B" }));

    expect(useChatStore.getState().getMessages("ws-A")).toHaveLength(1);
    expect(useChatStore.getState().getMessages("ws-A")[0].content).toBe("hello from A");
    expect(useChatStore.getState().getMessages("ws-B")).toHaveLength(1);
    expect(useChatStore.getState().getMessages("ws-B")[0].content).toBe("hello from B");
  });

  it("streaming flag is scoped per workspace (the reported bug)", async () => {
    await useChatStore.getState().send("ws-A", "/tmp/a", "do something");

    // ws-A is now streaming. ws-B must NOT be.
    expect(useChatStore.getState().getStreaming("ws-A")).toBe(true);
    expect(useChatStore.getState().getStreaming("ws-B")).toBe(false);
  });

  it("streamBuffer is scoped per workspace", () => {
    emit("chat://stream", {
      workspaceId: "ws-A",
      delta: "alpha text",
      done: false,
      inputTokens: null,
      outputTokens: null,
    });

    expect(useChatStore.getState().getStreamBuffer("ws-A")).toBe("alpha text");
    expect(useChatStore.getState().getStreamBuffer("ws-B")).toBe("");
  });

  it("done event only clears the streaming of the originating workspace", async () => {
    await useChatStore.getState().send("ws-A", "/tmp/a", "X");
    await useChatStore.getState().send("ws-B", "/tmp/b", "Y");
    expect(useChatStore.getState().getStreaming("ws-A")).toBe(true);
    expect(useChatStore.getState().getStreaming("ws-B")).toBe(true);

    emit("chat://stream", {
      workspaceId: "ws-A",
      delta: "",
      done: true,
      inputTokens: null,
      outputTokens: null,
    });

    expect(useChatStore.getState().getStreaming("ws-A")).toBe(false);
    expect(useChatStore.getState().getStreaming("ws-B")).toBe(true);
  });

  it("empty selectors return stable references (no infinite re-render trap)", () => {
    // Calling getMessages on an unknown workspace twice returns THE SAME array
    // reference, so a React component subscribing via useChatStore((s) => s.getMessages(...))
    // doesn't see a "change" when there's no data.
    const a1 = useChatStore.getState().getMessages("never-seen");
    const a2 = useChatStore.getState().getMessages("never-seen");
    expect(a1).toBe(a2);

    const t1 = useChatStore.getState().getTimeline("never-seen");
    const t2 = useChatStore.getState().getTimeline("never-seen");
    expect(t1).toBe(t2);

    expect(useChatStore.getState().getStreaming("never-seen")).toBe(false);
    expect(useChatStore.getState().getStreamBuffer("never-seen")).toBe("");
    expect(useChatStore.getState().getError("never-seen")).toBeNull();
  });
});

describe("chatStore — message actions (regenerate / edit-and-resend)", () => {
  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
    useChatStore.setState({
      activeThreadByWs: { "ws-1": "t1" },
      messagesByWs: {
        "ws-1": [
          { id: 1, workspaceId: "ws-1", role: "user", content: "first",
            model: null, inputTokens: null, outputTokens: null, costUsd: null,
            createdAt: "2026-06-20T10:00:00Z" },
          { id: 2, workspaceId: "ws-1", role: "assistant", content: "answer",
            model: "claude-sonnet-4-6", inputTokens: null, outputTokens: null, costUsd: null,
            createdAt: "2026-06-20T10:00:01Z" },
        ],
      },
    });
  });

  it("regenerate truncates from the assistant turn and re-runs without a new user row", async () => {
    await useChatStore.getState().regenerate("ws-1", "/tmp", 2);

    expect(ipc.truncateChatAfter).toHaveBeenCalledWith("t1", 2);
    // The assistant turn is dropped locally, the prompting user message stays.
    const msgs = useChatStore.getState().getMessages("ws-1");
    expect(msgs.map((m) => m.id)).toEqual([1]);
    // Re-dispatched with regenerate:true (no new user message inserted).
    expect(ipc.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ regenerate: true, userMessage: "" }),
    );
  });

  it("regenerate truncates from the turn's first tool row, not the assistant text", async () => {
    // A turn with tool calls: user(1) → tool(2) → assistant(3). Regenerating the
    // assistant must drop the tool row too, or stale tool context leaks back in.
    useChatStore.setState({
      activeThreadByWs: { "ws-1": "t1" },
      messagesByWs: {
        "ws-1": [
          { id: 1, workspaceId: "ws-1", role: "user", content: "go",
            model: null, inputTokens: null, outputTokens: null, costUsd: null,
            createdAt: "2026-06-20T10:00:00Z" },
          { id: 2, workspaceId: "ws-1", role: "tool", content: "{}",
            model: null, inputTokens: null, outputTokens: null, costUsd: null,
            createdAt: "2026-06-20T10:00:01Z" },
          { id: 3, workspaceId: "ws-1", role: "assistant", content: "done",
            model: "claude-sonnet-4-6", inputTokens: null, outputTokens: null, costUsd: null,
            createdAt: "2026-06-20T10:00:02Z" },
        ],
      },
    });

    await useChatStore.getState().regenerate("ws-1", "/tmp", 3);

    // Truncates from the tool row (first row of the turn), keeping only the user.
    expect(ipc.truncateChatAfter).toHaveBeenCalledWith("t1", 2);
    expect(useChatStore.getState().getMessages("ws-1").map((m) => m.id)).toEqual([1]);
  });

  it("does not mutate the local store if the truncate IPC fails", async () => {
    (ipc.truncateChatAfter as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("locked"));
    await useChatStore.getState().regenerate("ws-1", "/tmp", 2);
    // Messages are untouched (no optimistic removal) and the turn isn't dispatched.
    expect(useChatStore.getState().getMessages("ws-1").map((m) => m.id)).toEqual([1, 2]);
    expect(ipc.sendChatMessage).not.toHaveBeenCalled();
  });

  it("editAndResend truncates from the user message and resends the new text", async () => {
    await useChatStore.getState().editAndResend("ws-1", "/tmp", 1, "edited prompt");

    expect(ipc.truncateChatAfter).toHaveBeenCalledWith("t1", 1);
    expect(ipc.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "edited prompt" }),
    );
  });

  it("marks where the running turn starts: the highest id on screen, read after a truncate", async () => {
    // A plain send: every row on screen predates the turn.
    await useChatStore.getState().runTurn("ws-1", "/tmp", "t1", { userMessage: "next" });
    expect(useChatStore.getState().streamSinceByWs["ws-1"]).toBe(2);
    // An edit cuts from the user row first, so the rows it removed don't
    // count: what's left on screen is the previous turns'.
    useChatStore.setState({ streamingByWs: { "ws-1": false } });
    await useChatStore.getState().editAndResend("ws-1", "/tmp", 2, "edited");
    expect(useChatStore.getState().streamSinceByWs["ws-1"]).toBe(1);
  });

  it("marks where a `$` command's turn starts too", async () => {
    let release: (v: unknown) => void = () => {};
    const run = vi.fn().mockReturnValue(new Promise((r) => { release = r; }));
    Object.assign(ipc, { runShellCommand: run, listShellHistory: vi.fn().mockResolvedValue([]) });
    const pending = useChatStore.getState().runShell("ws-1", "/r", "git status");
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    expect(useChatStore.getState().streamSinceByWs["ws-1"]).toBe(2);
    release({ output: "", exitCode: 0, ok: true, cwd: "/r", cwdLabel: "", live: false });
    await expect(pending).resolves.toBe("ran");
  });

  it("editAndResend is a no-op for blank content", async () => {
    await useChatStore.getState().editAndResend("ws-1", "/tmp", 1, "   ");
    expect(ipc.truncateChatAfter).not.toHaveBeenCalled();
    expect(ipc.sendChatMessage).not.toHaveBeenCalled();
  });
});

describe("chatStore — failed turn surfaces exactly one error", () => {
  const PROVIDER_ERR =
    'OpenAI-compat API error 402 Payment Required: {"error":{"message":"Insufficient Balance"}}';

  function mkRow(id: number, role: string, content: string) {
    return {
      id, role, content,
      model: null, inputTokens: null, outputTokens: null, costUsd: null,
      createdAt: "2026-07-20T10:00:00Z",
    };
  }

  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
    (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "t1", workspaceId: "ws-1", title: "New conversation",
        createdAt: "2026-07-20T09:00:00Z", updatedAt: "2026-07-20T09:00:00Z" },
    ]);
  });

  it("suppresses the transient banner when the backend persisted the same error row", async () => {
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(PROVIDER_ERR);
    // The post-failure resync returns the persisted error as the last row —
    // rendering the banner too would show the same card twice.
    (ipc.listChatMessages as ReturnType<typeof vi.fn>).mockResolvedValue([
      mkRow(1, "user", "hola"),
      mkRow(2, "error", PROVIDER_ERR),
    ]);

    await useChatStore.getState().send("ws-1", "/tmp", "hola");

    expect(useChatStore.getState().getError("ws-1")).toBeNull();
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    // The persisted row is what carries the error into the conversation.
    const roles = useChatStore.getState().getMessages("ws-1").map((m) => m.role);
    expect(roles).toEqual(["user", "error"]);
  });

  it("keeps the banner when the failure was never persisted", async () => {
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce("db locked");
    (ipc.listChatMessages as ReturnType<typeof vi.fn>).mockResolvedValue([
      mkRow(1, "user", "hola"),
    ]);

    await useChatStore.getState().send("ws-1", "/tmp", "hola");

    expect(useChatStore.getState().getError("ws-1")).toBe("db locked");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("keeps the banner when the post-failure resync itself fails", async () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(PROVIDER_ERR);
    (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("db gone"));

    await useChatStore.getState().send("ws-1", "/tmp", "hola");

    expect(useChatStore.getState().getError("ws-1")).toBe(PROVIDER_ERR);
  });
});

// ─── Sub-agents: crew grouping + live journal ────────────────────────
// Same lazy import as the top of the file: a static import would hoist above
// the `handlers` map the listen mock writes into.
const { buildTimeline, appendAgentLog, AGENT_LOG_CAP } = await import("./chatStore");

describe("chatStore — sub-agents", () => {
  const agentRow = (id: number, callId: string, description: string, toolName = "Agent") =>
    makeMsg({
      id,
      role: "tool",
      content: JSON.stringify({
        callId,
        toolName,
        toolInput: { description, subagentType: "reviewer", promptChars: 120 },
        result: `report ${id}`,
        agent: { ok: true, finished: true, closedAtCap: false, blocked: false, model: "m", inputTokens: 10, outputTokens: 5, costUsd: 0.01, durationMs: 1200, toolCalls: 2 },
      }),
    });

  it("groups adjacent Agent/Task rows of one response into ONE crew item", () => {
    const msgs = [
      makeMsg({ id: 1, role: "user", content: "review it" }),
      agentRow(2, "c1", "correctness"),
      agentRow(3, "c2", "security", "Task"),
      agentRow(4, "c3", "tests"),
      makeMsg({ id: 5, role: "assistant", content: "synthesis" }),
    ].map((e) => ({ ...e }) as unknown as import("../lib/types").ChatMessage);
    const items = buildTimeline(msgs);
    expect(items.map((i) => i.kind)).toEqual(["message", "crew", "message"]);
    const crew = items[1];
    if (crew.kind !== "crew") throw new Error("expected crew");
    expect(crew.id).toBe(2);
    expect(crew.agents.map((a) => a.tool.callId)).toEqual(["c1", "c2", "c3"]);
    expect(crew.agents[1].tool.toolName).toBe("Task");
  });

  it("a non-agent tool row between fan-outs splits them into separate crews", () => {
    const msgs = [
      agentRow(1, "c1", "a"),
      makeMsg({ id: 2, role: "tool", content: JSON.stringify({ toolName: "read_file", toolInput: { path: "x" }, result: "" }) }),
      agentRow(3, "c2", "b"),
    ].map((e) => ({ ...e }) as unknown as import("../lib/types").ChatMessage);
    const items = buildTimeline(msgs);
    expect(items.map((i) => i.kind)).toEqual(["crew", "tool", "crew"]);
  });

  it("chat://agent-log appends under the call id, bounded by the cap", () => {
    emit("chat://agent-log", { workspaceId: "ws-1", threadId: "t", callId: "c1", entry: { kind: "text", text: "reading" } });
    emit("chat://agent-log", { workspaceId: "ws-1", threadId: "t", callId: "c1", entry: { kind: "tool", tool: "read_file", hint: "a.rs" } });
    emit("chat://agent-log", { workspaceId: "ws-1", threadId: "t", callId: "c2", entry: { kind: "text", text: "other" } });
    // Malformed entries are ignored, never stored.
    emit("chat://agent-log", { workspaceId: "ws-1", threadId: "t", callId: "c1", entry: { nope: true } });
    const s = useChatStore.getState();
    expect(s.getAgentLog("c1").map((e) => e.kind)).toEqual(["text", "tool"]);
    expect(s.getAgentLog("c2")).toHaveLength(1);
    expect(s.getAgentLog("missing")).toEqual([]);

    let logs: Record<string, import("../lib/ipc").LiveEntry[]> = {};
    for (let i = 0; i < AGENT_LOG_CAP + 25; i++) {
      logs = appendAgentLog(logs, "big", { kind: "text", text: String(i) });
    }
    expect(logs.big).toHaveLength(AGENT_LOG_CAP);
    expect(logs.big[0]).toEqual({ kind: "text", text: "25" });
  });

  it("focusCrewAgent is scoped per workspace and clears with null", () => {
    const s = useChatStore.getState();
    s.focusCrewAgent("ws-1", "c1");
    s.focusCrewAgent("ws-2", "c9");
    expect(useChatStore.getState().getCrewFocus("ws-1")).toBe("c1");
    expect(useChatStore.getState().getCrewFocus("ws-2")).toBe("c9");
    s.focusCrewAgent("ws-1", null);
    expect(useChatStore.getState().getCrewFocus("ws-1")).toBeNull();
    expect(useChatStore.getState().getCrewFocus("ws-2")).toBe("c9");
  });
});

describe("chatStore — sub-agent continuation", () => {
  beforeEach(() => resetStore());

  const agentRow = (id: number, callId: string, result: string, extra: Record<string, unknown> = {}) =>
    makeMsg({
      id,
      role: "tool",
      content: JSON.stringify({
        callId,
        toolName: "Agent",
        toolInput: { description: "Map the tests" },
        result,
        agent: { ok: false, closedAtCap: true, model: "haiku", inputTokens: 10, outputTokens: 2, costUsd: 0.01, durationMs: 5, toolCalls: 15, ...extra },
      }),
    });

  it("a tool-start on a call that already has a resolved row marks it continuing instead of opening a live card", () => {
    emit("chat://message-added", agentRow(1, "c1", "partial"));
    emit("chat://tool-start", { workspaceId: "ws-1", callId: "c1", toolName: "Agent", toolInput: {}, startedAt: "2026-01-01T00:00:00Z" });
    const s = useChatStore.getState();
    expect(s.continuingCalls.c1).toBe(true);
    expect(s.getLiveTools("ws-1")).toHaveLength(0);
  });

  it("message-updated replaces the row in place and clears the continuing mark", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "go" }));
    emit("chat://message-added", agentRow(2, "c1", "partial"));
    useChatStore.setState({ continuingCalls: { c1: true } });
    const updated = JSON.stringify({ callId: "c1", toolName: "Agent", toolInput: { description: "Map the tests" }, result: "complete", agent: { ok: true, continued: true, model: "haiku", inputTokens: 20, outputTokens: 4, costUsd: 0.02, durationMs: 9, toolCalls: 19 } });
    emit("chat://message-updated", { workspaceId: "ws-1", id: 2, content: updated });
    const s = useChatStore.getState();
    const msgs = s.getMessages("ws-1");
    expect(msgs).toHaveLength(2);
    expect(msgs[1].content).toBe(updated);
    expect(s.continuingCalls.c1).toBeUndefined();
    const crew = s.getTimeline("ws-1").find((it) => it.kind === "crew");
    expect(crew && crew.kind === "crew" ? crew.agents[0].tool.agent?.continued : null).toBe(true);
  });

  it("an update for a row this workspace does not hold changes nothing", () => {
    emit("chat://message-added", makeMsg({ id: 1, role: "user", content: "go" }));
    emit("chat://message-updated", { workspaceId: "ws-1", id: 99, content: "{}" });
    expect(useChatStore.getState().getMessages("ws-1")).toHaveLength(1);
  });
});

describe("chatStore — turn-limit cards", () => {
  beforeEach(() => resetStore());

  const capEvent = { workspaceId: "ws-1", threadId: "t1", callId: "c1", description: "Implement it", subagentType: "implementer", turnsUsed: 25 };

  it("surfaces a capped writing sub-agent and retires it on resolve", () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" } });
    emit("chat://subagent-cap", capEvent);
    emit("chat://subagent-cap", capEvent); // idempotent
    const caps = useChatStore.getState().getPendingCaps("ws-1");
    expect(caps).toHaveLength(1);
    expect(caps[0]).toMatchObject({ callId: "c1", description: "Implement it", subagentType: "implementer", turnsUsed: 25 });
    emit("chat://subagent-cap-resolved", { workspaceId: "ws-1", callId: "c1" });
    expect(useChatStore.getState().getPendingCaps("ws-1")).toHaveLength(0);
  });

  it("answering retires the card optimistically and sends the grant (or the accept)", async () => {
    emit("chat://subagent-cap", capEvent);
    useChatStore.getState().respondSubagentCap("ws-1", "c1", 50);
    expect(useChatStore.getState().getPendingCaps("ws-1")).toHaveLength(0);
    expect(ipc.respondSubagentCap).toHaveBeenCalledWith("c1", 50);
    emit("chat://subagent-cap", capEvent);
    useChatStore.getState().respondSubagentCap("ws-1", "c1", null);
    expect(ipc.respondSubagentCap).toHaveBeenLastCalledWith("c1", null);
  });
});

describe("chatStore — turn-limit cards survive a reload", () => {
  beforeEach(() => resetStore());

  it("re-reads the thread's waiting cards when the thread is selected", async () => {
    (ipc.pendingSubagentCaps as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { workspaceId: "ws-1", threadId: "t1", callId: "c9", description: "Implement it", subagentType: "implementer", turnsUsed: 50 },
    ]);
    await useChatStore.getState().selectThread("ws-1", "t1");
    await vi.waitFor(() => expect(useChatStore.getState().getPendingCaps("ws-1")).toHaveLength(1));
    expect(useChatStore.getState().getPendingCaps("ws-1")[0]).toMatchObject({ callId: "c9", turnsUsed: 50 });
    expect(ipc.pendingSubagentCaps).toHaveBeenCalledWith("t1");
  });

  it("deleting a thread drops its cards", async () => {
    emit("chat://subagent-cap", { workspaceId: "ws-1", threadId: "t1", callId: "c1", description: "x", subagentType: null, turnsUsed: 25 });
    emit("chat://subagent-cap", { workspaceId: "ws-1", threadId: "t2", callId: "c2", description: "y", subagentType: null, turnsUsed: 25 });
    useChatStore.setState({ threadsByWs: { "ws-1": [] }, activeThreadByWs: { "ws-1": "t2" } });
    await useChatStore.getState().deleteThread("ws-1", "t1");
    expect(useChatStore.getState().getPendingCaps("ws-1").map((c) => c.callId)).toEqual(["c2"]);
  });
});

describe("chatStore — one running turn per thread", () => {
  const mocked = (f: unknown) => f as ReturnType<typeof vi.fn>;
  const row = (id: number, content: string) => ({
    id, workspaceId: "ws-1", role: "user", content,
    model: null, inputTokens: null, outputTokens: null, costUsd: null,
    createdAt: "2026-11-26T10:00:00Z",
  });
  const done = (threadId: string) =>
    emit("chat://stream", { workspaceId: "ws-1", threadId, delta: "", done: true, inputTokens: null, outputTokens: null });
  const thread = (id: string) => ({
    id, workspaceId: "ws-1", title: id, createdAt: "2026-11-26T09:00:00Z", updatedAt: "2026-11-26T09:00:00Z",
  });

  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
    mocked(ipc.listChatMessages).mockResolvedValue([]);
    mocked(ipc.listRunningThreads).mockResolvedValue([]);
  });

  it("select_back_to_running_thread_shows_streaming", async () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "A" } });
    await useChatStore.getState().runTurn("ws-1", "/r", "A", { userMessage: "first" });
    // Open B (a new conversation) and send there while A still runs.
    await useChatStore.getState().newThread("ws-1");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "second" });
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);

    await useChatStore.getState().selectThread("ws-1", "A");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    useChatStore.getState().stop("ws-1");
    expect(ipc.cancelChat).toHaveBeenCalledWith("A");
  });

  it("done_for_one_thread_keeps_other_streaming", async () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "A" } });
    await useChatStore.getState().runTurn("ws-1", "/r", "A", { userMessage: "a" });
    await useChatStore.getState().runTurn("ws-1", "/r", "B", { userMessage: "b" });

    done("B");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    await useChatStore.getState().selectThread("ws-1", "B");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    await useChatStore.getState().selectThread("ws-1", "A");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    done("A");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("reload_rehydrates_running_threads", async () => {
    mocked(ipc.listChatThreads).mockResolvedValueOnce([thread("A"), thread("B")]);
    mocked(ipc.listRunningThreads).mockResolvedValueOnce(["A"]);
    await useChatStore.getState().loadHistory("ws-1");
    await vi.waitFor(() => expect(useChatStore.getState().getStreaming("ws-1")).toBe(true));
    expect(ipc.listRunningThreads).toHaveBeenCalledWith("ws-1");

    // An answer read before the turn ended can't mark it running again.
    let answer: (ids: string[]) => void = () => {};
    mocked(ipc.listRunningThreads).mockReturnValueOnce(new Promise((r) => { answer = r; }));
    await useChatStore.getState().selectThread("ws-1", "A");
    done("A");
    answer(["A"]);
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    expect(useChatStore.getState().streamingThreadsByWs["ws-1"]).toEqual([]);
  });

  it("stale_select_thread_result_is_dropped", async () => {
    let releaseB: (rows: unknown[]) => void = () => {};
    mocked(ipc.listChatMessages).mockImplementation((t: string) =>
      t === "B" ? new Promise((r) => { releaseB = r; }) : Promise.resolve([row(1, "from A")]),
    );
    useChatStore.setState({ activeThreadByWs: { "ws-1": "A" } });
    // A → B → A, B's read answering last.
    const toB = useChatStore.getState().selectThread("ws-1", "B");
    await useChatStore.getState().selectThread("ws-1", "A");
    releaseB([row(2, "from B")]);
    await toB;
    expect(useChatStore.getState().getActiveThread("ws-1")).toBe("A");
    expect(useChatStore.getState().getMessages("ws-1").map((m) => m.content)).toEqual(["from A"]);
  });

  it("continuation_marks_its_thread_running", async () => {
    // The crew row of call c1 sits in thread A, on screen.
    const crewRow = { ...row(3, JSON.stringify({ callId: "c1", toolName: "Agent" })), role: "tool" };
    useChatStore.setState({ activeThreadByWs: { "ws-1": "A" }, messagesByWs: { "ws-1": [crewRow as never] } });
    let finish: () => void = () => {};
    Object.assign(ipc, { continueSubagent: vi.fn().mockReturnValueOnce(new Promise<void>((r) => { finish = r; })) });
    const running = useChatStore.getState().continueSubagent("c1", "go on", null);
    // Running: Stop shows and the composer waits; Stop reaches thread A.
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    useChatStore.getState().stop("ws-1");
    expect(ipc.cancelChat).toHaveBeenCalledWith("A");
    expect(useChatStore.getState().stopRequestedByThread.A).toBe(true);
    done("A");
    finish();
    await running;
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);

    // Refused (a turn runs there, or nothing to continue): no `done` will
    // come, so the mark comes off with the error.
    Object.assign(ipc, { continueSubagent: vi.fn().mockRejectedValueOnce("This sub-agent is already being continued.") });
    await useChatStore.getState().continueSubagent("c1", null, null);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("refused_send_reports_the_refusal", async () => {
    useChatStore.setState({ activeThreadByWs: { "ws-1": "A" } });
    const onRefused = vi.fn();
    mocked(ipc.sendChatMessage).mockRejectedValueOnce("other: A turn is already running in this conversation.");
    expect(await useChatStore.getState().send("ws-1", "/r", "again", undefined, { onRefused })).toBe(false);
    expect(onRefused).toHaveBeenCalledTimes(1);
    // A turn that started and then failed saved its ask: nothing to give back.
    mocked(ipc.sendChatMessage).mockRejectedValueOnce("Anthropic API error 401");
    await useChatStore.getState().send("ws-1", "/r", "again", undefined, { onRefused });
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it("message_added_during_load_is_kept", async () => {
    let release: (rows: unknown[]) => void = () => {};
    mocked(ipc.listChatMessages).mockReturnValueOnce(new Promise((r) => { release = r; }));
    useChatStore.setState({ activeThreadByWs: { "ws-1": "A" } });
    const loading = useChatStore.getState().selectThread("ws-1", "A");
    // Saved after the read, but announced before it answered.
    emit("chat://message-added", makeMsg({ threadId: "A", id: 7, role: "assistant", content: "late" }));
    emit("chat://message-added", makeMsg({ threadId: "A", id: 6, role: "user", content: "ask" }));
    release([row(5, "earlier"), row(6, "ask")]);
    await loading;
    expect(useChatStore.getState().getMessages("ws-1").map((m) => m.id)).toEqual([5, 6, 7]);
  });
});

// ─── Budget caps (#1309) ─────────────────────────────────────────────
describe("chatStore — budget caps name their scope and never block unreached", () => {
  const cap = (scopeType: "global" | "project" | "workspace", scopeId: string, limitUsd = 0.1) => ({
    scopeType, scopeId, period: "daily" as const, limitUsd, updatedAt: "",
  });

  beforeEach(async () => {
    resetStore();
    vi.clearAllMocks();
    (ipc.listChatThreads as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (ipc.listChatMessages as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" }, budgetCapByWs: {} });
    const { useWorkspaceStore } = await import("./workspaceStore");
    // ws-1 lives in project p-b; project p-a is another project.
    useWorkspaceStore.setState({
      workspaces: [{ id: "ws-1", projectId: "p-b" } as never],
      workspacesByProjectId: {},
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    const { useBudgetsStore } = await import("./budgetsStore");
    useBudgetsStore.setState({ budgets: [], spend: {}, overrideActive: false });
    const { useWorkspaceStore } = await import("./workspaceStore");
    useWorkspaceStore.setState({ workspaces: [], workspacesByProjectId: {} });
  });

  it("a day rollover clears a cap reached yesterday", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 27, 23, 50));
    const { useBudgetsStore } = await import("./budgetsStore");
    useBudgetsStore.setState({
      budgets: [cap("global", "")],
      // Read last night, before midnight: $0.12 of a $0.10 daily cap.
      spend: { "global::daily": { costUsd: 0.12, tokens: 1, asOf: Date.now() } },
    });
    await expect(useChatStore.getState().send("ws-1", "/tmp", "late")).resolves.toBe(false);
    expect(useChatStore.getState().budgetCapByWs["ws-1"]).toMatchObject({ scope: "global", period: "daily" });

    // The next morning the same cached figure is yesterday's: not reached.
    vi.setSystemTime(new Date(2026, 10, 28, 9, 0));
    await expect(useChatStore.getState().send("ws-1", "/tmp", "morning")).resolves.toBe(true);
    expect(ipc.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().budgetCapByWs["ws-1"]).toBeNull();
  });

  it("a reached global cap is the one the refusal names, over a workspace cap with room", async () => {
    const { useBudgetsStore } = await import("./budgetsStore");
    useBudgetsStore.setState({
      budgets: [cap("global", ""), cap("workspace", "ws-1")],
      spend: {
        "global::daily": { costUsd: 0.12, tokens: 1 },
        "workspace:ws-1:daily": { costUsd: 0, tokens: 0 },
      },
    });
    await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
    expect(useChatStore.getState().budgetCapByWs["ws-1"]).toMatchObject({
      scope: "global", scopeId: "", period: "daily", spentUsd: 0.12, limitUsd: 0.1,
    });
  });

  it("a project with no spend isn't blocked by another project's cap, only by its own or a global one", async () => {
    const { useBudgetsStore } = await import("./budgetsStore");
    useBudgetsStore.setState({
      budgets: [cap("project", "p-a")],
      spend: { "project:p-a:daily": { costUsd: 0.5, tokens: 1 } },
    });
    await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(true);

    // Its own project's cap, reached, blocks and is named.
    useBudgetsStore.setState({
      budgets: [cap("project", "p-a"), cap("project", "p-b")],
      spend: {
        "project:p-a:daily": { costUsd: 0.5, tokens: 1 },
        "project:p-b:daily": { costUsd: 0.1, tokens: 1 },
      },
    });
    await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
    expect(useChatStore.getState().budgetCapByWs["ws-1"]).toMatchObject({ scope: "project", scopeId: "p-b" });

    // A global cap covers every project.
    useBudgetsStore.setState({
      budgets: [cap("project", "p-a"), cap("global", "")],
      spend: {
        "project:p-a:daily": { costUsd: 0.5, tokens: 1 },
        "global::daily": { costUsd: 0.5, tokens: 1 },
      },
    });
    await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
    expect(useChatStore.getState().budgetCapByWs["ws-1"]).toMatchObject({ scope: "global" });
    expect(ipc.sendChatMessage).toHaveBeenCalledTimes(1);
  });

  it("a backend refusal names its cap, with the workspace's own project id", async () => {
    (ipc.sendChatMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      JSON.stringify({ kind: "BudgetExceeded", scope: "project monthly", spent: 6, limit: 5 }),
    );
    await expect(useChatStore.getState().send("ws-1", "/tmp", "hi")).resolves.toBe(false);
    expect(useChatStore.getState().budgetCapByWs["ws-1"]).toMatchObject({
      scope: "project", scopeId: "p-b", period: "monthly", spentUsd: 6, limitUsd: 5,
    });
  });
});

describe("chatStore — Stop always ends the turn (#1681)", () => {
  const sendMock = () => ipc.sendChatMessage as ReturnType<typeof vi.fn>;
  const lastTurnId = () => (sendMock().mock.calls.at(-1)?.[0] as { turnId?: string }).turnId;
  const done = (threadId: string, turnId?: string) =>
    emit("chat://stream", { workspaceId: "ws-1", threadId, delta: "", done: true, inputTokens: null, outputTokens: null, turnId });
  const running = () => useChatStore.getState().streamingThreadsByWs["ws-1"] ?? [];

  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
    useChatStore.setState({ activeThreadByWs: { "ws-1": "t1" }, stopUnconfirmedByThread: {}, stopRequestedByThread: {} });
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("sends each turn with its own id", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    const first = lastTurnId();
    done("t1", first);
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "b" });
    expect(first).toBeTruthy();
    expect(lastTurnId()).toBeTruthy();
    expect(lastTurnId()).not.toBe(first);
  });

  it("unlocks the composer 5 s after Stop when no done arrives, and ignores that turn's late done", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "check the activity" });
    const stuck = lastTurnId();
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);

    useChatStore.getState().stop("ws-1");
    expect(ipc.cancelChat).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4_999);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBeFalsy();

    vi.advanceTimersByTime(1);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    expect(running()).toEqual([]);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBe(true);
    // Stop is sent once more, for a turn that hadn't begun at the first.
    expect(ipc.cancelChat).toHaveBeenCalledTimes(2);

    // The next message starts a new turn; the stuck one's late done can't end it.
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "again" });
    const next = lastTurnId();
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBe(false);
    done("t1", stuck);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    done("t1", next);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("a done in time cancels the fallback, so it never ends a later turn", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    const first = lastTurnId();
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(3_000);
    done("t1", first);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);

    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "b" });
    vi.advanceTimersByTime(5_000);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBeFalsy();
  });

  it("a stopped turn's late done still ends its thread once a view re-read it as running", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    const stuck = lastTurnId();
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(5_000);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);

    // The user looks at another conversation and comes back while the
    // backend still lists the turn as running: the thread reads as running.
    (ipc.listRunningThreads as ReturnType<typeof vi.fn>).mockResolvedValue(["t1"]);
    try {
      await useChatStore.getState().selectThread("ws-1", "t2");
      await useChatStore.getState().selectThread("ws-1", "t1");
      await vi.advanceTimersByTimeAsync(1);
      expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    } finally {
      (ipc.listRunningThreads as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    }
    // No newer turn runs there: the stuck turn's done ends it, so the
    // composer can't stay locked.
    done("t1", stuck);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("ignores a done whose id isn't the thread's current turn", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    const current = lastTurnId();
    done("t1", "turn-from-elsewhere");
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    done("t1", current);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("waits as long as the backend says the turn winds down after Stop", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "run the build" });
    const turn = lastTurnId();
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(3_000);
    // The command is exiting after Ctrl-C: the backend waits up to 17 s more.
    emit("chat://notice", { workspaceId: "ws-1", threadId: "t1", text: "Stopping — waiting for the command to exit", delaySecs: 17, stopping: true });
    vi.advanceTimersByTime(5_000);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBeFalsy();
    // It exits; its done ends the turn and the fallback with it.
    done("t1", turn);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBeFalsy();

    // With no done at all, the composer unlocks once that wait is over too.
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "again" });
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(3_000);
    emit("chat://notice", { workspaceId: "ws-1", threadId: "t1", text: "Stopping — waiting for the command to exit", delaySecs: 17, stopping: true });
    vi.advanceTimersByTime(21_999);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBe(true);
  });

  it("a retry notice after Stop doesn't move the composer's own unlock", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(1_000);
    // The request it was retrying says so as Stop lands: the backend still
    // ends the turn on Stop's own clock.
    emit("chat://notice", { workspaceId: "ws-1", threadId: "t1", text: "Model overloaded — retrying in 8s (retry 1 of 5)", delaySecs: 8 });
    vi.advanceTimersByTime(3_999);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBe(true);
  });

  it("a shorter notice after the winding one never brings the unlock forward", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(3_000);
    emit("chat://notice", { workspaceId: "ws-1", threadId: "t1", text: "Stopping — waiting for the sub-agents to stop", delaySecs: 17, stopping: true });
    vi.advanceTimersByTime(1_000);
    emit("chat://notice", { workspaceId: "ws-1", threadId: "t1", text: "Model overloaded — retrying in 2s (retry 1 of 5)", delaySecs: 2 });
    emit("chat://notice", { workspaceId: "ws-1", threadId: "t1", text: "Stopping — waiting for the command to exit", delaySecs: 1, stopping: true });
    // Still 22 s from the winding notice, as the backend may wait 17 s.
    vi.advanceTimersByTime(20_999);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(useChatStore.getState().getStreaming("ws-1")).toBe(false);
  });

  it("the turn's own stopped note replaces the quiet row", async () => {
    await useChatStore.getState().runTurn("ws-1", "/r", "t1", { userMessage: "a" });
    useChatStore.getState().stop("ws-1");
    vi.advanceTimersByTime(5_000);
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBe(true);
    emit("chat://message-added", makeMsg({ threadId: "t1", id: 7, role: "stopped", content: "Stopped." }));
    expect(useChatStore.getState().stopUnconfirmedByThread.t1).toBeUndefined();
  });
});
