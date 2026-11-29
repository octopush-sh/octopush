import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveConnection, Connections, KeyCheck } from "../lib/ipc";

const m = vi.hoisted(() => ({
  detectConnections: vi.fn(),
  connectClaudeCli: vi.fn(),
  connectCodexCli: vi.fn(),
  connectEnvKey: vi.fn(),
  checkProviderKey: vi.fn(),
  chooseConnection: vi.fn(),
  addCompatibleConnection: vi.fn(),
  listProviders: vi.fn(),
  saveProviderKey: vi.fn(),
  connectionLineup: vi.fn(),
  pushToast: vi.fn(),
}));
vi.mock("../lib/ipc", () => ({
  ipc: {
    detectConnections: m.detectConnections,
    connectClaudeCli: m.connectClaudeCli,
    connectCodexCli: m.connectCodexCli,
    connectEnvKey: m.connectEnvKey,
    checkProviderKey: m.checkProviderKey,
    chooseConnection: m.chooseConnection,
    addCompatibleConnection: m.addCompatibleConnection,
    listProviders: m.listProviders,
    connectionLineup: m.connectionLineup,
  },
}));
vi.mock("../components/Toasts", () => ({ pushToast: m.pushToast }));
vi.mock("../lib/providerKey", () => ({ saveProviderKey: m.saveProviderKey }));
vi.mock("../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn() }));

const { useConnectionStore, connectionPrefill, ensureDetected, wasConnected } = await import("./connectionStore");

function report(active: ActiveConnection | null = null): Connections {
  return { providers: [], active, git: "found" };
}

const check = (verdict: KeyCheck["verdict"], reason: string | null = null): KeyCheck => ({
  verdict,
  reason,
  status: verdict === "unchecked" ? null : verdict === "accepted" ? 200 : 401,
  saved: false,
});

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset();
  m.chooseConnection.mockResolvedValue(undefined);
  m.saveProviderKey.mockResolvedValue(undefined);
  useConnectionStore.setState({
    phase: "idle",
    report: null,
    active: null,
    ready: false,
    unattendedCapable: false,
    pending: null,
    error: null,
    connectedAt: null,
  });
  localStorage.clear();
});

