/**
 * Run's one card (Atelier, refined, #1352, spec §3.11 / §4.2): the session
 * tabs in its head, the panes in its body (labelled in a split view only),
 * and the empty state when the workspace has no session.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, within } from "@testing-library/react";

const mockIpc = {
  createTerminal: vi.fn(),
  renameTerminal: vi.fn<(id: string, label: string) => Promise<void>>(),
  deleteTerminal: vi.fn<(id: string) => Promise<void>>(),
  reorderTerminals: vi.fn<(workspaceId: string, ids: string[]) => Promise<void>>(),
};
vi.mock("../../lib/ipc", () => ({ ipc: mockIpc }));

const { useTerminalsStore } = await import("../../stores/terminalsStore");
const { useTerminalLayoutStore, evenRatios } = await import("../../stores/terminalLayoutStore");
const { useTerminalSlotsStore } = await import("../../stores/terminalSlotsStore");
const { useAttentionStore } = await import("../../stores/attentionStore");
const { RunCard } = await import("./RunCard");
const { RunEmptyState } = await import("./RunEmptyState");

const WS = "ws-card";
const noop = () => {};

function seed(ids: string[], slots: (string | null)[]) {
  useTerminalsStore.setState({
    terminalsByWs: {
      [WS]: ids.map((id, position) => ({
        id,
        label: `Label ${id}`,
        position,
        running: true,
        busy: false,
        restored: false,
        role: "shell" as const,
        command: null,
      })),
    },
  });
  act(() =>
    useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, slots, focused: 0, ratios: evenRatios(slots.length) })),
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  useTerminalsStore.setState({ terminalsByWs: {}, activeByWs: {}, setupByTerminal: {} });
  useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, splitByWs: {}, resizing: false });
  useTerminalSlotsStore.setState({ slots: {}, origin: { left: 0, top: 0 } });
  useAttentionStore.setState({ flagsByWs: {}, waitsByTerminal: {}, waitingByTerminal: {}, soundEnabled: false });
  vi.clearAllMocks();
});

describe("RunCard", () => {
  it("is one card: a 12px corner, the card's quiet edge, its lift, the terminal ground", () => {
    seed(["a"], ["a"]);
    render(<RunCard workspaceId={WS} onOpenSwitcher={noop} onOpenBeside={noop} />);
    const card = screen.getByTestId("run-card");
    expect(card).toHaveAttribute("data-tour", "run-card");
    for (const cls of ["rounded-card", "border-octo-card-edge", "shadow-[var(--lift-card)]", "bg-octo-terminal-bg", "overflow-hidden"]) {
      expect(card.className).toContain(cls);
    }
    // The strong hairline is gone: the card stands off the well by tone and
    // shadow (the surface ladder, owner 2026-12-01).
    expect(card.className).not.toMatch(/\bborder-octo-border\b/);
  });

  it("holds the session tabs in its 38px head, on the card's head ground, and names each session once", () => {
    seed(["a", "b"], ["a"]);
    render(<RunCard workspaceId={WS} onOpenSwitcher={noop} onOpenBeside={noop} />);
    const head = screen.getByTestId("run-card-head");
    expect(head.className).toContain("h-[38px]");
    expect(head.className).toContain("bg-octo-card-head");
    expect(head.className).toContain("border-octo-card-edge");
    // The tabs, + and the layout button are all in the head.
    const line = within(head).getByTestId("session-line");
    expect(line).toHaveAttribute("data-tour", "run-session-line");
    expect(within(head).getAllByRole("tab")).toHaveLength(2);
    expect(within(head).getByTestId("session-new")).toBeInTheDocument();
    expect(within(head).getByTestId("session-layout")).toBeInTheDocument();
    // The view's controls sit at the head's right end: the ground toggle,
    // then the layout button.
    expect(within(head).getByTestId("session-ground").className).toContain("ml-auto");
    expect(within(head).getByTestId("session-ground").nextElementSibling).toBe(within(head).getByTestId("session-layout"));
    // A lone pane has no line of its own under the tabs: the name shows once,
    // in its tab (owner feedback on v0.4.169).
    expect(screen.queryByTestId("run-pane-caption-0")).toBeNull();
    expect(screen.getAllByText("Label a")).toHaveLength(1);
    expect(head.contains(screen.getByText("Label a"))).toBe(true);
    // One "+": the strip's (the window bar has no New session any more).
    expect(screen.getAllByRole("button", { name: "New session" })).toHaveLength(1);
  });

  it("labels each pane of a split view under the head, inside the card", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunCard workspaceId={WS} onOpenSwitcher={noop} onOpenBeside={noop} />);
    const head = screen.getByTestId("run-card-head");
    const label = screen.getByTestId("run-pane-caption-0");
    expect(head.contains(label)).toBe(false);
    expect(screen.getByTestId("run-card").contains(label)).toBe(true);
  });

  it("keeps the pane dividers' grip above the terminal frames: no filled entrance on their ancestors", () => {
    // TerminalHost draws the terminals in a later layer; a divider ranks
    // above them only while nothing between it and the canvas is a stacking
    // context. A filled entrance (opacity or transform held by `both`) is one.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1400, height: 800 } as DOMRect);
    seed(["a", "b"], ["a", "b"]);
    render(<RunCard workspaceId={WS} onOpenSwitcher={noop} onOpenBeside={noop} />);
    const divider = screen.getByRole("separator");
    expect(divider.className).toContain("z-10");
    const card = screen.getByTestId("run-card");
    const FILLED = ["octo-fade-in", "octo-pop-in", "octo-overlay-enter", "octo-modal-enter", "octo-menu-enter"];
    for (let el: HTMLElement | null = divider.parentElement; el; el = el.parentElement) {
      for (const cls of FILLED) expect(el.classList.contains(cls), `${el.dataset.testid ?? el.tagName} has ${cls}`).toBe(false);
      if (el === card) break;
    }
    // The card still enters calmly: its head fades in.
    expect(screen.getByTestId("run-card-head").classList.contains("octo-fade-in")).toBe(true);
  });

  it("has no prompt line under the terminal: a PTY has its own input", () => {
    seed(["a"], ["a"]);
    render(<RunCard workspaceId={WS} onOpenSwitcher={noop} onOpenBeside={noop} />);
    const card = screen.getByTestId("run-card");
    expect(card.querySelector("textarea, input")).toBeNull();
  });

  it("opens the switcher from the folded strip's button", () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(200);
    seed(["a", "b", "c", "d", "e", "f"], ["a"]);
    const onOpenSwitcher = vi.fn();
    render(<RunCard workspaceId={WS} onOpenSwitcher={onOpenSwitcher} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("session-more"));
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);
  });
});

describe("RunCard — offline (spec §4.2)", () => {
  const setOnline = (v: boolean) => {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => v });
    window.dispatchEvent(new Event(v ? "online" : "offline"));
  };
  afterEach(() => setOnline(true));

  it("says what still works in one line above the card, only while offline", () => {
    seed(["a"], ["a"]);
    render(<RunCard workspaceId={WS} onOpenSwitcher={noop} onOpenBeside={noop} />);
    const line = screen.getByTestId("run-offline");
    expect(line).toHaveTextContent("You're offline. Sessions on this Mac keep working; agent CLIs can't reach their models.");
    // Online, the line is folded away (the grid-rows reveal) and inert.
    expect(line.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("run-card").contains(line)).toBe(false);

    act(() => setOnline(false));
    expect(line.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "false");
    expect(line).toHaveAttribute("role", "status");
    expect(line).toHaveAttribute("data-tour", "run-offline");

    act(() => setOnline(true));
    expect(line.closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
  });
});

describe("RunEmptyState", () => {
  it("says what a terminal is here and opens one with an ink Open terminal", () => {
    const onStart = vi.fn();
    render(<RunEmptyState onStart={onStart} />);
    const headline = screen.getByRole("heading", { name: "Start a new terminal." });
    expect(headline.className).toContain("font-serif");
    expect(headline.className).not.toContain("italic");
    expect(
      screen.getByText(
        "It opens in this mission's worktree. Keep several sessions, switch between them, or set them side by side.",
      ),
    ).toBeInTheDocument();
    const open = screen.getByRole("button", { name: "Open terminal" });
    // The everyday primary: ink, sans. Brass is for ceremonial CTAs.
    expect(open.dataset.variant).toBe("ink");
    expect(open.className).not.toContain("font-serif");
    expect(open.className).not.toMatch(/bg-\[var\(--brass|text-octo-brass|border-\[var\(--brass/);
    expect(open).toHaveAttribute("data-tour", "run-empty-open");
    fireEvent.click(open);
    expect(onStart).toHaveBeenCalledTimes(1);
  });
});
