/** Settings › Models — brass marks the selection only; the add actions are ghost buttons. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

// `stored`, when set, replaces the catalog listProviders returns.
const { detect, stored, gpt4o, saveProviders, cliVersion } = vi.hoisted(() => ({
  detect: vi.fn(async () => null as unknown),
  cliVersion: vi.fn(async () => ({ version: "2.1.331" }) as unknown),
  saveProviders: vi.fn(async (_providers: unknown[]) => {}),
  stored: [] as unknown[],
  gpt4o: { id: "gpt-4o", displayName: "GPT-4o", inputCostPerM: 2.5, outputCostPerM: 10, maxContext: 128000 },
}));
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getDefaultProviders: vi.fn(async () => [
      { name: "openai", apiBase: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", enabled: true, protocol: "openai-compatible", local: false, models: [gpt4o] },
    ]),
    listProviders: vi.fn(async () => stored.length ? [...stored] : [
      {
        name: "anthropic", apiBase: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", enabled: true, protocol: "anthropic", local: false,
        models: [
          { id: "claude-sonnet-5-5", displayName: "Sonnet 5.5", inputCostPerM: 3, outputCostPerM: 15, maxContext: 200000 },
          { id: "claude-haiku-5-5", displayName: "Haiku 5.5", inputCostPerM: 1, outputCostPerM: 5, maxContext: 200000 },
        ],
      },
      { name: "openai", apiBase: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", models: [], enabled: true, protocol: "openai-compatible", local: false },
    ]),
    getSettings: vi.fn(async () => ({})),
    saveSettings: vi.fn(async () => {}),
    saveProviders,
    detectConnections: detect,
  },
}));
vi.mock("../../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn(), loadClaudeCliVersion: cliVersion }));
vi.mock("../Toasts", () => ({ pushToast: vi.fn() }));
vi.mock("./ModelTiersSection", () => ({ ModelTiersSection: () => <div /> }));

const { ModelsPane, providerKeyState, PROVIDER_KEY_DOT, clearRefusedOnNewKey } = await import("./ModelsPane");
type ProviderConfig = import("../../lib/types").ProviderConfig;
const { useConnectionStore } = await import("../../stores/connectionStore");
const { ipc } = await import("../../lib/ipc");

describe("ModelsPane — a pricing refresh that failed (#1898)", () => {
  it("stays to be read and copied, until the next refresh; a success still leaves", async () => {
    const refresh = vi.fn().mockRejectedValueOnce("other: no answer from the price list\nconnection reset").mockResolvedValue({ modelsUpdated: 3, modelsTotal: 5, fetchedAt: "2026-12-22T13:00:00Z" });
    Object.assign(ipc, { refreshPricing: refresh });
    render(<ModelsPane />);
    const button = await screen.findByRole("button", { name: "Refresh pricing" });
    vi.useFakeTimers();
    try {
      await act(async () => fireEvent.click(button));
      expect(screen.getByText(/^Refresh failed: no answer from the price list\s+connection reset$/)).toHaveClass("octo-selectable");
      expect(screen.getByRole("button", { name: "Copy this error" })).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.getByText(/^Refresh failed: no answer from the price list\s+connection reset$/)).toBeInTheDocument();
      await act(async () => fireEvent.click(button));
      expect(screen.getByText("Updated 3 of 5")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Copy this error" })).toBeNull();
      act(() => vi.advanceTimersByTime(5000));
      expect(screen.queryByText("Updated 3 of 5")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ModelsPane — brass budget", () => {
  it("renders the add actions as sans ghost buttons, and the selected provider as the raised line with no brass", async () => {
    const { container } = render(<ModelsPane />);
    const selected = await screen.findByRole("button", { pressed: true });
    // Atelier, refined (#1352): the current row is panel + the soft lift.
    expect(selected).toHaveClass("bg-octo-panel", "shadow-[var(--lift-soft)]", "text-octo-ivory");
    expect(selected.querySelector(".text-octo-brass")).toBeNull();
    expect(selected.className).not.toMatch(/brass-(ghost|dim)|(^|\s)text-octo-brass/);

    for (const id of ["settings-models-add-provider", "settings-models-add-model"]) {
      const btn = container.querySelector(`[data-tour="${id}"]`) as HTMLElement;
      expect(btn).not.toBeNull();
      expect(btn).toHaveAttribute("data-variant", "ghost");
      expect(btn.className).toContain("font-sans");
      expect(btn.className).not.toContain("font-serif");
      expect(btn.className).toContain("border-octo-border-strong");
      expect(btn.className).not.toContain("border-octo-hairline");
      expect(btn.className).not.toContain("text-octo-brass");
      expect(btn.style.background).toBe("");
    }
  });
});

describe("ModelsPane — provider dots say the key's state (#1289)", () => {
  afterEach(() => {
    vi.mocked(ipc.getSettings).mockResolvedValue({} as never);
  });

  it("is verdigris with a saved key and mute without one, each titled, with no vendor colour", async () => {
    vi.mocked(ipc.getSettings).mockResolvedValue({ providerKeys: { anthropic: "sk-ant-saved" } } as never);
    const { container } = render(<ModelsPane />);
    await screen.findByText("claude-sonnet-5-5");
    const saved = await screen.findByRole("img", { name: "Key saved" });
    expect(container.querySelector('[data-tour="settings-models-providers"]')).toContainElement(saved);
    expect(saved).toHaveAttribute("title", "Key saved");
    expect(saved).toHaveClass("bg-octo-verdigris");
    expect(screen.getByRole("button", { name: /Anthropic/ })).toContainElement(saved);
    const none = screen.getByRole("img", { name: "No key saved" });
    expect(none).toHaveClass("bg-octo-mute");
    expect(screen.getByRole("button", { name: /OpenAI/ })).toContainElement(none);
    for (const dot of [saved, none]) {
      expect(dot.getAttribute("style") ?? "").not.toContain("--provider-");
      expect(dot.className).not.toContain("rouge");
    }
  });

  it("turns rouge when the connect rows refuse a key, and stops once a key is saved in the card", async () => {
    const connectKey = useConnectionStore.getState().connectKey;
    const refusedKey = vi.fn(async () => ({ verdict: "refused" as const, reason: "invalid x-api-key", status: 401, saved: false }));
    useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false, connectKey: refusedKey });
    detect.mockResolvedValue({
      providers: [{ provider: "claude", label: "Claude", other: false, candidates: [
        { id: "claude-code", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: false, updateTo: null, timedOut: false, models: null },
        { id: "anthropic-key", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ] }],
      active: null,
      git: "found",
    });
    try {
      render(<ModelsPane />);
      await screen.findByText("claude-sonnet-5-5");
      const field = await screen.findByLabelText(/Anthropic API key/);
      fireEvent.change(field, { target: { value: "sk-ant-wrong" } });
      fireEvent.keyDown(field, { key: "Enter" });
      await waitFor(() => expect(refusedKey).toHaveBeenCalledWith("anthropic", "sk-ant-wrong"));
      const failed = await screen.findByRole("img", { name: "The last key check failed" });
      expect(failed).toHaveAttribute("title", "The last key check failed");
      expect(failed).toHaveClass("bg-octo-rouge");
      expect(screen.getByRole("button", { name: /Anthropic/ })).toContainElement(failed);

      // A new key saved in the card was never refused: the connect rows fold
      // away, and the dot reads saved, not the old failure.
      fireEvent.change(screen.getByPlaceholderText("API key"), { target: { value: "sk-ant-good" } });
      fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
      const saved = await screen.findByRole("img", { name: "Key saved" });
      expect(saved).toHaveClass("bg-octo-verdigris");
      expect(screen.queryByRole("img", { name: "The last key check failed" })).toBeNull();
    } finally {
      useConnectionStore.setState({ connectKey });
      detect.mockResolvedValue(null);
    }
  });
});

describe("providerKeyState", () => {
  const cloud = { name: "anthropic", local: false } as ProviderConfig;
  const local = { name: "ollama", local: true } as ProviderConfig;

  it("is rouge only after a refused check, which outranks a saved key", () => {
    expect(providerKeyState(cloud, true, true)).toBe("refused");
    expect(providerKeyState(cloud, false, true)).toBe("refused");
    expect(providerKeyState(cloud, true, false)).toBe("saved");
    expect(providerKeyState(cloud, false, false)).toBe("none");
    expect(providerKeyState(local, false, false)).toBe("local");
    expect(PROVIDER_KEY_DOT.refused.className).toBe("bg-octo-rouge");
    expect(PROVIDER_KEY_DOT.saved.className).toBe("bg-octo-verdigris");
    expect(PROVIDER_KEY_DOT.none.className).toBe("bg-octo-mute");
    expect(PROVIDER_KEY_DOT.local.className).toBe("bg-octo-mute");
  });

  it("forgets a refused check only for a provider whose saved key changed", () => {
    const refused = { anthropic: true, openai: true };
    expect(clearRefusedOnNewKey(refused, { openai: "a" }, { openai: "a" })).toBe(refused);
    expect(clearRefusedOnNewKey(refused, { openai: "a" }, { openai: "a", anthropic: "b" })).toEqual({ openai: true });
    expect(clearRefusedOnNewKey(refused, { anthropic: "b", openai: "a" }, { anthropic: "c", openai: "a" })).toEqual({ openai: true });
  });
});

describe("ModelsPane — model rows", () => {
  it("lists models as plain rows on one soft hairline, with no frame per row", async () => {
    const { container } = render(<ModelsPane />);
    await screen.findByText("claude-sonnet-5-5");
    const list = container.querySelector('[data-tour="settings-models-list"]') as HTMLElement;
    expect(list.className).toContain("divide-y");
    expect(list.className).toContain("divide-octo-hairline-soft");
    const rows = list.querySelectorAll("li");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.className).not.toMatch(/(^|\s)(border|rounded-md|bg-octo-onyx)(\s|$)/);
      expect(row.className).not.toContain("border-octo-hairline");
    }
  });

  it("renders edit and remove as borderless quiet icon buttons, shown on hover or focus", async () => {
    render(<ModelsPane />);
    const edit = await screen.findByRole("button", { name: "Edit model claude-sonnet-5-5" });
    const remove = screen.getByRole("button", { name: "Remove model claude-sonnet-5-5" });
    for (const btn of [edit, remove]) {
      expect(btn).toHaveAttribute("title", btn.getAttribute("aria-label"));
      expect(btn.className).not.toMatch(/(^|\s)border(\s|$)/);
      expect(btn.className).not.toContain("border-octo-hairline");
      expect(btn.className).toContain("text-octo-mute");
      // The spec's icon button (§3.8): panel-2 under the pointer, never brass.
      expect(btn.className).toContain("hover:bg-octo-panel-2");
      expect(btn.className).not.toContain("brass-ghost");
    }
    const actions = edit.closest('[data-testid="model-row-actions"]') as HTMLElement;
    expect(actions.className).toMatch(/(^|\s)opacity-0(\s|$)/);
    expect(actions.className).toContain("group-hover:opacity-100");
    expect(actions.className).toContain("focus-within:opacity-100");
    expect(actions.closest("li")?.className).toMatch(/(^|\s)group(\s|$)/);
  });
});

describe("ModelsPane — a stored entry under a builtin's id (#1337)", () => {
  const gateway = (id: string) => ({
    name: "corp-gateway", apiBase: "https://gw.example/v1", apiKeyEnv: "", enabled: true, protocol: "openai-compatible", local: false,
    models: [{ ...gpt4o, id, inputCostPerM: 1.5 }],
  });
  const withOpenAi = (on: boolean) => ({
    name: "openai", apiBase: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", enabled: on, protocol: "openai-compatible", local: false, models: [gpt4o],
  });

  afterEach(() => {
    stored.length = 0;
  });

  it("says plainly that the builtin takes its calls and price, and offers the way out", async () => {
    stored.push(gateway("gpt-4o"), withOpenAi(true));
    const { container } = render(<ModelsPane />);
    const line = await screen.findByText("Set aside: OpenAI ships gpt-4o, so its calls and price are OpenAI's.");
    expect(line.parentElement).toHaveAttribute("data-tour", "settings-models-shadowed");
    expect(container.querySelectorAll('[data-tour="settings-models-shadowed"]')).toHaveLength(1);
    const out = screen.getByRole("button", { name: "Send them to Corp-gateway instead" });
    expect(out).toHaveAttribute("data-tour", "settings-models-route-here");
    expect(line.parentElement).toContainElement(out);
  });

  it("sends the id through the gateway once saved, and gives it back", async () => {
    saveProviders.mockClear();
    stored.push(gateway("gpt-4o"), withOpenAi(true));
    const { container } = render(<ModelsPane />);
    fireEvent.click(await screen.findByRole("button", { name: "Send them to Corp-gateway instead" }));
    expect(await screen.findByText("Corp-gateway takes gpt-4o's calls and price, not OpenAI.")).toBeInTheDocument();
    expect(container.querySelector('[data-tour="settings-models-shadowed"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveProviders).toHaveBeenCalledTimes(1));
    const saved = saveProviders.mock.calls[0][0] as { name: string; routesBuiltinIds?: string[] }[];
    expect(saved.find((p) => p.name === "corp-gateway")?.routesBuiltinIds).toEqual(["gpt-4o"]);
    expect(saved.find((p) => p.name === "openai")?.routesBuiltinIds).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Give them back to OpenAI" }));
    expect(await screen.findByText("Set aside: OpenAI ships gpt-4o, so its calls and price are OpenAI's.")).toBeInTheDocument();
  });

  it("shows a stored choice as the gateway's, and drops it with the model", async () => {
    saveProviders.mockClear();
    stored.push({ ...gateway("gpt-4o"), routesBuiltinIds: ["gpt-4o"] }, withOpenAi(true));
    const { container } = render(<ModelsPane />);
    const line = await screen.findByText("Corp-gateway takes gpt-4o's calls and price, not OpenAI.");
    expect(line.parentElement).toHaveAttribute("data-tour", "settings-models-routed");
    expect(container.querySelector('[data-tour="settings-models-shadowed"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove model gpt-4o" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove model" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveProviders).toHaveBeenCalledTimes(1));
    const saved = saveProviders.mock.calls[0][0] as { name: string; models: unknown[]; routesBuiltinIds?: string[] }[];
    const gw = saved.find((p) => p.name === "corp-gateway");
    expect(gw?.models).toEqual([]);
    expect(gw && "routesBuiltinIds" in gw).toBe(false);
  });

  it("says nothing while the builtin is off, or for an id no builtin ships", async () => {
    for (const [gw, openai] of [[gateway("gpt-4o"), withOpenAi(false)], [gateway("house-model"), withOpenAi(true)]] as const) {
      stored.splice(0, stored.length, gw, openai);
      const { container, unmount } = render(<ModelsPane />);
      await screen.findByText(gw.models[0].id);
      await waitFor(() => expect(container.querySelector('[data-tour="settings-models-shadowed"]')).toBeNull());
      unmount();
    }
  });

  it("refuses to bring in a model under a builtin's id", async () => {
    stored.push(gateway("house-model"), withOpenAi(true));
    render(<ModelsPane />);
    await screen.findByText("house-model");
    fireEvent.click(screen.getByRole("button", { name: "Bring in another model" }));
    fireEvent.change(await screen.findByPlaceholderText(/model id/), { target: { value: "GPT-4o" } });
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    expect(
      await screen.findByText("Octopush already has a model named GPT-4o, from openai, and a second by that name would take its calls."),
    ).toBeInTheDocument();
  });
});

describe("ModelsPane — uncompressed replies (#1363)", () => {
  const anthropicGateway = {
    name: "corp-gateway", apiBase: "https://llm.corp.example", apiKeyEnv: "", enabled: true, protocol: "anthropic", local: false,
    models: [{ ...gpt4o, id: "corp-claude" }],
  };

  afterEach(() => {
    stored.length = 0;
    cliVersion.mockResolvedValue({ version: "2.1.331" });
  });

  it("offers the switch on an Anthropic gateway, off by default, and saves it when turned on", async () => {
    saveProviders.mockClear();
    stored.push(anthropicGateway);
    const { container } = render(<ModelsPane />);
    const sw = await screen.findByTestId("uncompressed-replies-switch");
    expect(container.querySelector('[data-tour="settings-models-uncompressed"]')).toContainElement(sw);
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION")).toBeInTheDocument();
    fireEvent.click(sw);
    expect(sw).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveProviders).toHaveBeenCalledTimes(1));
    const saved = saveProviders.mock.calls[0][0] as { name: string; uncompressedReplies?: boolean }[];
    expect(saved.find((p) => p.name === "corp-gateway")?.uncompressedReplies).toBe(true);
  });

  it("says when this Mac's Claude Code is too old to read it", async () => {
    cliVersion.mockResolvedValue({ version: "2.1.330" });
    stored.push(anthropicGateway);
    const { container } = render(<ModelsPane />);
    expect(await screen.findByText("Needs Claude Code 2.1.331 or newer; this Mac has 2.1.330.")).toBeInTheDocument();
    expect(container.querySelector('[data-tour="settings-models-uncompressed-note"]')).not.toBeNull();
  });

  it("shows nothing on Anthropic without a base URL, nor on an OpenAI-compatible provider", async () => {
    const { container } = render(<ModelsPane />);
    await screen.findByText("claude-sonnet-5-5");
    expect(screen.queryByTestId("uncompressed-replies-switch")).toBeNull();
    // Anthropic behind its own base URL offers it.
    fireEvent.change(screen.getByPlaceholderText("https://api.anthropic.com"), { target: { value: "https://proxy.corp.example" } });
    expect(await screen.findByTestId("uncompressed-replies-switch")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /OpenAI/ }));
    await waitFor(() => expect(container.querySelector('[data-tour="settings-models-uncompressed"]')).toBeNull());
  });
});

describe("ModelsPane — connect rows in the empty state (#1319)", () => {
  const empty = (active: unknown) => ({
    providers: [
      { provider: "claude", label: "Claude", other: false, candidates: [
        { id: "claude-code", state: "detected", detail: "2.1.330", source: "cli", foundBy: "claude --version", unattendedCapable: false, updateTo: null, timedOut: false, models: null },
        { id: "anthropic-key", state: "absent", detail: null, source: null, foundBy: null, unattendedCapable: true, updateTo: null, timedOut: false, models: null },
      ] },
    ],
    active,
    git: "found",
  });

  it("offers the genesis block's rows while nothing is connected", async () => {
    useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false });
    detect.mockResolvedValue(empty(null));
    const { container } = render(<ModelsPane />);
    expect(await screen.findByRole("button", { name: "Use Claude Code" })).toBeInTheDocument();
    const panel = container.querySelector('[data-tour="connect-panel"]')!;
    expect(panel.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "false");
  });

  it("folds them away once something is connected", async () => {
    useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false });
    detect.mockResolvedValue(empty({ id: "anthropic-key", model: null, unattendedCapable: true }));
    const { container } = render(<ModelsPane />);
    await screen.findByText("claude-sonnet-5-5");
    await waitFor(() => expect(useConnectionStore.getState().ready).toBe(true));
    const panel = container.querySelector('[data-tour="connect-panel"]')!;
    expect(panel.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
  });

  it("puts the rows in a card under the section's title, with no label of their own", async () => {
    useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false });
    detect.mockResolvedValue(empty(null));
    const { container } = render(<ModelsPane />);
    await screen.findByRole("button", { name: "Use Claude Code" });
    const title = screen.getByRole("heading", { name: "Connect a model" });
    const panel = container.querySelector('[data-tour="connect-panel"]') as HTMLElement;
    const card = panel.closest(".rounded-card") as HTMLElement;
    expect(card).not.toBeNull();
    expect(title.closest("section")).toContainElement(card);
    expect(panel.querySelector(".octo-label")).toBeNull();
  });

  describe("with a key saved for a listed provider (#1405)", () => {
    afterEach(() => {
      vi.mocked(ipc.getSettings).mockResolvedValue({} as never);
    });

    it("doesn't offer a key field for a provider the pane shows set up", async () => {
      vi.mocked(ipc.getSettings).mockResolvedValue({ providerKeys: { anthropic: "sk-ant-saved" } } as never);
      useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false });
      detect.mockResolvedValue(empty(null));
      const { container } = render(<ModelsPane />);
      await screen.findByText("claude-sonnet-5-5");
      await waitFor(() => expect(useConnectionStore.getState().report).not.toBeNull());
      const panel = container.querySelector('[data-tour="connect-panel"]')!;
      await waitFor(() => expect(panel.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true"));
    });

    it("detects again once a key typed in the provider card is saved", async () => {
      useConnectionStore.setState({ phase: "idle", report: null, active: null, ready: false });
      detect.mockClear();
      detect.mockResolvedValue(empty(null));
      render(<ModelsPane />);
      await screen.findByText("claude-sonnet-5-5");
      await waitFor(() => expect(detect).toHaveBeenCalledTimes(1));
      fireEvent.change(screen.getByPlaceholderText("API key"), { target: { value: "sk-ant-new" } });
      fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(detect).toHaveBeenCalledTimes(2));
    });
  });
});