describe("connectionStore", () => {
  it("is detecting while the probes run, then holds the rows and the active connection", async () => {
    let answer!: (r: Connections) => void;
    m.detectConnections.mockReturnValue(new Promise<Connections>((r) => (answer = r)));
    const pending = useConnectionStore.getState().detect();
    expect(useConnectionStore.getState().phase).toBe("detecting");
    answer(report({ id: "anthropic-key", model: null, unattendedCapable: true }));
    await pending;
    const s = useConnectionStore.getState();
    expect(s.phase).toBe("done");
    expect(s.ready).toBe(true);
    expect(s.unattendedCapable).toBe(true);
    expect(s.active?.id).toBe("anthropic-key");
  });

  it("nothing connected: not ready and not unattended-capable", async () => {
    m.detectConnections.mockResolvedValue(report(null));
    await useConnectionStore.getState().detect();
    expect(useConnectionStore.getState()).toMatchObject({ ready: false, unattendedCapable: false, active: null });
  });

  it("a CLI sign-in is connected but builds step by step until the egress gate ships", async () => {
    m.detectConnections.mockResolvedValue(report({ id: "claude-code", model: null, unattendedCapable: false }));
    await useConnectionStore.getState().detect();
    expect(useConnectionStore.getState()).toMatchObject({ ready: true, unattendedCapable: false });
  });

  it("a late answer from an earlier detection never overwrites a newer one", async () => {
    let first!: (r: Connections) => void;
    m.detectConnections.mockReturnValueOnce(new Promise<Connections>((r) => (first = r)));
    m.detectConnections.mockResolvedValueOnce(report({ id: "openai-key", model: null, unattendedCapable: true }));
    const a = useConnectionStore.getState().detect();
    await useConnectionStore.getState().detect();
    first(report(null));
    await a;
    expect(useConnectionStore.getState().active?.id).toBe("openai-key");
  });

  it("a detection that fails keeps the last rows and says why", async () => {
    m.detectConnections.mockResolvedValueOnce(report({ id: "anthropic-key", model: null, unattendedCapable: true }));
    await useConnectionStore.getState().detect();
    m.detectConnections.mockRejectedValueOnce(new Error("detect task failed"));
    await useConnectionStore.getState().detect();
    const s = useConnectionStore.getState();
    expect(s.phase).toBe("done");
    expect(s.error).toContain("detect task failed");
    expect(s.active?.id).toBe("anthropic-key");
  });

  it("Use Claude Code shows the pending slot, then reads the remembered choice back", async () => {
    let answer!: (r: unknown) => void;
    m.connectClaudeCli.mockReturnValue(new Promise((r) => (answer = r)));
    m.detectConnections.mockResolvedValue(report({ id: "claude-code", model: null, unattendedCapable: false }));
    const click = useConnectionStore.getState().connectCli("claude-code");
    expect(useConnectionStore.getState().pending?.id).toBe("claude-code");
    answer({ id: "claude-code", installed: true, signIn: "signedIn", version: "2.1.330", updateTo: null, timedOut: false, signInCommand: null });
    const result = await click;
    expect(result.signIn).toBe("signedIn");
    expect(m.detectConnections).toHaveBeenCalledTimes(1);
    expect(useConnectionStore.getState()).toMatchObject({ pending: null, ready: true });
    expect(m.connectCodexCli).not.toHaveBeenCalled();
  });

  it("a CLI that isn't signed in says so and connects nothing; Check again runs the check again", async () => {
    const out = { id: "codex", installed: true, signIn: "signedOut", version: "0.172.0", updateTo: null, timedOut: false, signInCommand: "codex login" };
    m.connectCodexCli.mockResolvedValue(out);
    expect((await useConnectionStore.getState().connectCli("codex")).signInCommand).toBe("codex login");
    expect(m.detectConnections).not.toHaveBeenCalled();
    expect(useConnectionStore.getState()).toMatchObject({ pending: null, ready: false });
    await useConnectionStore.getState().connectCli("codex");
    expect(m.connectCodexCli).toHaveBeenCalledTimes(2);
  });

  it("the pending slot clears even when the check itself fails", async () => {
    m.connectClaudeCli.mockRejectedValue(new Error("sign-in check failed"));
    await expect(useConnectionStore.getState().connectCli("claude-code")).rejects.toThrow("sign-in check failed");
    expect(useConnectionStore.getState().pending).toBeNull();
  });

  it("a typed key the provider refuses is never saved", async () => {
    m.checkProviderKey.mockResolvedValue(check("refused", "invalid x-api-key"));
    const got = await useConnectionStore.getState().connectKey("anthropic", "sk-ant-bad");
    expect(got).toMatchObject({ verdict: "refused", reason: "invalid x-api-key", saved: false });
    expect(m.checkProviderKey).toHaveBeenCalledWith("anthropic", "sk-ant-bad");
    expect(m.saveProviderKey).not.toHaveBeenCalled();
    expect(m.chooseConnection).not.toHaveBeenCalled();
  });

  it("an accepted key is saved through the one writer, chosen, and read back", async () => {
    m.checkProviderKey.mockResolvedValue(check("accepted"));
    m.detectConnections.mockResolvedValue(report({ id: "openai-key", model: null, unattendedCapable: true }));
    const got = await useConnectionStore.getState().connectKey("openai", "sk-openai-good");
    expect(got).toMatchObject({ verdict: "accepted", saved: true });
    expect(m.saveProviderKey).toHaveBeenCalledWith("openai", "sk-openai-good");
    expect(m.chooseConnection).toHaveBeenCalledWith("openai-key");
    expect(useConnectionStore.getState().active?.id).toBe("openai-key");
    // Checked before it was saved.
    expect(m.checkProviderKey.mock.invocationCallOrder[0]).toBeLessThan(m.saveProviderKey.mock.invocationCallOrder[0]);
  });

  it("a key that couldn't be checked (offline) is saved, and the result says so", async () => {
    m.checkProviderKey.mockResolvedValue(check("unchecked", "no answer in 10 s"));
    m.detectConnections.mockResolvedValue(report({ id: "deepseek-key", model: null, unattendedCapable: true }));
    const got = await useConnectionStore.getState().connectKey("deepseek", "sk-ds");
    expect(got).toMatchObject({ verdict: "unchecked", saved: true });
    expect(m.saveProviderKey).toHaveBeenCalledWith("deepseek", "sk-ds");
  });

  it("Use that key goes through the backend, which never returns the value", async () => {
    m.connectEnvKey.mockResolvedValueOnce({ ...check("accepted"), saved: true });
    m.detectConnections.mockResolvedValue(report({ id: "anthropic-key", model: null, unattendedCapable: true }));
    await useConnectionStore.getState().connectEnvKey("anthropic");
    expect(m.connectEnvKey).toHaveBeenCalledWith("anthropic");
    expect(m.saveProviderKey).not.toHaveBeenCalled();
    expect(m.detectConnections).toHaveBeenCalledTimes(1);

    m.connectEnvKey.mockResolvedValueOnce(check("refused", "invalid x-api-key"));
    const refused = await useConnectionStore.getState().connectEnvKey("anthropic");
    expect(refused.saved).toBe(false);
    expect(m.detectConnections).toHaveBeenCalledTimes(1);
  });

  it("choosing a local model remembers it with its model", async () => {
    m.detectConnections.mockResolvedValue(report({ id: "ollama", model: "llama3.3:latest", unattendedCapable: true }));
    await useConnectionStore.getState().choose("ollama", "llama3.3:latest");
    expect(m.chooseConnection).toHaveBeenCalledWith("ollama", "llama3.3:latest");
    expect(useConnectionStore.getState()).toMatchObject({ ready: true, unattendedCapable: true });
    // The model may have been added to Ollama's catalog: the provider list is read again.
    expect(m.listProviders).toHaveBeenCalled();
  });

  it("an OpenAI-compatible server the key is refused for adds nothing; an added one is read back and chosen", async () => {
    m.listProviders.mockResolvedValue([]);
    m.addCompatibleConnection.mockResolvedValue({ name: "example.com", check: check("refused", "invalid api key"), saved: false });
    const refused = await useConnectionStore.getState().addCompatible("https://api.example.com/v1", "sk-test", "m");
    expect(refused.saved).toBe(false);
    expect(m.detectConnections).not.toHaveBeenCalled();
    expect(m.listProviders).not.toHaveBeenCalled();
    expect(useConnectionStore.getState()).toMatchObject({ ready: false, pending: null, connectedAt: null });

    m.addCompatibleConnection.mockResolvedValue({ name: "localhost-1234", check: null, saved: true });
    m.detectConnections.mockResolvedValue(report({ id: "compatible", model: "m", unattendedCapable: true }));
    const added = await useConnectionStore.getState().addCompatible("http://localhost:1234/v1", null, "m");
    expect(m.addCompatibleConnection).toHaveBeenLastCalledWith("http://localhost:1234/v1", null, "m");
    expect(added).toEqual({ name: "localhost-1234", check: null, saved: true });
    expect(m.listProviders).toHaveBeenCalled();
    const s = useConnectionStore.getState();
    expect(s.active?.id).toBe("compatible");
    expect(s.connectedAt).not.toBeNull();
    expect(s.pending).toBeNull();
  });
});

