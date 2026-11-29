import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import {
  GENESIS_CTA_INK_PRIMED,
  GENESIS_CTA_INK_RECEDED,
  GENESIS_LINK_CLASS,
  GenesisPrompt,
} from "./GenesisPrompt";
import { composite, contrastRatio, hexToRgb } from "../lib/contrast";
import { PROVENANCE_LINE, STEP_BY_STEP_TITLE, USE_THAT_KEY_TITLE } from "../lib/connections";
import type { ConnectionCandidate, ConnectionId, Connections } from "../lib/ipc";
// `?raw`, as in lib/themePalette.drift.test.ts: the real palettes, not a copy.
import themeRs from "../../src-tauri/src/theme.rs?raw";

vi.mock("../lib/ipc", () => ({
  ipc: {
    listProviders: vi.fn(),
    getSettings: vi.fn(),
    saveProviders: vi.fn(),
    saveSettings: vi.fn(),
    getDefaultProviders: vi.fn(),
    listModels: vi.fn(),
    detectConnections: vi.fn(),
    connectClaudeCli: vi.fn(),
    connectCodexCli: vi.fn(),
    connectEnvKey: vi.fn(),
    checkProviderKey: vi.fn(),
    chooseConnection: vi.fn(),
    addCompatibleConnection: vi.fn(),
    listProjectTemplates: vi.fn(),
    listPipelines: vi.fn(),
    connectionLineup: vi.fn(),
    estimateRunCost: vi.fn(),
    getEntitlement: vi.fn(),
    directRunUsage: vi.fn(),
    onEntitlementChanged: vi.fn(),
  },
}));
vi.mock("../lib/claudeCli", () => ({ resetClaudeCliVersionCache: vi.fn() }));

import { ipc } from "../lib/ipc";
import { useConnectionStore } from "../stores/connectionStore";
import { useProjectTemplateStore } from "../stores/projectTemplateStore";
import { usePipelineStore } from "../stores/pipelineStore";
import { useEntitlementStore } from "../stores/entitlementStore";
import { useUpgradeStore } from "../stores/upgradeStore";
import type { ProjectTemplateCard } from "../lib/projectTemplate";
const m = {
  listProviders: vi.mocked(ipc.listProviders),
  getSettings: vi.mocked(ipc.getSettings),
  saveProviders: vi.mocked(ipc.saveProviders),
  saveSettings: vi.mocked(ipc.saveSettings),
  getDefaultProviders: vi.mocked(ipc.getDefaultProviders),
  listModels: vi.mocked(ipc.listModels),
  detect: vi.mocked(ipc.detectConnections),
  connectClaudeCli: vi.mocked(ipc.connectClaudeCli),
  connectEnvKey: vi.mocked(ipc.connectEnvKey),
  checkProviderKey: vi.mocked(ipc.checkProviderKey),
  chooseConnection: vi.mocked(ipc.chooseConnection),
  addCompatibleConnection: vi.mocked(ipc.addCompatibleConnection),
  listProjectTemplates: vi.mocked(ipc.listProjectTemplates),
  listPipelines: vi.mocked(ipc.listPipelines),
  connectionLineup: vi.mocked(ipc.connectionLineup),
  estimateRunCost: vi.mocked(ipc.estimateRunCost),
  getEntitlement: vi.mocked(ipc.getEntitlement),
  directRunUsage: vi.mocked(ipc.directRunUsage),
  onEntitlementChanged: vi.mocked(ipc.onEntitlementChanged),
};

const anthropic = (enabled: boolean) => ({
  name: "anthropic", apiBase: "", apiKeyEnv: "", models: [], enabled, protocol: "anthropic", local: false,
});

function cand(id: ConnectionId, state: ConnectionCandidate["state"], extra: Partial<ConnectionCandidate> = {}): ConnectionCandidate {
  return {
    id, state, detail: null, source: null, foundBy: null,
    unattendedCapable: id !== "claude-code" && id !== "codex",
    updateTo: null, timedOut: false, models: null, ...extra,
  };
}

/** A detection report; every candidate absent unless given. */
function report(found: Partial<Record<ConnectionId, ConnectionCandidate>> = {}, extra: Partial<Connections> = {}): Connections {
  const c = (id: ConnectionId) => found[id] ?? cand(id, "absent");
  return {
    providers: [
      { provider: "claude", label: "Claude", other: false, candidates: [c("claude-code"), c("anthropic-key")] },
      { provider: "openai", label: "OpenAI", other: false, candidates: [c("codex"), c("openai-key")] },
      { provider: "ollama", label: "Ollama", other: true, candidates: [c("ollama")] },
      { provider: "deepseek", label: "DeepSeek", other: true, candidates: [c("deepseek-key")] },
      { provider: "compatible", label: "OpenAI-compatible", other: true, candidates: [c("compatible")] },
    ],
    active: null,
    git: "found",
    ...extra,
  };
}

const claudeInstalled = { "claude-code": cand("claude-code", "detected", { detail: "2.1.330", source: "cli", foundBy: "claude --version" }) };
const keyActive = (id: ConnectionId = "anthropic-key") =>
  report({ [id]: cand(id, "ready", { source: "settings" }) }, { active: { id, model: null, unattendedCapable: true } });
const cliActive = report(claudeInstalled, { active: { id: "claude-code", model: null, unattendedCapable: false } });

