import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import {
  GENESIS_CTA_INK_PRIMED,
  GENESIS_CTA_INK_RECEDED,
  GENESIS_ACTION_CLASS,
  GenesisPrompt,
} from "./GenesisPrompt";
import { HINT_CLI, HINT_CONNECT, HINT_GATES, HINT_OWN, HINT_TALK, TALK_NEEDS_API } from "../lib/genesisDesk";
import { composite, contrastRatio, hexToRgb } from "../lib/contrast";
import { PROVENANCE_LINE, STEP_BY_STEP_TITLE, USE_THAT_KEY_TITLE } from "../lib/connections";
import type { ConnectionCandidate, ConnectionId, Connections } from "../lib/ipc";
import { SEGMENT_TRAY } from "./controls/SegmentedControl";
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

const brief = () => screen.getByLabelText(/^What do you want to (build|think through)$/);
/** A way to begin, in the radiogroup above the desk. */
const mode = (name: string) => within(screen.getByRole("radiogroup", { name: "How to begin" })).getByRole("radio", { name });
/** A fact on the desk's bar: its button, once the block is connected. */
const fact = (label: string) => screen.findByRole("button", { name: new RegExp(`^${label}: `) });
/** Open a fact's popover and return it. */
async function openFact(label: string): Promise<HTMLElement> {
  const button = await fact(label);
  if (button.getAttribute("aria-expanded") !== "true") fireEvent.click(button);
  return screen.getByRole("dialog");
}
/** The budget field, in the At most popover. */
async function budgetField(): Promise<HTMLElement> {
  await openFact("At most");
  return screen.getByLabelText("Budget for this build, in dollars");
}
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
    fireEvent.click(mode("Think it through"));
    fireEvent.click(screen.getByRole("button", { name: "Think it through" }));
    await act(async () => answer({ ...keyActive(), git: "missing" }));
    expect(await screen.findByText(/git isn't installed/)).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSketch).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Think it through" })).toBeDisabled();
  });

  it("thinking it through pressed before detection answers waits for it too", async () => {
    let answer!: (r: Connections) => void;
    m.detect.mockReturnValueOnce(new Promise<Connections>((r) => (answer = r)));
    const onSketch = vi.fn();
    render(<GenesisPrompt onSubmit={vi.fn()} onSketch={onSketch} />);
    fireEvent.click(mode("Think it through"));
    fireEvent.change(brief(), { target: { value: "a habit tracker" } });
    fireEvent.click(screen.getByRole("button", { name: "Think it through" }));
    await act(async () => answer(keyActive()));
    await waitFor(() => expect(onSketch).toHaveBeenCalledWith("a habit tracker", "habit-tracker", null));
  });

  it("a key Octopush already holds: no panel, the Runs on fact with the connection and the model picker", async () => {
    m.detect.mockResolvedValue(
      report(
        { "anthropic-key": cand("anthropic-key", "ready", { source: "settings" }), "openai-key": cand("openai-key", "ready", { source: "settings" }) },
        { active: { id: "anthropic-key", model: null, unattendedCapable: true } },
      ),
    );
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const runsOn = await fact("Runs on");
    expect(panelHidden(container)).toBe(true);
    expect(container.querySelector('[data-tour="genesis-connection"]')).toBe(runsOn);
    expect(runsOn).toHaveTextContent("Runs onAnthropic key");
    expect(runsOn).toHaveAttribute("aria-expanded", "false");
    // The popover lists the real connections, a check on the chosen one.
    const pop = await openFact("Runs on");
    expect(pop).toHaveClass("octo-menu-enter");
    expect(pop).toHaveAccessibleName("Crew runs on");
    const options = within(pop).getAllByRole("radio");
    expect(options.map((o) => [o.textContent, o.getAttribute("aria-checked")])).toEqual([
      ["Anthropic · API keyCan build on its own.", "true"],
      ["OpenAI · API keyCan build on its own.", "false"],
    ]);
    expect(await within(pop).findByLabelText("Crew model")).toBeInTheDocument();
    // One tab stop, the chosen one; the arrows move between them (and wrap)
    // without choosing, since choosing acts at once.
    expect(options.map((o) => o.getAttribute("tabindex"))).toEqual(["0", "-1"]);
    options[0].focus();
    fireEvent.keyDown(options[0], { key: "ArrowDown" });
    expect(options[1]).toHaveFocus();
    expect(options.map((o) => o.getAttribute("tabindex"))).toEqual(["-1", "0"]);
    fireEvent.keyDown(options[1], { key: "ArrowDown" });
    expect(options[0]).toHaveFocus();
    fireEvent.keyDown(options[0], { key: "ArrowUp" });
    expect(options[1]).toHaveFocus();
    expect(m.chooseConnection).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // Another one is one click (or Space) away.
    fireEvent.click(options[1]);
    await waitFor(() => expect(m.chooseConnection).toHaveBeenCalledWith("openai-key", null));
    expect(screen.queryByRole("dialog")).toBeNull();
    // Connect another reopens the panel; nothing is lost.
    await openFact("Runs on");
    fireEvent.click(screen.getByRole("button", { name: "Connect another" }));
    expect(panelHidden(container)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /^Keep / }));
    expect(panelHidden(container)).toBe(true);
  });

  it("Use Claude Code runs the sign-in check once, then folds into the facts, step by step", async () => {
    m.detect.mockResolvedValueOnce(report(claudeInstalled)).mockResolvedValue(cliActive);
    let signedIn!: (r: unknown) => void;
    m.connectClaudeCli.mockReturnValue(new Promise((r) => (signedIn = r)) as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const installed = await screen.findByTitle("Claude Code is installed · 2.1.330");
    expect(installed).toHaveTextContent("Claude Code is installed · 2.1.330");
    // The sentence is sans; only the version is mono (#1555).
    expect(installed).toHaveClass("font-sans");
    expect([...installed.querySelectorAll(".font-mono")].map((el) => el.textContent)).toEqual(["2.1.330"]);
    fireEvent.click(screen.getByRole("button", { name: "Use Claude Code" }));
    expect(await screen.findByText("checking the sign-in…")).toBeInTheDocument();
    await act(async () =>
      signedIn({ id: "claude-code", installed: true, signIn: "signedIn", version: "2.1.330", updateTo: null, timedOut: false, signInCommand: null }),
    );
    await waitFor(() => expect(panelHidden(container)).toBe(true));
    expect(m.connectClaudeCli).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-tour="genesis-connection"]')).toHaveTextContent("Runs onClaude Code");
    // A CLI sign-in can't build on its own: that mode is off and says why,
    // step by step is the one in effect, and the helper line offers a key.
    expect(mode("A crew, on its own")).toHaveAttribute("aria-disabled", "true");
    expect(mode("A crew, on its own")).toHaveAttribute("title", STEP_BY_STEP_TITLE);
    expect(mode("Step by step")).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByText(HINT_CLI)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add an API key" })).toBeInTheDocument();
    expect(useConnectionStore.getState().connectedAt).not.toBeNull();
  });

  it("a CLI that isn't signed in says the exact next step, and Check again runs the check again", async () => {
    m.detect.mockResolvedValue(report(claudeInstalled));
    m.connectClaudeCli.mockResolvedValue({
      id: "claude-code", installed: true, signIn: "signedOut", version: "2.1.330", updateTo: null, timedOut: false, signInCommand: "claude auth login",
    } as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Use Claude Code" }));
    await waitFor(() =>
      expect(container.textContent).toContain("Claude Code isn't signed in. Run claude auth login in a terminal and sign in, then check again."),
    );
    expect(screen.getByRole("button", { name: "Copy the command claude auth login" })).toHaveAttribute("title", "Copy the command");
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
    // The promise appears on the bar: its budget and its sandbox.
    expect(await fact("At most")).toHaveTextContent("At most$1.00");
    expect(await fact("Runs in")).toHaveTextContent("Runs ina sandbox on this Mac");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(brief()).toHaveValue("a todo cli");
    // The second click is made on the promise and its budget.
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

  it("with only a CLI connected, thinking it through is off and says it needs an API key; building still works", async () => {
    m.detect.mockResolvedValue(cliActive);
    const onSketch = vi.fn();
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} onSketch={onSketch} />);
    await fact("Runs on");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    const talk = mode("Think it through");
    expect(talk).toHaveAttribute("aria-disabled", "true");
    expect(talk).toHaveAttribute("title", TALK_NEEDS_API);
    fireEvent.click(talk);
    expect(talk).toHaveAttribute("aria-checked", "false");
    expect(mode("Step by step")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByText("Begin step by step"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSketch).not.toHaveBeenCalled();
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
    await fact("Runs on");
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(cta).toHaveClass("text-octo-sage"); // no brief yet
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    expect(cta).toHaveClass("border-[var(--brass-dim)]", "bg-[var(--brass-ghost)]", "text-octo-brass");
    expect(cta).not.toHaveClass("text-octo-sage");
  });

  it("no underlined text link remains in the block: every secondary route is a quiet framed action (#1341)", async () => {
    m.detect.mockResolvedValue(report(claudeInstalled));
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} onSketch={vi.fn()} />);
    const use = await screen.findByRole("button", { name: "Use Claude Code" });
    expect(use).toHaveClass("rounded-md", "border", "border-octo-hairline", "font-serif", "text-octo-sage");
    expect(GENESIS_ACTION_CLASS).toMatch(/(^|\s)text-octo-sage(\s|$)/);
    expect(GENESIS_ACTION_CLASS).toMatch(/hover:text-octo-ivory/);
    expect(GENESIS_ACTION_CLASS).toMatch(/disabled:text-octo-mute/);
    expect(GENESIS_ACTION_CLASS).not.toMatch(/underline|rounded-full|(^|\s)(text|border|bg)-octo-brass|(^|\s)text-octo-ivory(\s|$)|opacity/);
    for (const el of Array.from(container.querySelectorAll("*"))) {
      expect(el.getAttribute("class") ?? "").not.toMatch(/(^|\s)underline(\s|$)|rounded-full/);
    }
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

  it("the host's icon actions sit on the desk's bar, before the CTA", async () => {
    render(
      <GenesisPrompt
        onSubmit={vi.fn()}
        onSketch={vi.fn()}
        actions={<button type="button" title="Open a folder from disk" aria-label="Open a folder from disk" />}
      />,
    );
    const open = screen.getByRole("button", { name: "Open a folder from disk" });
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(open.parentElement).toBe(cta.parentElement);
    expect(open.compareDocumentPosition(cta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await screen.findByLabelText("Anthropic API key");
  });

  it("a connected user can pick a model, which is passed to onSubmit", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    const pop = await openFact("Runs on");
    fireEvent.click(await within(pop).findByLabelText("Crew model"));
    fireEvent.click(await screen.findByRole("option", { name: /sonnet/i }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][2]).toBe("claude-sonnet-4-6");
  });

  it("thinking it through talks on the model picked in Runs on (#1950)", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSketch = vi.fn();
    render(<GenesisPrompt onSubmit={vi.fn()} onSketch={onSketch} />);
    fireEvent.click(mode("Think it through"));
    const pop = await openFact("Runs on");
    fireEvent.click(await within(pop).findByLabelText("Crew model"));
    fireEvent.click(await screen.findByRole("option", { name: /sonnet/i }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.change(brief(), { target: { value: "a habit tracker" } });
    fireEvent.click(screen.getByRole("button", { name: "Think it through" }));
    await waitFor(() => expect(onSketch).toHaveBeenCalledWith("a habit tracker", "habit-tracker", "claude-sonnet-4-6"));
  });

  it("with no pick, the model is null: the lineup as it is", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await fact("Runs on");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][2]).toBeNull();
  });
});