describe("connectionStore handoff", () => {
  const stages = [{ position: 0, substrate: "api" }, { position: 1, substrate: "cli" }];

  it("puts the crew on the active connection's lineup", async () => {
    useConnectionStore.setState({ active: { id: "claude-code", model: null, unattendedCapable: false }, ready: true });
    m.connectionLineup.mockResolvedValue([
      { position: 0, model: "claude-haiku-5-5", substrate: "cli" },
      { position: 1, model: "claude-sonnet-5-5", substrate: "cli" },
    ]);
    const got = await connectionPrefill("p1", stages, null);
    expect(m.connectionLineup).toHaveBeenCalledWith("claude-code", "p1", null);
    expect(got.substrates).toEqual([[0, "cli"], [1, "cli"]]);
  });

  it("nothing connected, or a lineup the backend can't make: the crew as authored, the picked model on API stages", async () => {
    expect(await connectionPrefill("p1", stages, "claude-opus-5-5")).toEqual({ overrides: [[0, "claude-opus-5-5"]] });
    expect(m.connectionLineup).not.toHaveBeenCalled();
    useConnectionStore.setState({ active: { id: "ollama", model: null, unattendedCapable: true }, ready: true });
    m.connectionLineup.mockRejectedValue("other: Pick a model for this connection first.");
    expect(await connectionPrefill("p1", stages, null)).toEqual({ overrides: [] });
    expect(m.pushToast).toHaveBeenCalledWith(expect.objectContaining({ body: "Pick a model for this connection first." }));
  });

  it("an answer that isn't the report reads as nothing found, and remembers it for the next launch", async () => {
    m.detectConnections.mockResolvedValue(null);
    await useConnectionStore.getState().detect();
    expect(useConnectionStore.getState()).toMatchObject({ phase: "done", ready: false, error: null });
    expect(useConnectionStore.getState().report).toEqual({ providers: [], active: null, git: "unknown" });
    expect(wasConnected()).toBe(false);
    m.detectConnections.mockResolvedValue(report({ id: "anthropic-key", model: null, unattendedCapable: true }));
    await useConnectionStore.getState().detect();
    expect(wasConnected()).toBe(true);
  });

  it("ensureDetected asks once, and waits for a detection already in flight", async () => {
    let answer!: (r: Connections) => void;
    m.detectConnections.mockReturnValue(new Promise<Connections>((r) => (answer = r)));
    const first = useConnectionStore.getState().detect();
    const waiting = ensureDetected();
    answer(report(null));
    await Promise.all([first, waiting]);
    expect(m.detectConnections).toHaveBeenCalledTimes(1);
    await ensureDetected();
    expect(m.detectConnections).toHaveBeenCalledTimes(1);
  });

  it("only a click that connects gives The Octo its beat", async () => {
    m.connectClaudeCli.mockResolvedValue({ id: "claude-code", installed: true, signIn: "signedOut", version: null, updateTo: null, timedOut: false, signInCommand: "claude" });
    useConnectionStore.setState({ ready: true, active: { id: "anthropic-key", model: null, unattendedCapable: true } });
    await useConnectionStore.getState().connectCli("claude-code");
    expect(useConnectionStore.getState().connectedAt).toBeNull();
    m.connectClaudeCli.mockResolvedValue({ id: "claude-code", installed: true, signIn: "signedIn", version: null, updateTo: null, timedOut: false, signInCommand: null });
    m.detectConnections.mockResolvedValue(report({ id: "claude-code", model: null, unattendedCapable: false }));
    await useConnectionStore.getState().connectCli("claude-code");
    expect(useConnectionStore.getState().connectedAt).not.toBeNull();
  });
});