const brief = () => screen.getByPlaceholderText(/Describe what you want to build/i);
/** Whether the connect panel is folded away (its Reveal is aria-hidden). */
function panelHidden(container: HTMLElement): boolean {
  const panel = container.querySelector('[data-tour="connect-panel"]');
  return panel?.closest("[aria-hidden]")?.getAttribute("aria-hidden") === "true";
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useConnectionStore.setState({
    phase: "idle", report: null, active: null, ready: false, unattendedCapable: false, pending: null, error: null, connectedAt: null,
  });
  m.saveProviders.mockResolvedValue(undefined);
  m.saveSettings.mockResolvedValue(undefined);
  m.chooseConnection.mockResolvedValue(undefined);
  m.listProviders.mockResolvedValue([anthropic(false)] as never);
  m.getSettings.mockResolvedValue({ providerKeys: {} } as never);
  m.listModels.mockResolvedValue([
    { provider: "anthropic", model: { id: "claude-opus-4-8" } },
    { provider: "anthropic", model: { id: "claude-sonnet-4-6" } },
    { provider: "openai", model: { id: "gpt-5" } },
  ] as never);
  m.detect.mockResolvedValue(report());
  // No templates unless a test asks: the read fails and no row is drawn.
  useProjectTemplateStore.setState({ status: "idle", cards: [] });
  m.listProjectTemplates.mockRejectedValue(new Error("not in this test"));
  // No crews, no estimate, no plan read unless a test asks: the promise
  // still stands, on the budget's floor.
  usePipelineStore.setState({ pipelines: [], loaded: false });
  m.listPipelines.mockResolvedValue([crew("fb", "First build", 1), crew("gf", "Greenfield", 4)] as never);
  m.connectionLineup.mockRejectedValue(new Error("not in this test"));
  m.estimateRunCost.mockRejectedValue(new Error("not in this test"));
  useEntitlementStore.setState({ entitlement: { plan: "free", features: [], directRunsPerMonth: null }, usage: null, loaded: false });
  m.getEntitlement.mockRejectedValue(new Error("not in this test"));
  m.directRunUsage.mockRejectedValue(new Error("not in this test"));
  m.onEntitlementChanged.mockResolvedValue(() => {});
  useUpgradeStore.setState({ info: null });
});

