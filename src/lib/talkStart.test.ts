import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Connections } from "./ipc";
import type { ChatMessage, ProviderConfig } from "./types";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }));
vi.mock("./ipc", () => ({
  ipc: {
    sendChatMessage: vi.fn().mockResolvedValue(undefined),
    listChatMessages: vi.fn().mockResolvedValue([]),
    listChatThreads: vi.fn().mockResolvedValue([]),
    listRunningThreads: vi.fn().mockResolvedValue([]),
    pendingSubagentCaps: vi.fn().mockResolvedValue([]),
    createChatThread: vi.fn().mockResolvedValue({ id: "t1", workspaceId: "ws", title: "New conversation", createdAt: "", updatedAt: "" }),
    detectConnections: vi.fn(),
    listProviders: vi.fn(),
  },
}));

const { useChatStore } = await import("../stores/chatStore");
const { useConnectionStore } = await import("../stores/connectionStore");
const { useProvidersStore } = await import("../stores/providersStore");
const { settleTalkModel, conversationModel } = await import("./talkStart");
const { TALK_MODEL_KEY } = await import("./talkModel");
const { ipc } = await import("./ipc");

const PROVIDERS: ProviderConfig[] = ["anthropic:claude-sonnet-5-5", "openai:gpt-6.1-terra,gpt-4o-mini"].map((spec) => {
  const [name, ids] = spec.split(":");
  return {
    name,
    apiBase: "",
    apiKeyEnv: "",
    enabled: true,
    protocol: "openai-compatible",
    local: false,
    models: ids.split(",").map((id) => ({
      id,
      displayName: id,
      inputCostPerM: 1,
      outputCostPerM: 1,
      cacheReadCostPerM: 0,
      cacheCreationCostPerM: 0,
      maxContext: 1,
      supportsVision: false,
      supportsTools: true,
    })),
  };
});

/** A report with OpenAI's key saved, or with nothing connected. */
function report(openai: boolean): Connections {
  return {
    providers: [
      {
        provider: "openai",
        label: "OpenAI",
        other: false,
        candidates: [
          {
            id: "openai-key",
            state: openai ? "ready" : "absent",
            detail: null,
            source: null,
            foundBy: null,
            unattendedCapable: true,
            updateTo: null,
            timedOut: false,
            models: null,
          },
        ],
      },
    ],
    active: openai ? { id: "openai-key", model: null, unattendedCapable: true } : null,
    git: "found",
  };
}

function answer(model: string): ChatMessage {
  return { id: 2, workspaceId: "ws", role: "assistant", content: "ok", model, inputTokens: null, outputTokens: null, costUsd: null, createdAt: "" };
}

beforeEach(() => {
  localStorage.removeItem(TALK_MODEL_KEY);
  vi.mocked(ipc.sendChatMessage).mockClear();
  useProvidersStore.setState({ providers: PROVIDERS, loaded: true });
  useConnectionStore.setState({ phase: "done", report: report(true) });
  useChatStore.setState({ model: "claude-sonnet-5-5", noTalkModel: false, messagesByWs: {} });
});