describe("GenesisPrompt desk (#1341)", () => {
  it("three ways to begin in a radiogroup: each sets the helper line, the placeholder and the CTA; the arrows move and choose", async () => {
    m.detect.mockResolvedValue(keyActive());
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} onSketch={vi.fn()} />);
    await fact("Runs on");
    const group = screen.getByRole("radiogroup", { name: "How to begin" });
    expect(container.querySelector('[data-tour="genesis-modes"]')).toBe(group);
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual(["A crew, on its own", "Step by step", "Think it through"]);
    // The segmented control's tray, so the brief stays the desk's one serif headline (#1925).
    for (const c of SEGMENT_TRAY.split(/\s+/)) expect(group).toHaveClass(c);
    // Each carries an icon; only the chosen one's is brass. One tab stop.
    for (const r of radios) {
      expect(r.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
      expect(r).toHaveAttribute("title");
      // A segment: sans 12.5/500, 6px radius, never serif.
      expect(r).toHaveClass("rounded-control", "font-sans", "font-medium", "text-[12.5px]");
      expect(r.className).not.toMatch(/font-serif|rounded-full|underline/);
    }
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(radios.map((r) => r.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
    expect(radios[0].querySelector("svg")).toHaveClass("text-octo-brass");
    expect(radios[1].querySelector("svg")).not.toHaveClass("text-octo-brass");
    expect(await screen.findByText(HINT_OWN)).toBeInTheDocument();
    expect(brief()).toHaveAttribute("placeholder", "What shall we build?");
    expect(screen.getByRole("button", { name: "Set a crew on it" })).toBeInTheDocument();

    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    expect(radios[1]).toHaveFocus();
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByText(HINT_GATES)).toBeInTheDocument();
    expect(brief()).toHaveAttribute("placeholder", "What shall we build, step by step?");
    expect(screen.getByRole("button", { name: "Begin step by step" })).toBeInTheDocument();
    // Step by step states its own promise: a sandbox for writes, each gate yours.
    expect(await fact("Runs in")).toHaveTextContent("a sandbox for writes");

    fireEvent.keyDown(radios[1], { key: "ArrowRight" });
    expect(radios[2]).toHaveFocus();
    expect(await screen.findByText(HINT_TALK)).toBeInTheDocument();
    expect(brief()).toHaveAttribute("placeholder", "What do you want to think through?");
    expect(screen.getByRole("button", { name: "Think it through" })).toBeInTheDocument();
    // Nothing is built, so there is no budget and no boundary to state.
    expect(screen.queryByRole("button", { name: /^At most: / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Runs in: / })).toBeNull();
    // The arrows wrap.
    fireEvent.keyDown(radios[2], { key: "ArrowRight" });
    expect(radios[0]).toHaveFocus();
    fireEvent.keyDown(radios[0], { key: "ArrowLeft" });
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
  });

  it("Think it through names the sketch's folder and starts it with the prompt, and is left out when the host has no sketches (#1950)", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSketch = vi.fn();
    const onSubmit = vi.fn();
    const { unmount } = render(<GenesisPrompt onSubmit={onSubmit} onSketch={onSketch} />);
    await fact("Runs on");
    fireEvent.click(mode("Think it through"));
    const cta = screen.getByRole("button", { name: "Think it through" });
    expect(cta).toBeDisabled();
    expect(screen.queryByLabelText("Project name")).toBeNull();
    fireEvent.change(brief(), { target: { value: "a habit tracker" } });
    // The line the other modes show, there before anything is made.
    expect(screen.getByLabelText("Project name")).toHaveValue("habit-tracker");
    expect(onSketch).not.toHaveBeenCalled();
    fireEvent.click(cta);
    await waitFor(() => expect(onSketch).toHaveBeenLastCalledWith("a habit tracker", "habit-tracker", null));
    // A name of the user's wins, accents and all; cleared, the derived one is
    // back, accented letters kept as plain ones (#2028); words no slug comes
    // from still get a folder name.
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "h\u00e1bitos" } });
    fireEvent.click(cta);
    await waitFor(() => expect(onSketch).toHaveBeenLastCalledWith("a habit tracker", "h\u00e1bitos", null));
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "" } });
    fireEvent.change(brief(), { target: { value: "p\u00e1gina de recetas" } });
    fireEvent.click(cta);
    await waitFor(() => expect(onSketch).toHaveBeenLastCalledWith("p\u00e1gina de recetas", "pagina-recetas", null));
    for (const words of ["\u00bf\u00a1\u2026!?", "\u6771\u4eac\u306e\u5929\u6c17"]) {
      fireEvent.change(brief(), { target: { value: words } });
      fireEvent.click(cta);
      await waitFor(() => expect(onSketch).toHaveBeenLastCalledWith(words, "new-project", null));
    }
    expect(onSubmit).not.toHaveBeenCalled();
    unmount();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual(["A crew, on its own", "Step by step"]);
  });

  it("with a CLI sign-in, 'A crew, on its own' is off: it says why, can't be chosen, and the arrows skip it", async () => {
    m.detect.mockResolvedValue(cliActive);
    const onSubmit = vi.fn();
    const { container } = render(<GenesisPrompt onSubmit={onSubmit} onSketch={vi.fn()} />);
    await fact("Runs on");
    const own = mode("A crew, on its own");
    const gates = mode("Step by step");
    expect(own).toHaveAttribute("aria-disabled", "true");
    expect(own).toHaveAttribute("title", STEP_BY_STEP_TITLE);
    expect(own).toHaveAttribute("tabindex", "-1");
    // Mute at 60%, and hover keeps it mute.
    expect(own).toHaveClass("aria-disabled:opacity-60", "aria-disabled:hover:text-octo-mute");
    expect(gates).toHaveAttribute("aria-checked", "true");
    fireEvent.click(own);
    expect(own).toHaveAttribute("aria-checked", "false");
    gates.focus();
    fireEvent.keyDown(gates, { key: "ArrowLeft" });
    fireEvent.keyDown(gates, { key: "ArrowRight" });
    expect(gates).toHaveAttribute("aria-checked", "true");
    // The helper line says why, and offers adding an API key.
    expect(await screen.findByText(HINT_CLI)).toBeInTheDocument();
    expect(panelHidden(container)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Add an API key" }));
    expect(panelHidden(container)).toBe(false);
    // The bar states a step-by-step promise, never a First build's.
    expect(await fact("Runs in")).toHaveTextContent("a sandbox for writes");
    expect(screen.queryByRole("button", { name: /a sandbox on this Mac/ })).toBeNull();
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByRole("button", { name: "Begin step by step" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4].kind).toBe("gated");
  });

  it("each fact carries an icon and opens one popover at a time; Escape closes it and returns focus", async () => {
    m.detect.mockResolvedValue(keyActive());
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    const runsOn = await fact("Runs on");
    const atMost = await fact("At most");
    const runsIn = await fact("Runs in");
    for (const f of [runsOn, atMost, runsIn]) {
      expect(f.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
      expect(f.querySelector("svg")).toHaveClass("text-octo-mute");
      expect(f).toHaveAttribute("title");
      expect(f).toHaveAttribute("aria-haspopup", "dialog");
      expect(f).toHaveAttribute("aria-expanded", "false");
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(atMost);
    expect(atMost).toHaveAttribute("aria-expanded", "true");
    expect(atMost.querySelector("svg")).toHaveClass("text-octo-brass");
    const pop = screen.getByRole("dialog");
    expect(pop).toHaveClass("octo-menu-enter");
    expect(pop).toHaveAccessibleName("At most");
    // Opening another closes the first.
    fireEvent.click(runsIn);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(atMost).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Runs in");
    // Escape closes it; focus goes back to the fact.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(runsIn).toHaveFocus();
    // So does a click outside, and focus returns to the fact, as on Escape.
    fireEvent.click(atMost);
    screen.getByLabelText("Budget for this build, in dollars").focus();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(atMost).toHaveFocus());
    // A click outside on another control keeps the focus it put there.
    fireEvent.click(runsOn);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.mouseDown(brief());
    brief().focus();
    expect(screen.queryByRole("dialog")).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(brief()).toHaveFocus();
  });

  it("the budget popover holds a field and a slider that move together, and the bar follows", async () => {
    m.detect.mockResolvedValue(keyActive());
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    const field = await budgetField();
    const slider = screen.getByLabelText("Budget");
    expect(slider).toHaveAttribute("type", "range");
    expect(field).toHaveValue("1.00");
    expect(slider).toHaveValue("1");
    fireEvent.change(slider, { target: { value: "2.5" } });
    expect(field).toHaveValue("2.50");
    expect(await fact("At most")).toHaveTextContent("At most$2.50");
    fireEvent.change(field, { target: { value: "0.75" } });
    expect(slider).toHaveValue("0.75");
    expect(screen.getByText("The crew stops and asks when it reaches this.")).toBeInTheDocument();
  });

  it("⌘↵ sets the crew going from anywhere in the block; a plain Enter in the prompt does too", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await fact("Runs on");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "first_build", budgetUsd: 1 });
    // From the budget field, too.
    const field = await budgetField();
    fireEvent.keyDown(field, { key: "Enter", metaKey: true });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    // ⇧Enter is a new line, never a submit.
    fireEvent.keyDown(brief(), { key: "Enter", shiftKey: true });
    fireEvent.keyDown(brief(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: "Set a crew on it" }).querySelector("kbd")).toHaveTextContent("⌘↵");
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
    needs: string[][], needsLine: string | null, lead: string,
  ): ProjectTemplateCard => {
    const variants = needs.map((n) => ({ needs: n, ready: n.every((p) => p !== "node" || node), previewKind: "output" as const }));
    return { id, name, endsWith, question, sampleSubject, lead, icon, variants, ready: variants.some((v) => v.ready), needsLine };
  };
  return [
    card("landing-page", "Landing page", "a page you can open", "What is the page for?", "a neighbourhood bakery", "panel-top", [[]], null, "A landing page for "),
    card("cli-tool", "CLI tool", "its help, run for you", "What should the tool do?", "tally the lines of a text file", "square-terminal", [["node"]], "needs Node.js", "A small CLI to "),
    card("rest-api", "REST API", "a local server you can call", "What does the API serve?", "a reading list", "server", [["node"]], "needs Node.js", "A small REST API for "),
    card("data-script", "Data script", "a report from sample data", "What should the report show?", "sales by month", "table", [["node"]], "needs Node.js", "A script that reads the sample data and reports "),
  ];
}