describe("GenesisPrompt connect panel (#1319)", () => {
  it("says it is looking while detection runs, then shows Claude first, OpenAI second, the others folded", async () => {
    let answer!: (r: Connections) => void;
    m.detect.mockReturnValueOnce(new Promise<Connections>((r) => (answer = r)));
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("looking at what is on this Mac…");
    await act(async () => answer(report()));
    const rows = Array.from(container.querySelectorAll("[data-provider]")).map((r) => r.getAttribute("data-provider"));
    expect(rows.slice(0, 2)).toEqual(["anthropic", "openai"]);
    // Nothing found: a normal Mac, each provider shows its key field.
    expect(screen.getByLabelText("Anthropic API key")).toBeInTheDocument();
    expect(screen.getByLabelText("OpenAI API key")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Other providers/ })).toHaveAttribute("aria-expanded", "false");
    // One paragraph for both lines, so the panel stays under 160px.
    expect(container.querySelector('[data-tour="connect-provenance"]')).toHaveTextContent(
      `${PROVENANCE_LINE} Keys stay on this Mac, in ~/.octopush. No account needed.`,
    );
    expect(panelHidden(container)).toBe(false);
  });

  it("an Enter pressed before detection answers waits for it, then proceeds", async () => {
    let answer!: (r: Connections) => void;
    m.detect.mockReturnValueOnce(new Promise<Connections>((r) => (answer = r)));
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.keyDown(brief(), { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => answer(keyActive()));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toBe("a todo cli");
  });

  it("an Enter or a sketch pressed during detection on a Mac without git starts nothing", async () => {
    let answer!: (r: Connections) => void;
    m.detect.mockReturnValueOnce(new Promise<Connections>((r) => (answer = r)));
    const onSubmit = vi.fn();
    const onSketch = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} onSketch={onSketch} />);
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.keyDown(brief(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /think it through first/i }));
    await act(async () => answer({ ...keyActive(), git: "missing" }));
    expect(await screen.findByText(/git isn't installed/)).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSketch).not.toHaveBeenCalled();
    expect(screen.getByText("Set a crew on it")).toBeDisabled();
  });

  it("the sketch link pressed before detection answers waits for it too", async () => {
    let answer!: (r: Connections) => void;
    m.detect.mockReturnValueOnce(new Promise<Connections>((r) => (answer = r)));
    const onSketch = vi.fn();
    render(<GenesisPrompt onSubmit={vi.fn()} onSketch={onSketch} />);
    fireEvent.change(brief(), { target: { value: "a habit tracker" } });
    fireEvent.click(screen.getByRole("button", { name: /think it through first/i }));
    await act(async () => answer(keyActive()));
    await waitFor(() => expect(onSketch).toHaveBeenCalledWith("a habit tracker"));
  });

  it("a key Octopush already holds: no panel, the connection line with the model picker", async () => {
    m.detect.mockResolvedValue(keyActive());
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    await screen.findByLabelText("Crew model");
    expect(panelHidden(container)).toBe(true);
    expect(container.querySelector('[data-tour="genesis-connection"]')).toHaveTextContent("crew runs on");
    // change reopens the panel; nothing is lost.
    fireEvent.click(screen.getByRole("button", { name: "change" }));
    expect(panelHidden(container)).toBe(false);
  });

  it("Use Claude Code runs the sign-in check once, then folds into the step-by-step line", async () => {
    m.detect.mockResolvedValueOnce(report(claudeInstalled)).mockResolvedValue(cliActive);
    let signedIn!: (r: unknown) => void;
    m.connectClaudeCli.mockReturnValue(new Promise((r) => (signedIn = r)) as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    expect(await screen.findByText("Claude Code is installed · 2.1.330")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use Claude Code" }));
    expect(await screen.findByText("checking the sign-in…")).toBeInTheDocument();
    await act(async () =>
      signedIn({ id: "claude-code", installed: true, signIn: "signedIn", version: "2.1.330", updateTo: null, timedOut: false, signInCommand: null }),
    );
    await waitFor(() => expect(panelHidden(container)).toBe(true));
    expect(m.connectClaudeCli).toHaveBeenCalledTimes(1);
    const line = container.querySelector('[data-tour="genesis-connection"]')!;
    // The pieces sit on one line with gaps between them (no text spaces).
    expect(line.textContent?.replace(/\s+/g, "")).toBe("crewrunsonClaudeCode·stepbystep·change");
    expect(screen.getByText("· step by step")).toHaveAttribute("title", STEP_BY_STEP_TITLE);
    expect(useConnectionStore.getState().connectedAt).not.toBeNull();
  });

  it("a CLI that isn't signed in says the exact next step, and Check again runs the check again", async () => {
    m.detect.mockResolvedValue(report(claudeInstalled));
    m.connectClaudeCli.mockResolvedValue({
      id: "claude-code", installed: true, signIn: "signedOut", version: "2.1.330", updateTo: null, timedOut: false, signInCommand: "claude",
    } as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Use Claude Code" }));
    await waitFor(() =>
      expect(container.textContent).toContain("Claude Code isn't signed in. Run claude in a terminal and sign in, then check again."),
    );
    expect(screen.getByRole("button", { name: "Copy the command claude" })).toHaveAttribute("title", "Copy the command");
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(m.connectClaudeCli).toHaveBeenCalledTimes(2));
    expect(panelHidden(container)).toBe(false);
  });

  it("a key in the shell is offered by name, and copied only on its click", async () => {
    m.detect.mockResolvedValue(
      report({ "anthropic-key": cand("anthropic-key", "detected", { detail: "ANTHROPIC_API_KEY", source: "env" }) }),
    );
    m.connectEnvKey.mockResolvedValue({ verdict: "accepted", reason: null, status: 200, saved: true } as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const use = await screen.findByRole("button", { name: "Use that key" });
    expect(container.textContent).toContain("ANTHROPIC_API_KEY is set in your shell");
    expect(use).toHaveAttribute("title", USE_THAT_KEY_TITLE);
    expect(m.connectEnvKey).not.toHaveBeenCalled();
    fireEvent.click(use);
    await waitFor(() => expect(m.connectEnvKey).toHaveBeenCalledWith("anthropic"));
  });

  it("a typed key is checked, saved through the shared provider path and chosen; the promise appears, and the next click starts on it", async () => {
    const onSubmit = vi.fn();
    m.checkProviderKey.mockResolvedValue({ verdict: "accepted", reason: null, status: 200, saved: false } as never);
    render(<GenesisPrompt onSubmit={onSubmit} />);
    fireEvent.change(await screen.findByLabelText("Anthropic API key"), { target: { value: "sk-ant-yyy" } });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    m.detect.mockResolvedValue(keyActive());
    // No promise is on screen yet, so this click only saves the key (#1318):
    // a First build never starts on a budget the user hasn't seen.
    expect(document.querySelector('[data-tour="first-build-promise"]')).toBeNull();
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(m.chooseConnection).toHaveBeenCalledWith("anthropic-key"));
    expect(m.checkProviderKey).toHaveBeenCalledWith("anthropic", "sk-ant-yyy");
    expect(m.saveProviders.mock.calls[0][0].find((p) => p.name === "anthropic")?.enabled).toBe(true);
    expect(m.saveSettings.mock.calls[0][0].providerKeys.anthropic).toBe("sk-ant-yyy");
    const budget = await screen.findByLabelText("Budget for this build, in dollars");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(brief()).toHaveValue("a todo cli");
    // The second click is made on the promise and its budget.
    expect(budget).toHaveValue("1.00");
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toBe("a todo cli");
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "first_build", budgetUsd: 1 });
  });

  it("a refused key is never saved, keeps the field and the brief, and says why", async () => {
    const onSubmit = vi.fn();
    m.checkProviderKey.mockResolvedValue({ verdict: "refused", reason: "invalid x-api-key", status: 401, saved: false } as never);
    render(<GenesisPrompt onSubmit={onSubmit} />);
    fireEvent.change(await screen.findByLabelText("Anthropic API key"), { target: { value: "sk-ant-bad" } });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Anthropic refused this key: invalid x-api-key.");
    expect(m.saveProviders).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Anthropic API key")).toHaveValue("sk-ant-bad");
    expect(brief()).toHaveValue("a todo cli");
  });

  it("a key that couldn't be checked is saved, and the block says so", async () => {
    m.checkProviderKey.mockResolvedValue({ verdict: "unchecked", reason: "no answer in 10 s", status: null, saved: false } as never);
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText("Anthropic API key"), { target: { value: "sk-ant-zzz" } });
    m.detect.mockResolvedValue(keyActive());
    fireEvent.click(screen.getByRole("button", { name: "Wake the crew" }));
    expect(await screen.findByText("Saved. Couldn't check it right now.")).toBeInTheDocument();
    expect(m.saveSettings).toHaveBeenCalled();
  });

  it("with nothing connected, the CTA starts nothing: it points at the panel and keeps the brief", async () => {
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    const field = await screen.findByLabelText("Anthropic API key");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(brief()).toHaveValue("a todo cli");
  });

  it("thinking it through with only a CLI connected says Talk needs an API key; building still works", async () => {
    m.detect.mockResolvedValue(cliActive);
    const onSketch = vi.fn();
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} onSketch={onSketch} />);
    await screen.findByText("Claude Code");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByRole("button", { name: /think it through first/i }));
    expect(
      await screen.findByText("Talking it through needs an API key or a local model. Building works with Claude Code."),
    ).toBeInTheDocument();
    expect(onSketch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
  });

  it("git missing is said plainly, and the CTA waits for it", async () => {
    m.detect.mockResolvedValue({ ...keyActive(), git: "missing" });
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    await screen.findByText(/git isn't installed/);
    expect(screen.getByText("xcode-select --install")).toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    const cta = screen.getByText("Set a crew on it");
    expect(cta).toBeDisabled();
    expect(cta).toHaveAttribute("title", "A project needs git");
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(m.detect).toHaveBeenCalledTimes(2));
  });

  it("Other providers unfolds, names a detection in its header, and connects Ollama on its model", async () => {
    m.detect.mockResolvedValue(
      report({ ollama: cand("ollama", "detected", { detail: "2 models", source: "loopback", models: ["qwen2.5-coder:7b", "llama3.3:latest"] }) }),
    );
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    const header = await screen.findByRole("button", { name: /Other providers.*Ollama is running/ });
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Ollama is running · 2 models")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use Ollama" }));
    await waitFor(() => expect(m.chooseConnection).toHaveBeenCalledWith("ollama", "qwen2.5-coder:7b"));
    // Ollama didn't say which take tools: the row says so, plainly.
    expect(screen.getByText("Tool support isn't known: Ollama didn't say which models take tools.")).toBeInTheDocument();
  });

  it("Ollama offers only models that take tools, and says which it couldn't know", async () => {
    m.detect.mockResolvedValue(
      report({
        ollama: cand("ollama", "detected", {
          detail: "3 models",
          source: "loopback",
          models: ["embed-only:latest", "coder:7b", "older:latest"],
          takesTools: { "embed-only:latest": false, "coder:7b": true },
        }),
      }),
    );
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /Other providers/ }));
    expect(screen.getByText("Ollama is running · 2 models")).toBeInTheDocument();
    expect(
      screen.getByText("Only models that take tools are offered: 1 of 3 doesn't. Tool support isn't known for 1 of them: Ollama didn't say."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use Ollama" }));
    // The first offered model, never the one Ollama said takes no tools.
    await waitFor(() => expect(m.chooseConnection).toHaveBeenCalledWith("ollama", "coder:7b"));
  });

  it("an Ollama with no model that takes tools offers none, says why, and checks again", async () => {
    m.detect.mockResolvedValue(
      report({
        ollama: cand("ollama", "detected", {
          detail: "1 model",
          source: "loopback",
          models: ["embed-only:latest"],
          takesTools: { "embed-only:latest": false },
        }),
      }),
    );
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /Other providers/ }));
    expect(screen.getByText("Its one model doesn't take tools, and a crew needs them. Pull one that does, then check again.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use Ollama" })).toBeNull();
    const calls = m.detect.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(m.detect.mock.calls.length).toBe(calls + 1));
  });

  it("an OpenAI-compatible server is added from its base URL, key and model, then folds into the line", async () => {
    const added = report(
      { compatible: cand("compatible", "ready", { detail: "example.com", source: "settings" }) },
      { active: { id: "compatible", model: "my-model", unattendedCapable: true } },
    );
    m.addCompatibleConnection.mockImplementation(async () => {
      m.detect.mockResolvedValue(added);
      return { name: "example.com", check: { verdict: "accepted", reason: null, status: 200, saved: true }, saved: true };
    });
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.change(brief(), { target: { value: "a tiny wiki" } });
    fireEvent.click(await screen.findByRole("button", { name: /Other providers/ }));
    const open = screen.getByRole("button", { name: "Add its base URL" });
    fireEvent.click(open);
    expect(open).toHaveAttribute("aria-expanded", "true");
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://api.example.com/v1" } });
    expect(screen.queryByText(/doesn't know this server's prices/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Its API key"), { target: { value: "sk-test-0000" } });
    // A key means a server Octopush can't price: it says so before the click.
    expect(screen.getByText(/doesn't know this server's prices: its cost reads unpriced until you set them/)).toBeInTheDocument();
    expect(screen.queryByText(/as free/)).toBeNull();
    fireEvent.change(screen.getByLabelText("The model it runs"), { target: { value: "my-model" } });
    fireEvent.click(screen.getByRole("button", { name: "Use this server" }));
    await waitFor(() => expect(m.addCompatibleConnection).toHaveBeenCalledWith("https://api.example.com/v1", "sk-test-0000", "my-model"));
    await waitFor(() => expect(panelHidden(container)).toBe(true));
    expect(screen.getByText("my-model")).toBeInTheDocument();
    expect(brief()).toHaveValue("a tiny wiki");
    expect(m.listProviders).toHaveBeenCalled();
  });

  it("a server that refuses the key adds nothing and says why; a form missing its model sends nothing", async () => {
    m.addCompatibleConnection.mockResolvedValue({
      name: "example.com",
      check: { verdict: "refused", reason: "invalid api key", status: 401, saved: false },
      saved: false,
    });
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /Other providers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add its base URL" }));
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://api.example.com/v1" } });
    fireEvent.change(screen.getByLabelText("Its API key"), { target: { value: "sk-test-0000" } });
    fireEvent.click(screen.getByRole("button", { name: "Use this server" }));
    expect(await screen.findByText("Name the model it runs.")).toBeInTheDocument();
    expect(m.addCompatibleConnection).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("The model it runs"), { target: { value: "my-model" } });
    fireEvent.keyDown(screen.getByLabelText("The model it runs"), { key: "Enter" });
    expect(await screen.findByText("example.com refused this key: invalid api key.")).toBeInTheDocument();
    expect(screen.getByLabelText("Base URL")).toHaveValue("https://api.example.com/v1");
    expect(useConnectionStore.getState().active).toBeNull();

    // The backend's own refusal (a key over plain http off this Mac) is shown as said.
    m.addCompatibleConnection.mockRejectedValue(new Error("Octopush sends a key only over https, or to this Mac."));
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "http://gpu-box.example:8000/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "Use this server" }));
    expect(await screen.findByText("Octopush sends a key only over https, or to this Mac.")).toBeInTheDocument();
  });
});