describe("settleTalkModel (#2042)", () => {
  it("puts Talk on a model of the connected provider, shown from the start", async () => {
    await settleTalkModel("ws");
    expect(useChatStore.getState()).toMatchObject({ model: "gpt-6.1-terra", noTalkModel: false });
  });

  it("starts on the person's last pick, which setModel remembers", async () => {
    useChatStore.getState().setModel("gpt-4o-mini");
    expect(localStorage.getItem(TALK_MODEL_KEY)).toBe("gpt-4o-mini");
    useChatStore.setState({ model: "claude-sonnet-5-5" });
    await settleTalkModel("ws");
    expect(useChatStore.getState().model).toBe("gpt-4o-mini");
  });

  it("a conversation that ran on a model keeps it, while that can run", async () => {
    useChatStore.setState({ messagesByWs: { ws: [answer("gpt-4o-mini")] } });
    expect(conversationModel(useChatStore.getState().getMessages("ws"))).toBe("gpt-4o-mini");
    await settleTalkModel("ws");
    expect(useChatStore.getState().model).toBe("gpt-4o-mini");
    // Its Anthropic key is gone, only OpenAI's is saved: not the Claude model.
    useChatStore.setState({ model: "gpt-4o-mini", messagesByWs: { ws: [answer("claude-sonnet-5-5")] } });
    await settleTalkModel("ws");
    expect(useChatStore.getState()).toMatchObject({ model: "gpt-6.1-terra", noTalkModel: false });
  });

  it("an Ollama whose /api/tags timed out leaves Send on", async () => {
    const ollamaCatalog: ProviderConfig = { ...PROVIDERS[0], name: "ollama", local: true, models: [{ ...PROVIDERS[0].models[0], id: "qwen2.5-coder" }] };
    useProvidersStore.setState({ providers: [...PROVIDERS, ollamaCatalog] });
    const r = report(false);
    const asked = { ...r.providers[0].candidates[0], id: "ollama" as const, foundBy: "GET http://localhost:11434/api/tags", timedOut: true };
    r.providers.push({ provider: "ollama", label: "Ollama", other: true, candidates: [asked] });
    useConnectionStore.setState({ report: r });
    await settleTalkModel("ws");
    expect(useChatStore.getState()).toMatchObject({ model: "qwen2.5-coder", noTalkModel: false });
  });

  it("when only the connections change, keeps the person's pick on the chip", async () => {
    useChatStore.getState().setModel("claude-sonnet-5-5");
    await settleTalkModel("ws", true);
    expect(useChatStore.getState().model).toBe("claude-sonnet-5-5");
  });

  it("with nothing connected, says so and never tries the turn", async () => {
    useConnectionStore.setState({ report: report(false) });
    await settleTalkModel("ws");
    expect(useChatStore.getState().noTalkModel).toBe(true);
    const onRefused = vi.fn();
    expect(await useChatStore.getState().send("ws", "/p", "hello", undefined, { onRefused })).toBe(false);
    expect(onRefused).toHaveBeenCalled();
    expect(ipc.sendChatMessage).not.toHaveBeenCalled();
    // Connected later: Talk can run again.
    useConnectionStore.setState({ report: report(true) });
    await settleTalkModel("ws", true);
    expect(useChatStore.getState()).toMatchObject({ model: "gpt-6.1-terra", noTalkModel: false });
  });

  it("Ollama running with tagged pulls, not the active connection: Talk can run", async () => {
    const ollamaCatalog: ProviderConfig = { ...PROVIDERS[0], name: "ollama", local: true, models: [{ ...PROVIDERS[0].models[0], id: "qwen2.5-coder" }] };
    useProvidersStore.setState({ providers: [...PROVIDERS, ollamaCatalog] });
    const r = report(false);
    r.providers.push({
      provider: "ollama",
      label: "Ollama",
      other: true,
      candidates: [{ ...r.providers[0].candidates[0], id: "ollama", state: "detected", models: ["qwen2.5-coder:7b"] }],
    });
    useConnectionStore.setState({ report: r });
    await settleTalkModel("ws");
    expect(useChatStore.getState()).toMatchObject({ model: "qwen2.5-coder:7b", noTalkModel: false });
  });

  it("changes nothing before detection has answered", async () => {
    vi.mocked(ipc.detectConnections).mockRejectedValue("no backend");
    useConnectionStore.setState({ phase: "idle", report: null });
    await settleTalkModel("ws");
    expect(useChatStore.getState()).toMatchObject({ model: "claude-sonnet-5-5", noTalkModel: false });
  });

  it("changes nothing on an answer that reads nothing (an older build, a demo fixture)", async () => {
    useConnectionStore.setState({ report: { providers: [], active: null, git: "unknown" } });
    await settleTalkModel("ws");
    useConnectionStore.setState({ report: report(false) });
    useProvidersStore.setState({ providers: [], loaded: true });
    await settleTalkModel("ws");
    expect(useChatStore.getState()).toMatchObject({ model: "claude-sonnet-5-5", noTalkModel: false });
  });
});