const ticket = (name: RegExp) => screen.getByRole("radio", { name });

describe("GenesisPrompt templates (#1320)", () => {
  it("draws four tickets in order under one eyebrow; a missing toolchain is mute, out of reach, and says what it needs", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(false));
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    const group = await screen.findByRole("radiogroup", { name: "Start from a template" });
    expect(container.querySelector('[data-tour="genesis-templates"]')).toContainElement(group);
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("data-template"))).toEqual(["landing-page", "cli-tool", "rest-api", "data-script"]);
    // Every ticket carries an icon: mute until its ticket is chosen.
    for (const r of radios) expect(r.querySelector("svg")).toHaveClass("text-octo-mute");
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
    const group = await screen.findByRole("radiogroup", { name: "Start from a template" });
    expect(group).toHaveAttribute("aria-busy", "true");
    expect(group.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
    await act(async () => answer(cards(true)));
    expect(within(group).getAllByRole("radio")).toHaveLength(4);
    unmount();
    useProjectTemplateStore.setState({ status: "idle", cards: [] });
    m.listProjectTemplates.mockRejectedValue(new Error("unreadable"));
    const again = render(<GenesisPrompt onSubmit={vi.fn()} />);
    await waitFor(() => expect(useProjectTemplateStore.getState().status).toBe("failed"));
    expect(again.container.querySelector('[data-tour="genesis-templates"]')).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Start from a template" })).toBeNull();
    expect(container.querySelector('[data-tour="genesis-templates"]')).toBeNull();
  });

  it("a ticket writes its sentence with the subject selected, sets the chip and readies the CTA; clearing keeps what was typed", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    m.detect.mockResolvedValue(keyActive());
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    await fact("Runs on");
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    expect(cta).toBeDisabled();
    fireEvent.click(await screen.findByRole("radio", { name: /Landing page/ }));
    expect(ticket(/Landing page/)).toHaveAttribute("aria-checked", "true");
    expect(ticket(/Landing page/)).toHaveClass("border-[color:var(--brass-dim)]", "bg-[var(--brass-ghost)]");
    expect(ticket(/Landing page/).querySelector("svg")).toHaveClass("text-octo-brass");
    const chip = container.querySelector('[data-tour="genesis-template-chip"]');
    expect(chip).toHaveTextContent("template · landing page · ends with a page you can open");
    expect(chip).toHaveClass("octo-pop-in");
    // The prompt holds a short sentence; only its subject is selected.
    const prompt = brief() as HTMLTextAreaElement;
    expect(prompt).toHaveValue("A landing page for a neighbourhood bakery");
    expect(prompt).toHaveFocus();
    expect(prompt.value.slice(prompt.selectionStart, prompt.selectionEnd)).toBe("a neighbourhood bakery");
    expect(prompt).toHaveAttribute("placeholder", "What is the page for? e.g. a neighbourhood bakery");
    expect(cta).toBeEnabled();
    expect(cta).toHaveAttribute("data-primed", "true");
    expect(screen.getByLabelText("Project name")).toHaveValue("landing-page-neighbourhood-bakery");
    // Another ticket rewrites the sentence around its own sample.
    fireEvent.click(ticket(/REST API/));
    expect(prompt).toHaveValue("A small REST API for a reading list");
    expect(prompt.value.slice(prompt.selectionStart, prompt.selectionEnd)).toBe("a reading list");
    // Words the user typed are kept as the subject across tickets.
    fireEvent.change(prompt, { target: { value: "A small REST API for a sample shop" } });
    expect(screen.getByLabelText("Project name")).toHaveValue("rest-api-sample-shop");
    fireEvent.click(ticket(/Landing page/));
    expect(prompt).toHaveValue("A landing page for a sample shop");
    expect(prompt.value.slice(prompt.selectionStart, prompt.selectionEnd)).toBe("a sample shop");
    const clear = screen.getByRole("button", { name: "Clear the template" });
    clear.focus();
    fireEvent.click(clear);
    expect(container.querySelector('[data-tour="genesis-template-chip"]')).toBeNull();
    // The chip goes, and focus goes back to the prompt rather than the page.
    expect(prompt).toHaveFocus();
    expect(prompt).toHaveValue("A landing page for a sample shop");
    expect(prompt).toHaveAttribute("placeholder", "What shall we build?");
    expect(ticket(/Landing page/)).toHaveAttribute("aria-checked", "false");
    // A sentence nobody edited goes with its template.
    fireEvent.change(prompt, { target: { value: "" } });
    fireEvent.click(ticket(/CLI tool/));
    expect(prompt).toHaveValue("A small CLI to tally the lines of a text file");
    fireEvent.click(screen.getByRole("button", { name: "Clear the template" }));
    expect(prompt).toHaveValue("");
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
    const prompt = brief();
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

  it("submits the template's id and the user's words, never its lead and never a brief", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await fact("Runs on");
    fireEvent.click(await screen.findByRole("radio", { name: /REST API/ }));
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]).toEqual([
      "A small REST API for a reading list", "rest-api-reading-list", null, { id: "rest-api", subject: "a reading list" },
      { kind: "first_build", budgetUsd: 1 },
    ]);
    // The lead is the template's own: only what follows it goes.
    fireEvent.change(brief(), { target: { value: "A small REST API for a recipe box" } });
    fireEvent.keyDown(brief(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][3]).toEqual({ id: "rest-api", subject: "a recipe box" });
    // A sentence of the user's own goes whole; none at all is the sample's turn.
    fireEvent.change(brief(), { target: { value: "bookmarks for a small team" } });
    fireEvent.keyDown(brief(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3));
    expect(onSubmit.mock.calls[2][3]).toEqual({ id: "rest-api", subject: "bookmarks for a small team" });
    fireEvent.change(brief(), { target: { value: "" } });
    fireEvent.keyDown(brief(), { key: "Enter" });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(4));
    expect(onSubmit.mock.calls[3][3]).toEqual({ id: "rest-api", subject: "" });
  });

  it("without a template, the block submits as before", async () => {
    m.listProjectTemplates.mockResolvedValue(cards(true));
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await fact("Runs on");
    await screen.findByRole("radio", { name: /Landing page/ });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByRole("button", { name: "Set a crew on it" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][3]).toBeNull();
    // With no template the helper line names the open end, with its title.
    expect(await screen.findByText(HINT_OWN)).toHaveAttribute("title", "Octopush will look for a way to run it and say so plainly if it finds none.");
  });
});