describe("GenesisPrompt pre-flight", () => {
  it("one primary CTA, in the ceremonial recipe in every state (#758)", async () => {
    render(<GenesisPrompt onSubmit={vi.fn()} onSketch={vi.fn()} />);
    await screen.findByLabelText("Anthropic API key");
    const cta = screen.getByText("Set a crew on it");
    const frame = ["font-serif", "border-[var(--brass-dim)]", "bg-[var(--brass-ghost)]"];
    const receded = () => {
      expect(cta).toHaveClass(...frame, "text-octo-sage", "disabled:text-octo-brass/50");
      expect(cta).not.toHaveClass("text-octo-brass");
      expect(cta).not.toHaveAttribute("data-primed");
    };
    const primed = () => {
      expect(cta).toHaveClass(...frame, "text-octo-brass");
      expect(cta).not.toHaveClass("text-octo-sage");
      expect(cta).toHaveAttribute("data-primed", "true");
    };
    expect(cta).toBeDisabled();
    receded();
    expect(cta.className).not.toMatch(/uppercase|font-mono|(^|\s)(disabled:)?opacity/);
    // A brief with nothing connected: clickable, receded.
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    expect(cta).toBeEnabled();
    receded();
    // Brief + a typed key: full brass ink.
    fireEvent.change(screen.getByLabelText("Anthropic API key"), { target: { value: "sk-ant-zzz" } });
    expect(cta).toHaveTextContent("Set a crew on it");
    primed();
  });

  it("connected, a brief alone gives the CTA full brass ink", async () => {
    m.detect.mockResolvedValue(keyActive());
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    await screen.findByLabelText("Crew model");
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(cta).toHaveClass("text-octo-sage"); // no brief yet
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    expect(cta).toHaveClass("border-[var(--brass-dim)]", "bg-[var(--brass-ghost)]", "text-octo-brass");
    expect(cta).not.toHaveClass("text-octo-sage");
  });

  it("a disabled genesis link drops to mute ink", async () => {
    m.detect.mockResolvedValue(keyActive());
    render(<GenesisPrompt onSubmit={vi.fn()} onSketch={vi.fn()} />);
    await screen.findByLabelText("Crew model");
    const link = screen.getByRole("button", { name: /think it through first/i });
    expect(link).toBeDisabled(); // no brief yet
    expect(link).toHaveClass("text-octo-sage", "disabled:text-octo-mute", "disabled:hover:text-octo-mute");
    expect(GENESIS_LINK_CLASS).not.toMatch(/disabled:hover:text-octo-sage/);
  });

  it("every secondary route shares one ink and one underline (#758)", () => {
    expect(GENESIS_LINK_CLASS).toMatch(/(^|\s)text-octo-sage(\s|$)/);
    expect(GENESIS_LINK_CLASS).toMatch(/hover:text-octo-ivory/);
    expect(GENESIS_LINK_CLASS).not.toMatch(/(^|\s)text-octo-ivory(\s|$)|opacity/);
  });

  it("with a key but no brief, the same CTA reads 'Wake the crew' and only saves the key", async () => {
    const onSubmit = vi.fn();
    m.checkProviderKey.mockResolvedValue({ verdict: "accepted", reason: null, status: 200, saved: false } as never);
    render(<GenesisPrompt onSubmit={onSubmit} />);
    fireEvent.change(await screen.findByLabelText("Anthropic API key"), { target: { value: "sk-ant-zzz" } });
    const cta = screen.getByRole("button", { name: "Wake the crew" });
    expect(cta).toHaveClass("bg-[var(--brass-ghost)]", "text-octo-brass");
    expect(cta).toHaveAttribute("data-primed", "true");
    m.detect.mockResolvedValue(keyActive());
    fireEvent.click(cta);
    await waitFor(() => expect(m.saveProviders).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Set a crew on it" })).toBeInTheDocument());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("host links share one quiet line with 'or think it through first'", async () => {
    render(
      <GenesisPrompt
        onSubmit={vi.fn()}
        onSketch={vi.fn()}
        links={[<button key="a" type="button">Begin a new study</button>]}
      />,
    );
    const sketch = screen.getByRole("button", { name: /think it through first/i });
    const study = screen.getByRole("button", { name: "Begin a new study" });
    expect(sketch.parentElement).toBe(study.parentElement);
    await screen.findByLabelText("Anthropic API key");
  });

  it("'or think it through first' reads as a link, like its siblings", async () => {
    render(<GenesisPrompt onSubmit={vi.fn()} onSketch={vi.fn()} />);
    const link = screen.getByRole("button", { name: /think it through first/i });
    expect(link).toHaveClass("underline", "text-octo-sage");
    expect(link).not.toHaveClass("text-octo-mute", "text-octo-ivory");
    await screen.findByLabelText("Anthropic API key");
  });

  it("a connected user can pick a model, which is passed to onSubmit", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await screen.findByLabelText("Crew model");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    // Default (no explicit pick) → null model: the lineup as it is.
    expect(onSubmit.mock.calls[0][2]).toBeNull();
  });
});

