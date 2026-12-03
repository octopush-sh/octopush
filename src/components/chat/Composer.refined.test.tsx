/**
 * The composer card and its bar (Atelier, refined, #1352 PR 5): model,
 * effort and mode as selectors readable at rest, the attach and help icons,
 * the estimate, one primary (Send, ink; Stop, ghost while a turn runs), and
 * the offline line.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";

const ipcMock = vi.hoisted(() => ({
  getThreadPermissionMode: vi.fn(async () => ({ stored: "edit", effective: "edit", forced: false })),
  setThreadPermissionMode: vi.fn(),
}));
vi.mock("../../lib/ipc", () => ({
  // Everything else the Composer reads answers with nothing.
  ipc: new Proxy(ipcMock as Record<string, unknown>, {
    get: (target, name: string) => target[name] ?? (async () => []),
  }),
}));

import { Composer } from "./Composer";
import { useChatStore } from "../../stores/chatStore";
import { usePermissionModeStore } from "../../stores/permissionModeStore";
import { useProvidersStore } from "../../stores/providersStore";
import type { ModelInfo } from "../../lib/types";

const model = (id: string, displayName: string): ModelInfo =>
  ({ id, displayName, inputCostPerM: 3, outputCostPerM: 15, maxContext: 200000, tags: [] }) as unknown as ModelInfo;

function setOnline(on: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => on });
}

beforeEach(() => {
  setOnline(true);
  usePermissionModeStore.setState({ byThread: {} });
  useChatStore.setState({
    activeThreadByWs: { w1: "t1" },
    streamingByWs: {},
    effort: "standard",
    model: "claude-sonnet-5-5",
  });
  useProvidersStore.setState({
    providers: [
      { name: "anthropic", enabled: true, local: false, models: [model("claude-sonnet-5-5", "Claude Sonnet 5.5")] },
      { name: "ollama", enabled: true, local: true, models: [model("qwen-coder", "qwen-coder")] },
    ],
    refresh: async () => {},
  } as never);
});

afterEach(() => setOnline(true));

describe("Composer card", () => {
  it("reads every setting at rest in its bar: model, effort and mode, each a selector", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const card = document.querySelector('[data-tour="talk-composer"]') as HTMLElement;
    expect(card.className).toContain("rounded-card");
    // A card of the surface ladder: the card ground, its quiet edge, its lift.
    expect(card.className).toContain("bg-octo-card");
    expect(card.className).toContain("border-octo-card-edge");
    expect(card.className).toContain("shadow-[var(--lift-card)]");
    // Keyless facts with a chevron: the value names itself.
    expect(screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" })).toHaveAttribute("aria-haspopup", "listbox");
    expect(screen.getByRole("button", { name: "Effort: Standard" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(await screen.findByRole("button", { name: "Permission mode: Edit freely" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getByRole("button", { name: "Attach an image" })).toHaveAttribute("title", "Attach an image");
    expect(screen.getByRole("button", { name: "Shortcuts & input modes" })).toBeInTheDocument();
    // Sans placeholder, the spec's copy.
    const input = screen.getByRole("combobox");
    expect(input).toHaveAttribute("placeholder", "Ask anything.  @ file · / skill · $ command");
    expect(input).toHaveClass("font-sans");
  });

  it("changes effort in a popover: three presets with a line of help, the current one checked", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const effort = screen.getByRole("button", { name: "Effort: Standard" });
    // The arrows open a closed selector.
    fireEvent.keyDown(effort, { key: "ArrowDown" });
    const pop = screen.getByRole("dialog", { name: "Effort" });
    const radios = within(pop).getAllByRole("radio");
    expect(radios.map((r) => r.querySelector("[data-option-label]")?.textContent)).toEqual(["Swift", "Standard", "Deep"]);
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(document.activeElement).toBe(radios[1]);
    expect(within(pop).getByText("Longest answers, most reasoning.")).toBeInTheDocument();
    expect(radios[2].getAttribute("title")).toContain("up to 64K output tokens");
    fireEvent.click(radios[2]);
    expect(useChatStore.getState().effort).toBe("deep");
    expect(screen.queryByRole("dialog", { name: "Effort" })).toBeNull();
    expect(screen.getByRole("button", { name: "Effort: Deep" })).toBe(document.activeElement);
  });

  it("has one primary: Send (ink) at rest, Stop (ghost) while a turn runs", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const send = screen.getByRole("button", { name: "Send (Enter)" });
    expect(send).toHaveAttribute("data-variant", "ink");
    expect(send).toHaveAttribute("aria-disabled", "true");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "hello" } });
    expect(send).not.toHaveAttribute("aria-disabled");
    act(() => useChatStore.setState({ streamingByWs: { w1: true } }));
    const stop = await screen.findByRole("button", { name: "Stop (Esc)" });
    expect(stop).toHaveAttribute("data-variant", "ghost");
    expect(screen.queryByRole("button", { name: "Send (Enter)" })).toBeNull();
  });

  it("keeps the input modes one click away in the bar", () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const help = screen.getByRole("button", { name: "Shortcuts & input modes" });
    fireEvent.click(help);
    const pop = screen.getByRole("dialog", { name: "Composer help" });
    expect(within(pop).getByText(/Reference a file/)).toBeInTheDocument();
    expect(within(pop).getByText("Stop the running turn")).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Composer help" })).toBeNull();
    expect(document.activeElement).toBe(help);
  });

  it("closes the help on a press that starts a window drag, which Tauri stops at the document (#1429)", () => {
    render(
      <div>
        <header data-testid="drag" data-tauri-drag-region="deep" />
        <Composer workspaceId="w1" workspacePath="/ws" />
      </div>,
    );
    // A stand-in for Tauri's drag handler: it stops the press at the document.
    const stop = (e: MouseEvent) => {
      if ((e.target as Element).closest?.("[data-tauri-drag-region]")) e.stopImmediatePropagation();
    };
    document.addEventListener("mousedown", stop);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Shortcuts & input modes" }));
      expect(screen.getByRole("dialog", { name: "Composer help" })).toBeInTheDocument();
      fireEvent.mouseDown(screen.getByTestId("drag"));
      expect(screen.queryByRole("dialog", { name: "Composer help" })).toBeNull();
    } finally {
      document.removeEventListener("mousedown", stop);
    }
  });

  it("keeps one popover open at a time: focus leaving a selector closes it", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const mode = await screen.findByRole("button", { name: "Permission mode: Edit freely" });
    fireEvent.click(screen.getByRole("button", { name: "Effort: Standard" }));
    const current = within(screen.getByRole("dialog", { name: "Effort" })).getAllByRole("radio")[1];
    // Tab from the open Effort list to the Mode selector.
    fireEvent.focusOut(current, { relatedTarget: mode });
    expect(screen.queryByRole("dialog", { name: "Effort" })).toBeNull();
    fireEvent.click(mode);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    // The help popover follows the same rule.
    const help = screen.getByRole("button", { name: "Shortcuts & input modes" });
    fireEvent.click(help);
    fireEvent.focusOut(help, { relatedTarget: screen.getByRole("combobox") });
    expect(screen.queryByRole("dialog", { name: "Composer help" })).toBeNull();
  });

  it("offline, says what still works and offers the local models first", async () => {
    setOnline(false);
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    expect(screen.getByText("You're offline. Cloud models can't answer; a local model still can.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Model: Claude Sonnet 5.5" }));
    const list = await screen.findByRole("listbox");
    const options = within(list).getAllByRole("option").map((o) => o.textContent ?? "");
    expect(options[0]).toContain("qwen-coder");
    expect(options.findIndex((t) => t.includes("Claude Sonnet 5.5"))).toBeGreaterThan(0);
  });

  it("online, the offline line is folded away", async () => {
    render(<Composer workspaceId="w1" workspacePath="/ws" />);
    const line = document.querySelector('[data-tour="talk-offline"]') as HTMLElement;
    await waitFor(() => expect(line.closest('[aria-hidden="true"]')).not.toBeNull());
    act(() => {
      setOnline(false);
      window.dispatchEvent(new Event("offline"));
    });
    expect(line.closest('[aria-hidden="true"]')).toBeNull();
  });
});