/** A builtin crew as the catalog lists it: `gates` of its stages gated. */
function crew(id: string, name: string, gates: number) {
  const stages = Array.from({ length: 5 }, (_, i) => ({ position: i, substrate: "api", checkpoint: i < gates }));
  return { pipeline: { id, name, isBuiltin: true }, stages };
}
const ESTIMATE = {
  estimateUsd: 0.6, baselineUsd: 0, lowUsd: 0.3, highUsd: 0.9, confidence: "rough",
  perStage: [{ position: 0, role: "plan", effort: null, model: "m", lowUsd: 0.3, highUsd: 0.9, samples: 0, rough: true }],
};

describe("GenesisPrompt promise on the desk (#1318, B3; #1341)", () => {
  it("connected on a key, promises a First build: the budget and the sandbox on the bar, the estimate and the consent one click away", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.connectionLineup.mockResolvedValue([{ position: 0, model: "claude-sonnet-4-6", substrate: "api" }] as never);
    m.estimateRunCost.mockResolvedValue(ESTIMATE as never);
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    // Readable on the bar without opening anything.
    const atMost = await fact("At most");
    await waitFor(() => expect(atMost).toHaveTextContent("At most$2.00"));
    const runsIn = await fact("Runs in");
    expect(runsIn).toHaveTextContent("Runs ina sandbox on this Mac");
    expect(runsIn).toHaveAttribute("aria-expanded", "false");
    expect(m.estimateRunCost).toHaveBeenCalledWith("fb", [[0, "claude-sonnet-4-6"]], [[0, "api"]]);
    const promise = container.querySelector('[data-tour="first-build-promise"]')!;
    expect(promise).toHaveClass("octo-fade-in");
    expect(promise).toContainElement(atMost);
    expect(promise).toContainElement(runsIn);
    expect(await screen.findByText(HINT_OWN)).toBeInTheDocument();
    // The budget's popover: the field, the estimate, what the budget does.
    expect(await budgetField()).toHaveValue("2.00");
    expect(screen.getByText("est. $0.30–$0.90")).toBeInTheDocument();
    expect(screen.getByText("· rough")).toHaveAttribute("title", expect.stringContaining("Fewer than 3 past runs"));
    // The consent is the popover behind Runs in, word for word.
    expect(container.querySelector('[data-tour="first-build-consent"]')).toBeNull();
    fireEvent.click(runsIn);
    expect(runsIn).toHaveAttribute("aria-expanded", "true");
    const consent = container.querySelector('[data-tour="first-build-consent"]')!;
    expect(Array.from(consent.querySelectorAll("li")).map((li) => li.textContent)).toEqual([
      "Writes stay in the project folder, temp files and the build's cache.",
      "It can't read your keys, tokens or keychains outside the project folder.",
      "Its commands have no network except services on this Mac (localhost). If you run a local proxy or Docker's TCP API, they can reach it. Model calls go to Anthropic, as always.",
      "Nothing is pushed, published or deployed.",
      "If the crew needs a credential or anything outside this, it stops and asks you.",
      "Octopush tests this boundary before the crew starts, and shows you the result.",
    ]);
  });

  it("the budget is required; under the estimate it says the crew will stop and ask; the CTA starts a First build on it", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.estimateRunCost.mockResolvedValue(ESTIMATE as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    const budget = await budgetField();
    await waitFor(() => expect(budget).toHaveValue("2.00"));
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    const cta = screen.getByRole("button", { name: "Set a crew on it" });
    fireEvent.change(budget, { target: { value: "" } });
    expect(cta).toBeDisabled();
    expect(cta).toHaveAttribute("title", "A first build needs a budget");
    expect(budget).toHaveAttribute("aria-invalid", "true");
    expect(budget.parentElement).toHaveClass("border-octo-rouge");
    // The bar says so too, without opening anything.
    expect(await fact("At most")).toHaveTextContent("At mostset a budget");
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
    expect(await budgetField()).toHaveValue("1.00");
    expect(await screen.findByText("est. unavailable")).toBeInTheDocument();
  });

  it("a local model costs nothing to estimate, and the budget is the floor", async () => {
    m.detect.mockResolvedValue(report({}, { active: { id: "ollama", model: "qwen2.5-coder:7b", unattendedCapable: true } }));
    m.estimateRunCost.mockResolvedValue({ estimateUsd: 0, baselineUsd: 0, lowUsd: 0, highUsd: 0, perStage: [{ position: 0, role: "plan", effort: null, model: "q", lowUsd: 0, highUsd: 0, samples: 3, rough: false }] } as never);
    render(<GenesisPrompt onSubmit={vi.fn()} />);
    expect(await budgetField()).toHaveValue("1.00");
    expect(await screen.findByText("local model · est. $0.00")).toBeInTheDocument();
    expect(await fact("Runs on")).toHaveTextContent("qwen2.5-coder:7b, on this Mac");
    await openFact("Runs in");
    expect(screen.getByText(/Model calls go to Ollama on this Mac, as always\./)).toBeInTheDocument();
  });

  it("Step by step stages the gated crew, with the budget", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await fact("At most");
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    fireEvent.click(mode("Step by step"));
    fireEvent.click(screen.getByRole("button", { name: "Begin step by step" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("a model Octopush can't price makes the build step by step, with no budget", async () => {
    m.detect.mockResolvedValue(keyActive());
    m.estimateRunCost.mockResolvedValue({ ...ESTIMATE, unpricedStages: 1, unpricedModels: ["mystery-1"] } as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByText("Octopush can't price one of these models, so it can't hold a budget. You will approve each stage.")).toBeInTheDocument();
    expect(mode("A crew, on its own")).toHaveAttribute("aria-disabled", "true");
    expect(mode("Step by step")).toHaveAttribute("aria-checked", "true");
    expect(await fact("At most")).toHaveTextContent("At mostno budget");
    expect(screen.getByRole("group", { name: "Runs in: step by step" })).toBeInTheDocument();
    await openFact("At most");
    expect(screen.queryByLabelText("Budget for this build, in dollars")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /a sandbox on this Mac/ })).not.toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    fireEvent.click(screen.getByRole("button", { name: "Begin step by step" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: null });
  });

  it("a CLI sign-in builds step by step: a sandbox for writes, the gated crew's approvals, its sandbox's facts only", async () => {
    m.detect.mockResolvedValue(cliActive);
    const onSubmit = vi.fn();
    const { container } = render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByText(HINT_CLI)).toBeInTheDocument();
    const runsIn = await fact("Runs in");
    expect(runsIn).toHaveTextContent("a sandbox for writes");
    await waitFor(() => expect(runsIn).toHaveAttribute("title", "a sandbox for writes · 4 approvals"));
    fireEvent.click(runsIn);
    expect(screen.getByText("4 approvals")).toBeInTheDocument();
    const consent = container.querySelector('[data-tour="first-build-consent"]')!;
    expect(consent.querySelectorAll("li")).toHaveLength(3);
    expect(consent).toHaveTextContent("Writes stay in the project folder, temp files, the build's cache and Claude Code's session records.");
    expect(consent).toHaveTextContent("With a CLI sign-in, reads and the network are not confined. So the crew stops after each stage and you approve it.");
    expect(consent).not.toHaveTextContent("keychains");
    // Add an API key opens the connect panel.
    fireEvent.click(screen.getByRole("button", { name: "Add an API key" }));
    expect(panelHidden(container)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Keep Claude Code" }));
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    fireEvent.click(screen.getByRole("button", { name: "Begin step by step" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("a key added from a CLI sign-in's promise is saved first; the First build starts only on the next click", async () => {
    m.detect.mockResolvedValue(cliActive);
    m.checkProviderKey.mockResolvedValue({ verdict: "accepted", reason: null, status: 200, saved: false } as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add an API key" }));
    // Claude's row offers the CLI first; its key field is one click away.
    fireEvent.click(screen.getAllByRole("button", { name: "or paste a key" })[0]);
    fireEvent.change(await screen.findByLabelText("Anthropic API key"), { target: { value: "sk-ant-zzz" } });
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    m.detect.mockResolvedValue(keyActive());
    // The promise on screen at this click is the CLI's: it only saves the key.
    fireEvent.click(screen.getByText("Begin step by step"));
    await waitFor(() => expect(m.chooseConnection).toHaveBeenCalledWith("anthropic-key"));
    // Now the First build's promise is on the bar: its budget and its sandbox.
    expect(await screen.findByRole("button", { name: /^Runs in: a sandbox on this Mac/ })).toBeInTheDocument();
    expect(await fact("At most")).toHaveTextContent("At most$1.00");
    expect(await screen.findByText(HINT_OWN)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "first_build", budgetUsd: 1 });
  });

  it("a promise made for another connection never starts a First build", async () => {
    // The bar showed a CLI's step-by-step promise; the connection changed
    // under the click (detection answered): the gated crew is staged.
    m.detect.mockResolvedValue(cliActive);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    await fact("Runs in");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    useConnectionStore.setState({ active: { id: "anthropic-key", model: null, unattendedCapable: true } });
    fireEvent.click(screen.getByText("Begin step by step"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4].kind).toBe("gated");
  });

  it("a First build starts only from 'on its own', with its budget and its sandbox on the bar at the click (#1336)", async () => {
    m.detect.mockResolvedValue(keyActive());
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} onSketch={vi.fn()} />);
    await fact("At most");
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    // On its own: both facts are on the bar, unopened, at the click.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "At most: $1.00" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Runs in: a sandbox on this Mac" })).toBeVisible();
    fireEvent.click(screen.getByText("Set a crew on it"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "first_build", budgetUsd: 1 });
    // Step by step: the sandbox on this Mac is not on the bar, and no First build starts.
    fireEvent.click(mode("Step by step"));
    expect(screen.queryByRole("button", { name: /a sandbox on this Mac/ })).toBeNull();
    fireEvent.keyDown(brief(), { key: "Enter", metaKey: true });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][4].kind).toBe("gated");
  });

  it("with Free's runs used up, a step-by-step crew can still be staged at the launcher", async () => {
    m.detect.mockResolvedValue(cliActive);
    m.getEntitlement.mockResolvedValue({ plan: "free", features: [], directRunsPerMonth: 25 } as never);
    m.directRunUsage.mockResolvedValue({ used: 25, limit: 25, remaining: 0 } as never);
    const onSubmit = vi.fn();
    render(<GenesisPrompt onSubmit={onSubmit} />);
    expect(await screen.findByRole("button", { name: "Monthly Direct runs are used up." })).toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a todo cli" } });
    const cta = screen.getByRole("button", { name: "Begin step by step" });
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
    expect(usedUp.className).not.toMatch(/underline/);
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
    const runsIn = await screen.findByRole("button", { name: "Runs in: a sandbox for writes" });
    await waitFor(() => expect(runsIn).toHaveAttribute("title", "a sandbox for writes · 4 approvals"));
    expect(mode("A crew, on its own")).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("button", { name: /a sandbox on this Mac/ })).not.toBeInTheDocument();
    fireEvent.change(brief(), { target: { value: "a page for a bakery" } });
    fireEvent.click(screen.getByRole("button", { name: "Begin step by step" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][4]).toEqual({ kind: "gated", budgetUsd: 1 });
  });

  it("with nothing connected, no facts: the card shows what was found on this Mac, and the helper line says to connect", async () => {
    const { container } = render(<GenesisPrompt onSubmit={vi.fn()} />);
    await screen.findByLabelText("Anthropic API key");
    expect(document.querySelector('[data-tour="first-build-promise"]')).toBeNull();
    expect(await screen.findByText(HINT_CONNECT)).toBeInTheDocument();
    const desk = container.querySelector('[data-tour="genesis-desk"]')!;
    expect(desk).toContainElement(container.querySelector('[data-tour="connect-panel"]') as HTMLElement);
    expect(desk).toContainElement(screen.getByRole("button", { name: "Set a crew on it" }));
  });
});