describe("GenesisPrompt CTA contrast (#818)", () => {
  /** One built-in theme's colours, read from theme.rs (the drift gate in
   *  lib/themePalette.drift.test.ts keeps that literal list in one shape). */
  function theme(name: string): Record<string, string> {
    const start = themeRs.indexOf(`name: "${name}".into(),`);
    expect(start, `${name} must exist in theme.rs`).toBeGreaterThan(-1);
    const block = themeRs.slice(start, themeRs.indexOf("},", start));
    return Object.fromEntries(
      [...block.matchAll(/^\s*([a-z_0-9]+): "(#[0-9a-fA-F]{6})"\.into\(\),/gm)].map((x) => [x[1], x[2]]),
    );
  }
  const FIELD: Record<string, string> = { brass: "accent", sage: "text_dim", mute: "text_muted", ivory: "text" };
  /** The resting (unprefixed) `text-octo-<token>[/alpha]` of an ink constant. */
  function restingInk(ink: string): { token: string; alpha: number } {
    const m = ink.match(/(?:^|\s)text-octo-([a-z]+)(?:\/(\d+))?(?=\s|$)/);
    expect(m, `a resting ink in "${ink}"`).not.toBeNull();
    return { token: m![1], alpha: m![2] ? Number(m![2]) / 100 : 1 };
  }

  for (const name of ["atelier", "vellum"]) {
    for (const [label, ink] of [
      ["receded (a brief, no key)", GENESIS_CTA_INK_RECEDED],
      ["primed", GENESIS_CTA_INK_PRIMED],
    ] as const) {
      it(`the enabled ${label} ink clears AA on the brass-ghost frame in ${name}`, () => {
        const t = theme(name);
        const accent = hexToRgb(t.accent)!;
        const { token, alpha } = restingInk(ink);
        // Welcome sits on the canvas ground, New project on a panel.
        for (const ground of [t.bg, t.panel]) {
          const frame = composite(accent, 0.08, hexToRgb(ground)!); // --brass-ghost
          const text = composite(hexToRgb(t[FIELD[token]])!, alpha, frame);
          expect(contrastRatio(text, frame), `${token}/${alpha} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
      });
    }
  }

  it("disabled stays visibly different from the enabled receded ink", () => {
    const disabled = GENESIS_CTA_INK_RECEDED.match(/(?:^|\s)disabled:text-octo-([a-z]+(?:\/\d+)?)(?=\s|$)/);
    expect(disabled).not.toBeNull();
    const { token, alpha } = restingInk(GENESIS_CTA_INK_RECEDED);
    expect(disabled![1]).not.toBe(alpha === 1 ? token : `${token}/${alpha * 100}`);
  });
});

/** The four bundled templates as the gallery reads them; Node.js absent. */
function cards(node = false): ProjectTemplateCard[] {
  const card = (
    id: string, name: string, endsWith: string, question: string, sampleSubject: string, icon: ProjectTemplateCard["icon"],
    needs: string[][], needsLine: string | null,
  ): ProjectTemplateCard => {
    const variants = needs.map((n) => ({ needs: n, ready: n.every((p) => p !== "node" || node), previewKind: "output" as const }));
    return { id, name, endsWith, question, sampleSubject, icon, variants, ready: variants.some((v) => v.ready), needsLine };
  };
  return [
    card("landing-page", "Landing page", "a page you can open", "What is the page for?", "a neighbourhood bakery", "panel-top", [[]], null),
    card("cli-tool", "CLI tool", "its help, run for you", "What should the tool do?", "tally the lines of a text file", "square-terminal", [["node"]], "needs Node.js"),
    card("rest-api", "REST API", "a local server you can call", "What does the API serve?", "a reading list", "server", [["node"]], "needs Node.js"),
    card("data-script", "Data script", "a report from sample data", "What should the report show?", "sales by month", "table", [["node"]], "needs Node.js"),
  ];
}

const ticket = (name: RegExp) => screen.getByRole("radio", { name });

describe("GenesisPrompt templates (#1320)", () => {
  it("draws four tickets in order under one eyebrow; a missing toolchain is mute, out of reach, and says what it needs", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(false));
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const group = await screen.findByRole("radiogroup", { name: "or start from a template" });
    expect(container.querySelector('[data-tour="genesis-templates"]')).toContainElement(group);
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("data-template"))).toEqual(["landing-page", "cli-tool", "rest-api", "data-script"]);
    expect(ticket(/Landing page/)).toHaveTextContent("ends with a page you can open");
    expect(ticket(/Landing page/)).toHaveAttribute("tabindex", "0");
    const api = ticket(/REST API/);
    expect(api).toHaveTextContent("needs Node.js");
    expect(api).toHaveAttribute("aria-disabled", "true");
    expect(api).toHaveAttribute("tabindex", "-1");
    expect(api).toHaveAttribute("title", "Needs Node.js, which isn't installed");
    expect(api).toHaveClass("text-octo-mute");
    fireEvent.click(api);
    expect(api).toHaveAttribute("aria-checked", "false");
    expect(container.querySelector('[data-tour="genesis-template-chip"]')).toBeNull();
    // No ticket wears the selected skin until one is chosen.
    for (const r of radios) expect(r).not.toHaveClass("bg-[var(--brass-ghost)]", "border-[color:var(--brass-dim)]");
    // Every ticket's icon is drawn for its name, and the ticket says it in words.
    expect(ticket(/Landing page/)).toHaveAttribute("title", "Start from the Landing page template: it ends with a page you can open");
  });

  it("holds four placeholders while the tickets are read, and draws no row when the read fails", async () => {
    let answer!: (c: ProjectTemplateCard[]) => void;
    m.listProjectTemplates.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const { container, unmount } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const group = await screen.findByRole("radiogroup");
    expect(group).toHaveAttribute("aria-busy", "true");
    expect(group.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
    await act(async () => answer(cards(true)));
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    unmount();
    useProjectTemplateStore.setState({ status: "idle", cards: [] });
    m.listProjectTemplates.mockRejectedValue(new Error("unreadable"));
    const again = render(<GenesisPrompt onSubmit={vi.fn()} />);
    await waitFor(() => expect(useProjectTemplateStore.getState().status).toBe("failed"));
    expect(again.container.querySelector('[data-tour="genesis-templates"]')).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(container.querySelector('[data-tour="genesis-templates"]')).toBeNull();
  });

  it("a ticket primes the block: chip, question, the template's end in the promise, the CTA ready with no words; clearing keeps what was typed", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    m.detect.mockResolvedValue(keyActive());
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    await screen.findByLabelText("Crew model");
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(cta).toBeDisabled();
    fireEvent.click(await screen.findByRole("radio", { name: /Landing page/ }));
    expect(ticket(/Landing page/)).toHaveAttribute("aria-checked", "true");
    expect(ticket(/Landing page/)).toHaveClass("border-[color:var(--brass-dim)]", "bg-[var(--brass-ghost)]");
    const chip = container.querySelector('[data-tour="genesis-template-chip"]');
    expect(chip).toHaveTextContent("template · landing page");
    expect(chip).toHaveClass("octo-pop-in");
    const prompt = screen.getByLabelText("What do you want to build");
    expect(prompt).toHaveAttribute("placeholder", "What is the page for? e.g. a neighbourhood bakery");
    expect(prompt).toHaveFocus();
    // Connected on a key: the template's end is the promise's first clause.
    const promise = container.querySelector('[data-tour="first-build-promise"]')!;
    await waitFor(() => expect(promise).toHaveTextContent("Ends witha page you can open"));
    expect(cta).toBeEnabled();
    expect(cta).toHaveAttribute("data-primed", "true");
    expect(screen.getByLabelText("Project name")).toHaveValue("landing-page-neighbourhood-bakery");
    fireEvent.change(prompt, { target: { value: "a sample shop" } });
    expect(screen.getByLabelText("Project name")).toHaveValue("landing-page-sample-shop");
    const clear = screen.getByRole("button", { name: "Clear the template" });
    clear.focus();
    fireEvent.click(clear);
    expect(container.querySelector('[data-tour="genesis-template-chip"]')).toBeNull();
    // The chip goes, and focus goes back to the prompt rather than the page.
    expect(prompt).toHaveFocus();
    expect(prompt).toHaveValue("a sample shop");
    expect(prompt).toHaveAttribute("placeholder", "Describe what you want to build…");
    expect(ticket(/Landing page/)).toHaveAttribute("aria-checked", "false");
  });

  it("Escape clears the template from the prompt or the tickets; the arrows move between tickets that can be chosen", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(false));
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const landing = await screen.findByRole("radio", { name: /Landing page/ });
    // Only the landing page can be chosen here: the arrows stay on it.
    landing.focus();
    fireEvent.keyDown(landing, { key: "ArrowRight" });
    expect(landing).toHaveFocus();
    fireEvent.click(landing);
    const prompt = screen.getByLabelText("What do you want to build");
    fireEvent.keyDown(prompt, { key: "Escape" });
    expect(container.querySelector('[data-tour="genesis-template-chip"]')).toBeNull();
    fireEvent.click(landing);
    expect(container.querySelector('[data-tour="genesis-template-chip"]')).not.toBeNull();
    fireEvent.keyDown(landing, { key: "Escape" });
    expect(container.querySelector('[data-tour="genesis-template-chip"]')).toBeNull();
    // Choosing the chosen ticket again clears it too.
    fireEvent.click(landing);
    fireEvent.click(landing);
    expect(landing).toHaveAttribute("aria-checked", "false");
  });

  it("the arrows wrap across every ticket that can be chosen", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    const landing = await screen.findByRole("radio", { name: /Landing page/ });
    landing.focus();
    fireEvent.keyDown(landing, { key: "ArrowRight" });
    expect(ticket(/CLI tool/)).toHaveFocus();
    expect(ticket(/CLI tool/)).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(ticket(/CLI tool/), { key: "ArrowLeft" });
    fireEvent.keyDown(landing, { key: "ArrowLeft" });
    expect(ticket(/Data script/)).toHaveFocus();
  });

  it("submits the template's id and the user's words, even none, and never a brief", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await screen.findByLabelText("Crew model");
    fireEvent.click(await screen.findByRole("radio", { name: /REST API/ }));
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]).toEqual([
      "", "rest-api-reading-list", null, { id: "rest-api", subject: "" }, { kind: "first_build", budgetUsd: 1 },
    ]);
    fireEvent.change(screen.getByLabelText("What do you want to build"), { target: { value: "a recipe box" } });
    fireEvent.keyDown(screen.getByLabelText("What do you want to build"), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][3]).toEqual({ id: "rest-api", subject: "a recipe box" });
  });

  it("without a template, the block submits as before", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await screen.findByLabelText("Crew model");
    await screen.findByRole("radio", { name: /Landing page/ });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][3]).toBeNull();
    expect(container_promise()).toHaveTextContent("Ends witha first working slice");
  });
});

const container_promise = () => document.querySelector('[data-tour="first-build-promise"]');

/** A builtin crew as the catalog lists it: `gates` of its stages gated. */
function crew(id: string, name: string, gates: number) {
  const stages = Array.from({ length: 5 }, (_, i) => ({ position: i, substrate: "api", checkpoint: i < gates }));
  return { pipeline: { id, name, isBuiltin: true }, stages };
}
const ESTIMATE = {
  estimateUsd: 0.6, baselineUsd: 0, lowUsd: 0.3, highUsd: 0.9, confidence: "rough",
  perStage: [{ position: 0, role: "plan", effort: null, model: "m", lowUsd: 0.3, highUsd: 0.9, samples: 0, rough: true }],
};

describe("GenesisPrompt promise strip (#1318, B3)", () => {

  it("connected on a key, promises a First build: three clauses, a budget from the estimate, the consent behind Runs in", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.connectionLineup.mockResolvedValue([{ position: 0, model: "claude-sonnet-4-6", substrate: "api" }] as never);
    m.estimateRunCost.mockResolvedValue(ESTIMATE as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const budget = await screen.findByLabelText("Budget for this build, in dollars");
    await waitFor(() => expect(budget).toHaveValue("2.00"));
    expect(m.estimateRunCost).toHaveBeenCalledWith("fb", [[0, "claude-sonnet-4-6"]], [[0, "api"]]);
    const promise = container.querySelector('[data-tour="first-build-promise"]')!;
    expect(promise).toHaveClass("octo-fade-in");
    expect(screen.getByText("A crew builds it on its own. You decide at the end.")).toBeInTheDocument();
    for (const clause of ["Ends with", "At most", "Runs in"]) expect(screen.getByText(clause)).toBeInTheDocument();
    expect(screen.getByText("a first working slice")).toHaveAttribute("title", "Octopush will look for a way to run it and say so plainly if it finds none.");
    expect(screen.getByText("est. $0.30–$0.90")).toBeInTheDocument();
    expect(screen.getByText("· rough")).toHaveAttribute("title", expect.stringContaining("Fewer than 3 past runs"));
    // The consent is the disclosure behind Runs in.
    const runsIn = screen.getByRole("button", { name: /a sandbox on this Mac/ });
    expect(runsIn).toHaveAttribute("aria-expanded", "false");
    const consent = container.querySelector('[data-tour="first-build-consent"]')!;
    expect(consent.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(runsIn);
    expect(runsIn).toHaveAttribute("aria-expanded", "true");
    expect(consent.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "false");
    expect(consent.querySelectorAll("li")).toHaveLength(6);
    expect(consent).toHaveTextContent("It can't read your keys, tokens or keychains outside the project folder.");
    expect(consent).toHaveTextContent("If you run a local proxy or Docker's TCP API, they can reach it. Model calls go to Anthropic, as always.");
    // The gated promise line is folded away.
    expect(screen.getByText(/you direct every gate/).closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
  });

  it("the budget is required; under the estimate it says the crew will stop and ask; the CTA starts a First build on it", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.estimateRunCost.mockResolvedValue(ESTIMATE as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    const budget = await screen.findByLabelText("Budget for this build, in dollars");
    await waitFor(() => expect(budget).toHaveValue("2.00"));
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    fireEvent.change(budget, { target: { value: "" } });
    expect(cta).toBeDisabled();
    expect(cta).toHaveAttribute("title", "A first build needs a budget");
    expect(budget).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(budget, { target: { value: "0.10" } });
    expect(cta).toBeEnabled();
    expect(screen.getByText("Under the estimate. The crew will stop when it is spent and ask you.")).toBeInTheDocument();
    fireEvent.change(budget, { target: { value: "1.50" } });
    expect(screen.queryByText(/Under the estimate/)).not.toBeInTheDocument();
    fireEvent.click(cta);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "first_build", budgetUsd: 1.5 });
  });

  it("an estimate that can't be made says so, and the budget is the floor", async () => {
    m.detect.mockResolvedValue(keyActive());
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    expect(await screen.findByText("est. unavailable")).toBeInTheDocument();
    expect(screen.getByLabelText("Budget for this build, in dollars")).toHaveValue("1.00");
  });

  it("a local model costs nothing to estimate, and the budget is the floor", async () => {
    m.detect.mockResolvedValue(report({}, { active: { id: "ollama", model: "qwen2.5-coder:7b", unattendedCapable: true } }));
    m.estimateRunCost.mockResolvedValue({ estimateUsd: 0, baselineUsd: 0, lowUsd: 0, highUsd: 0, perStage: [{ position: 0, role: "plan", effort: null, model: "q", lowUsd: 0, highUsd: 0, samples: 3, rough: false }] } as never);
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    expect(await screen.findByText("local model · est. $0.00")).toBeInTheDocument();
    expect(screen.getByLabelText("Budget for this build, in dollars")).toHaveValue("1.00");
    fireEvent.click(screen.getByRole("button", { name: /a sandbox on this Mac/ }));
    expect(screen.getByText(/Model calls go to Ollama on this Mac, as always\./)).toBeInTheDocument();
  });

  it("or direct every gate stages the gated crew, with the budget", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await screen.findByLabelText("Budget for this build, in dollars");
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    fireEvent.click(screen.getByRole("button", { name: "or direct every gate" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("a model Octopush can't price makes the build step by step, with no budget", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.estimateRunCost.mockResolvedValue({ ...ESTIMATE, unpricedStages: 1, unpricedModels: ["mystery-1"] } as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByText("Octopush can't price one of these models, so it can't hold a budget. You will approve each stage.")).toBeInTheDocument();
    expect(await screen.findByText("A crew builds it step by step. You approve each stage.")).toBeInTheDocument();
    expect(screen.getByText("step by step")).toBeInTheDocument();
    expect(screen.queryByLabelText("Budget for this build, in dollars")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /a sandbox on this Mac/ })).not.toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: null });
  });

  it("a CLI sign-in builds step by step: a sandbox for writes, the gated crew's approvals, its sandbox's facts only", async () => {
    m.detect.mockResolvedValue(cliActive);
    const onSubmit = vi.fn();
    const { container } = render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByText("A crew builds it step by step. You approve each stage.")).toBeInTheDocument();
    expect(await screen.findByText("4 approvals")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /a sandbox for writes/ }));
    const consent = container.querySelector('[data-tour="first-build-consent"]')!;
    expect(consent.querySelectorAll("li")).toHaveLength(3);
    expect(consent).toHaveTextContent("Writes stay in the project folder, temp files, the build's cache and Claude Code's session records.");
    expect(consent).toHaveTextContent("With a CLI sign-in, reads and the network are not confined. So the crew stops after each stage and you approve it.");
    expect(consent).not.toHaveTextContent("keychains");
    expect(screen.queryByRole("button", { name: "or direct every gate" })).not.toBeInTheDocument();
    // The link opens the connect panel.
    fireEvent.click(screen.getByRole("button", { name: "add an API key to let it build on its own" }));
    expect(panelHidden(container)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "keep Claude Code" }));
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("a key added from a CLI sign-in's promise is saved first; the First build starts only on the next click", async () => {
    m.detect.mockResolvedValue(cliActive);
    m.checkProviderKey.mockResolvedValue({ verdict: "accepted", reason: null, status: 200, saved: false } as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    fireEvent.click(await screen.findByRole("button", { name: "add an API key to let it build on its own" }));
    // Claude's row offers the CLI first; its key field is one click away.
    fireEvent.click(screen.getAllByRole("button", { name: "or paste a key" })[0]);
    fireEvent.change(await screen.findByLabelText("Anthropic API key"), { target: { value: "sk-ant-zzz" } });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    m.detect.mockResolvedValue(keyActive());
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(m.chooseConnection).toHaveBeenCalledWith("anthropic-key"));
    expect(await screen.findByText("A crew builds it on its own. You decide at the end.")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "first_build", budgetUsd: 1 });
  });

  it("a promise made for another connection never starts a First build", async () => {
    // The strip showed a CLI's step-by-step promise; the connection changed
    // under the click (detection answered): the gated crew is staged.
    m.detect.mockResolvedValue(cliActive);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await screen.findByText("4 approvals");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    useConnectionStore.setState({ active: { id: "anthropic-key", model: null, unattendedCapable: true } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4].kind).toBe("gated");
  });

  it("with Free's runs used up, a step-by-step crew can still be staged at the launcher", async () => {
    m.detect.mockResolvedValue(cliActive);
    m.getEntitlement.mockResolvedValue({ plan: "free", features: [], directRunsPerMonth: 25 } as never);
    m.directRunUsage.mockResolvedValue({ used: 25, limit: 25, remaining: 0 } as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByRole("button", { name: "Monthly Direct runs are used up." })).toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(cta).toBeEnabled();
    fireEvent.click(cta);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("on Free, counts this run against the month's cap; used up, the CTA waits and the line opens the plans", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.getEntitlement.mockResolvedValue({ plan: "free", features: [], directRunsPerMonth: 25 } as never);
    m.directRunUsage.mockResolvedValue({ used: 0, limit: 25, remaining: 25 } as never);
    const { unmount } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    expect(await screen.findByText("1 of your 25 Free runs this month")).toBeInTheDocument();
    unmount();

    useEntitlementStore.setState({ loaded: false, usage: null });
    m.directRunUsage.mockResolvedValue({ used: 25, limit: 25, remaining: 0 } as never);
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    const usedUp = await screen.findByRole("button", { name: "Monthly Direct runs are used up." });
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(cta).toBeDisabled();
    expect(cta).toHaveAttribute("title", "Monthly Direct runs are used up.");
    fireEvent.click(usedUp);
    expect(useUpgradeStore.getState().info).toEqual({ feature: "direct.unlimited", used: 25, limit: 25 });
  });

  it("with no First build crew in the catalog, the CTA stages the gated crew", async () => {
    m.listPipelines.mockResolvedValue([crew("gf", "Greenfield", 4)] as never);
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByText("4 approvals")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /a sandbox on this Mac/ })).not.toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("with nothing connected, no promise strip: the gated promise line stays", async () => {
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    await screen.findByLabelText("Anthropic API key");
    expect(document.querySelector('[data-tour="first-build-promise"]')).toBeNull();
    expect(screen.getByText("A crew scaffolds it and ships a first working slice — you direct every gate.")).toBeInTheDocument();
  });
});
