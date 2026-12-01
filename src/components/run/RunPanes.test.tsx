import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

const mockIpc = {
  createTerminal: vi.fn(),
  renameTerminal: vi.fn<(id: string, label: string) => Promise<void>>(),
  deleteTerminal: vi.fn<(id: string) => Promise<void>>(),
};
vi.mock("../../lib/ipc", () => ({ ipc: mockIpc }));
const noop = () => {};

const { useTerminalsStore } = await import("../../stores/terminalsStore");
const { useTerminalLayoutStore, evenRatios, leaveView, setOrientation } = await import("../../stores/terminalLayoutStore");
const { useTerminalSlotsStore } = await import("../../stores/terminalSlotsStore");
const { RunPanes, paneCorners } = await import("./RunPanes");
const { paneGrid } = await import("../../stores/terminalLayoutStore");
const { useAttentionStore } = await import("../../stores/attentionStore");

const WS = "ws-panes";
const run = () => useTerminalLayoutStore.getState().getRun(WS);

function seed(ids: string[], slots: (string | null)[], focused = 0) {
  useTerminalsStore.setState({
    terminalsByWs: {
      [WS]: ids.map((id, position) => ({
        id, label: `Label ${id}`, position, running: true, busy: false, restored: false,
        role: "shell" as const, command: null,
      })),
    },
  });
  act(() =>
    useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, slots, focused, ratios: evenRatios(slots.length) })),
  );
}

/** The sessions the slot registry has on screen, in slot order. */
const published = () =>
  Object.values(useTerminalSlotsStore.getState().slots).map((s) => s.terminalId).sort();
/** Every element measures `width` wide: 72 columns of the 7.8px estimate are ≈ 562px. */
const sized = (width: number) =>
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width, height: 800 } as DOMRect);

beforeEach(() => {
  // A failed test must not leave its measured rect behind for the next one.
  vi.restoreAllMocks();
  useTerminalsStore.setState({ terminalsByWs: {}, activeByWs: {}, setupByTerminal: {} });
  useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, splitByWs: {}, resizing: false });
  useTerminalSlotsStore.setState({ slots: {}, origin: { left: 0, top: 0 } });
  useAttentionStore.setState({ flagsByWs: {}, waitsByTerminal: {}, waitingByTerminal: {}, soundEnabled: false });
  vi.clearAllMocks();
  mockIpc.renameTerminal.mockResolvedValue(undefined);
  mockIpc.deleteTerminal.mockResolvedValue(undefined);
});

/** Patch one seeded session's live state. */
const patch = (id: string, fields: Record<string, unknown>) =>
  act(() =>
    useTerminalsStore.setState((s) => ({
      terminalsByWs: { ...s.terminalsByWs, [WS]: s.terminalsByWs[WS].map((t) => (t.id === id ? { ...t, ...fields } : t)) },
    })),
  );

describe("RunPanes", () => {
  it("keeps the caption on a single pane: one slot, no divider, nothing to leave", () => {
    seed(["a", "b"], ["a"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(published()).toEqual(["a"]);
    const caption = screen.getByTestId("run-pane-caption-0");
    expect(caption).toHaveTextContent("Label a");
    expect(caption).toHaveTextContent("shell at the prompt");
    expect(caption.dataset.focused).toBe("true");
    expect(caption.className).toContain("h-8");
    // On the theme's terminal ground, under the card's head (#1352): the
    // terminal ground toggle changes xterm alone, never this line.
    expect(caption.className).toContain("bg-octo-terminal-bg");
    // Alone there is no other pane to tell it from: no focus line, only the
    // soft hairline every caption has.
    expect(caption.className).toContain("border-octo-hairline-soft");
    expect(caption.className).not.toContain("border-strong");
    expect(screen.getByTestId("run-pane-name-0").className).toContain("text-octo-ivory");
    expect(screen.queryByRole("separator")).toBeNull();
    // Leaving is for a split view only.
    expect(screen.queryByTestId("run-pane-leave-0")).toBeNull();

    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    const menu = screen.getByRole("menu", { name: "Session actions" });
    expect(menu.className).toContain("octo-menu-enter");
    expect(screen.getAllByRole("menuitem").map((m) => m.textContent)).toEqual([
      "Renamedouble-click",
      "Open beside…⌘D",
      "Close session",
    ]);
    expect(menu).not.toHaveTextContent("Swap with");
    expect(menu).not.toHaveTextContent("Leave the view");
  });

  it("shows nothing to name for a lone pane with no session yet", () => {
    seed(["a"], [null]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(screen.queryByTestId("run-pane-caption-0")).toBeNull();
    expect(screen.queryByTestId("run-empty-seat")).toBeNull();
    expect(published()).toEqual([]);
  });

  it("puts two sessions side by side under captions, the focused one ivory; a click focuses", () => {
    seed(["a", "b"], ["a", "b"], 1);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(published()).toEqual(["a", "b"]);
    expect(screen.getByTestId("run-pane-caption-0")).toHaveTextContent("Label a");
    expect(screen.getByTestId("run-pane-caption-0").dataset.focused).toBe("false");
    // Focused: ivory name over a border-strong line. The other: sage, mute icon.
    expect(screen.getByTestId("run-pane-caption-1").className).toContain("var(--color-octo-border-strong)");
    expect(screen.getByTestId("run-pane-name-1").className).toContain("text-octo-ivory");
    expect(screen.getByTestId("run-pane-caption-0").className).not.toContain("border-strong");
    expect(screen.getByTestId("run-pane-name-0").className).toContain("text-octo-sage");
    expect(screen.getByTestId("run-pane-name-0")).toHaveAttribute("aria-pressed", "false");

    // A click on a caption focuses its pane without moving sessions.
    fireEvent.click(screen.getByRole("button", { name: /Label a/ }));
    expect(run().slots).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("a");
  });

  it("marks only the caption of the on-screen pane Claude Code is waiting on", async () => {
    seed(["a", "b"], ["a", "b"], 0);
    act(() => useAttentionStore.getState().setShownWaiting("b", "permission"));
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const marked = screen.getByTestId("run-pane-caption-1");
    expect(marked).toHaveTextContent("waiting on permission");
    // Mute ink with one static brass dot — no pulse.
    const suffix = marked.querySelector("[data-testid='pane-waiting']")!;
    expect(suffix.className).toContain("text-octo-mute");
    expect(suffix.querySelectorAll(".bg-octo-brass")).toHaveLength(1);
    expect(marked.innerHTML).not.toMatch(/pulse|beacon/);
    expect(screen.getByTestId("run-pane-caption-0")).not.toHaveTextContent("waiting");

    // A new reason crossfades in; clearing fades the suffix out.
    act(() => useAttentionStore.getState().setShownWaiting("b", "input"));
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    expect(screen.getByTestId("run-pane-caption-1")).toHaveTextContent("waiting on your input");
    act(() => useAttentionStore.getState().setShownWaiting("b", null));
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    expect(screen.getByTestId("run-pane-caption-1")).not.toHaveTextContent("waiting");
  });

  it("leaves the view with the minus, back to one pane, and keeps the session running", async () => {
    seed(["a", "b"], ["a", "b"], 0);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const leave = screen.getByTestId("run-pane-leave-0");
    expect(leave).toHaveAttribute("title", "Leave the view · the session keeps running");
    expect(leave).toHaveAccessibleName("Leave the view");
    expect(leave.querySelector("svg.lucide-minus")).not.toBeNull();
    fireEvent.click(leave);
    expect(run().slots).toEqual(["b"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("b");
    // Nothing was closed: both sessions still exist, and the backend heard nothing.
    expect(useTerminalsStore.getState().getTerminals(WS).map((t) => t.id)).toEqual(["a", "b"]);
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    // One pane again: its caption stays (the name crossfades), its minus goes.
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    expect(screen.getByTestId("run-pane-caption-0")).toHaveTextContent("Label b");
    expect(screen.queryByTestId("run-pane-leave-0")).toBeNull();
  });

  it("puts no close × on any pane, alone or split", () => {
    const closers = () =>
      screen
        .getAllByTestId(/^run-pane-caption-/)
        .flatMap((c) => Array.from(c.querySelectorAll("button")))
        .filter((b) => /close/i.test(`${b.getAttribute("aria-label")} ${b.title} ${b.textContent}`));
    seed(["a", "b", "c", "d"], ["a"]);
    const { unmount } = render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(closers()).toEqual([]);
    expect(document.querySelector("svg.lucide-x")).toBeNull();
    unmount();

    seed(["a", "b", "c", "d"], ["a", "b", "c", "d"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(screen.getAllByTestId(/^run-pane-caption-/)).toHaveLength(4);
    expect(closers()).toEqual([]);
    expect(document.querySelector("svg.lucide-x")).toBeNull();
  });

  it("closes an idle session at once, only from its menu, by name", async () => {
    seed(["a", "b"], ["a", "b"], 0);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-1"));
    // No ellipsis: nothing follows the click.
    const close = screen.getByRole("menuitem", { name: "Close session" });
    // Quiet until pointed at: sage at rest, rouge on hover and on keyboard focus.
    expect(close.className).toContain("text-octo-sage");
    expect(close.className).toContain("hover:text-octo-rouge");
    expect(close.className).toContain("hover:bg-[var(--rouge-ghost)]");
    expect(close.className).toContain("focus-visible:text-octo-rouge");
    expect(close.className).toContain("focus-visible:bg-[var(--rouge-ghost)]");
    await act(async () => {
      fireEvent.click(close);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("b");
    expect(useTerminalsStore.getState().getTerminals(WS).map((t) => t.id)).toEqual(["a"]);
    expect(run().slots).toEqual(["a"]);
  });

  it("asks before closing a session that is busy, and keeps it unless told to close", async () => {
    seed(["a", "b"], ["a", "b"], 0);
    patch("b", { busy: true, command: "claude", role: "agent" });
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const openMenu = () => fireEvent.click(screen.getByTestId("run-pane-menu-1"));

    openMenu();
    // The ellipsis promises the question that follows.
    fireEvent.click(screen.getByRole("menuitem", { name: "Close session…" }));
    const dialog = screen.getByRole("dialog", { name: "Confirm closing the session" });
    expect(dialog).toHaveTextContent("Close this session while it works?");
    expect(dialog).toHaveTextContent("claude is still running in Label b.");
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    // The safe answer is the ink primary and has the focus; closing is the
    // ghost beside it, in sans (Atelier, refined, #1352).
    const keep = screen.getByRole("button", { name: "Keep the session" });
    expect(document.activeElement).toBe(keep);
    expect(keep).toHaveAttribute("data-variant", "ink");
    const confirm = screen.getByRole("button", { name: "Close the session" });
    expect(confirm).toHaveAttribute("data-variant", "ghost");
    expect(confirm.className).not.toContain("font-serif");
    expect(confirm.className).not.toContain("italic");

    fireEvent.click(keep);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();

    // Escape keeps it too.
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close session…" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    expect(useTerminalsStore.getState().getTerminals(WS)).toHaveLength(2);

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close session…" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close the session" }));
    });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("b");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useTerminalsStore.getState().getTerminals(WS).map((t) => t.id)).toEqual(["a"]);
  });

  it("asks before closing a session that waits on the user, though it prints nothing", () => {
    seed(["a", "b"], ["a", "b"], 0);
    // An agent parked on a permission prompt: quiet, so not busy.
    patch("b", { command: "claude", role: "agent" });
    act(() => useAttentionStore.getState().setShownWaiting("b", "permission"));
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-1"));
    const item = screen.getByRole("menuitem", { name: "Close session…" });
    expect(item).toHaveAttribute("title", "Claude Code is waiting on you in it: you are asked before it ends");
    fireEvent.click(item);
    const dialog = screen.getByRole("dialog", { name: "Confirm closing the session" });
    expect(dialog).toHaveTextContent("Close this session while it waits on you?");
    expect(dialog).toHaveTextContent("claude is waiting on permission in Label b.");
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
  });

  it("asks for a session waiting off screen too", () => {
    seed(["a", "b"], ["a"], 0);
    act(() => useAttentionStore.getState().ping(WS, "terminal", "a", "input"));
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close session…" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Claude Code is waiting on your input in Label a.");
  });

  it("drops the question when the pane moves on to another session", () => {
    seed(["a", "b"], ["a"], 0);
    patch("a", { busy: true, command: "npm test" });
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Close session…" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    act(() => useTerminalsStore.getState().setActive(WS, "b"));
    expect(screen.queryByRole("dialog")).toBeNull();
    // And it does not come back with the session.
    act(() => useTerminalsStore.getState().setActive(WS, "a"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
  });

  it("the ⋯ button toggles its menu, and gets the focus back when the menu closes", () => {
    seed(["a", "b"], ["a", "b"], 0);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const button = screen.getByTestId("run-pane-menu-0");
    fireEvent.click(button);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // One real press on the open menu's button: closed on mousedown, and the
    // click that follows does not open it again.
    fireEvent.mouseDown(button);
    fireEvent.click(button, { detail: 1 });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.mouseDown(button);
    fireEvent.click(button, { detail: 1 });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);

    // A pick too: swapping leaves the keyboard on the button that opened the menu.
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("menuitem", { name: "Label b" }));
    expect(run().slots).toEqual(["b", "a"]);
    expect(document.activeElement).toBe(button);
  });

  it("renames in place: double-click, Enter commits, Escape abandons, an empty name is rejected", () => {
    seed(["a", "b"], ["a"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const name = () => screen.getByTestId("run-pane-name-0");
    expect(name()).toHaveAttribute("title", "Label a · double-click to rename");

    fireEvent.doubleClick(name());
    const input = () => screen.getByRole("textbox", { name: "Session name" });
    expect(input()).toHaveValue("Label a");
    expect(document.activeElement).toBe(input());
    fireEvent.change(input(), { target: { value: "  API server  " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(mockIpc.renameTerminal).toHaveBeenCalledWith("a", "API server");
    expect(name()).toHaveTextContent("API server");
    // The keyboard gets the name back.
    expect(document.activeElement).toBe(name());

    fireEvent.doubleClick(name());
    fireEvent.change(input(), { target: { value: "thrown away" } });
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(name()).toHaveTextContent("API server");

    fireEvent.doubleClick(name());
    fireEvent.change(input(), { target: { value: "   " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(name()).toHaveTextContent("API server");
    expect(mockIpc.renameTerminal).toHaveBeenCalledTimes(1);
  });

  it("commits a rename when the input loses focus, but not to the pane taking focus as it opens", () => {
    seed(["a", "b"], ["a"]);
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.doubleClick(screen.getByTestId("run-pane-name-0"));
    const input = () => screen.getByRole("textbox", { name: "Session name" });
    fireEvent.change(input(), { target: { value: "kept" } });
    // 50ms in, the pane hands the keyboard to its terminal: the rename stays.
    now.mockReturnValue(1050);
    fireEvent.blur(input());
    expect(input()).toHaveValue("kept");
    expect(mockIpc.renameTerminal).not.toHaveBeenCalled();
    // Later, the user clicks away: that commits.
    now.mockReturnValue(3000);
    fireEvent.blur(input());
    expect(mockIpc.renameTerminal).toHaveBeenCalledWith("a", "kept");
    expect(screen.getByTestId("run-pane-name-0")).toHaveTextContent("kept");
  });

  it("opens the rename from the menu and with F2", () => {
    seed(["a", "b"], ["a"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }));
    expect(screen.getByRole("textbox", { name: "Session name" })).toHaveValue("Label a");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Session name" }), { key: "Escape" });
    fireEvent.keyDown(screen.getByTestId("run-pane-name-0"), { key: "F2" });
    expect(screen.getByRole("textbox", { name: "Session name" })).toBeInTheDocument();
  });

  it("says what the session is doing: the command while it runs, else its role, and when it didn't start", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const doing = (slot: number) => screen.getByTestId(`run-pane-doing-${slot}`);
    expect(doing(0)).toHaveTextContent("shell at the prompt");
    expect(doing(0).className).toContain("font-mono");
    expect(doing(0).className).toContain("text-octo-mute");

    patch("a", { busy: true, command: "npm run dev", role: "dev" });
    expect(doing(0)).toHaveTextContent("npm run dev");
    expect(doing(0).className).toContain("text-octo-sage");
    // Work never borrows brass.
    const icon = screen.getByTestId("run-pane-caption-0").querySelector("svg")!;
    expect(icon.getAttribute("class")).toContain("text-octo-ivory");
    expect(`${icon.getAttribute("class")} ${doing(0).className}`).not.toContain("brass");

    patch("b", { failed: true, running: false });
    expect(doing(1)).toHaveTextContent("didn't start");
    expect(doing(1).className).toContain("text-octo-rouge");
  });

  it("carries the Restored badge and the jump key", async () => {
    seed(["a", "b"], ["a", "b"], 0);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(screen.queryByTestId("run-pane-restored-1")).toBeNull();
    patch("b", { restored: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    const badge = screen.getByTestId("run-pane-restored-1");
    expect(badge).toHaveTextContent("Restored");
    expect(badge).toHaveAttribute("title", "Reattached from the previous Octopush run");

    // The focused pane shows its key; another shows it under the pointer.
    expect(screen.getByTestId("run-pane-jump-0")).toHaveTextContent("⌘⌥1");
    expect(screen.getByTestId("run-pane-jump-0").className).toContain("opacity-100");
    expect(screen.getByTestId("run-pane-jump-1")).toHaveTextContent("⌘⌥2");
    expect(screen.getByTestId("run-pane-jump-1").className).toContain("opacity-0 group-hover/caption:opacity-100");
  });

  it("Open beside… asks for the session to pair; with no room it replaces this pane", () => {
    seed(["a", "b", "c", "d", "e"], ["a", "b"], 0);
    const onOpenBeside = vi.fn();
    render(<RunPanes workspaceId={WS} onOpenBeside={onOpenBeside} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-1"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Open beside…/ }));
    expect(onOpenBeside).toHaveBeenCalledTimes(1);
    expect(run().focused).toBe(0);

    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, slots: ["a", "b", "c", "d"], ratios: [0.5, 0.5] })));
    fireEvent.click(screen.getByTestId("run-pane-menu-2"));
    expect(screen.queryByRole("menuitem", { name: /Open beside…/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: /Replace in this pane…/ }));
    expect(onOpenBeside).toHaveBeenCalledTimes(2);
    // The pick replaces the focused pane, so this one took the focus first.
    expect(run().focused).toBe(2);
  });

  it("offers no Open beside when it could do nothing", () => {
    seed(["a", "b", "c", "d"], ["a", "b", "c", "d"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    expect(screen.queryByRole("menuitem", { name: /Open beside|Replace in this pane/ })).toBeNull();
  });

  it("tells the layout button how two panes sit at this width", () => {
    sized(1600);
    seed(["a", "b"], ["a"]);
    const { unmount } = render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(useTerminalLayoutStore.getState().splitByWs[WS]).toBe("side");
    unmount();
    sized(900);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(useTerminalLayoutStore.getState().splitByWs[WS]).toBe("stacked");
  });

  it("swaps from the caption menu (focus stays with its session), and leaves from it", () => {
    seed(["a", "b"], ["a", "b"], 0);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    expect(screen.getByRole("menu")).toHaveTextContent("Swap with…");
    fireEvent.click(screen.getByRole("menuitem", { name: "Label b" }));
    expect(run().slots).toEqual(["b", "a"]);
    expect(run().focused).toBe(1);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("a");

    fireEvent.click(screen.getByTestId("run-pane-menu-1"));
    fireEvent.click(screen.getByRole("menuitem", { name: /Leave the view/ }));
    expect(run().slots).toEqual(["b"]);
    expect(useTerminalsStore.getState().getTerminals(WS)).toHaveLength(2);
  });

  it("resizes from the keyboard, evens on double-click, and stays within 20–80%", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const divider = screen.getByRole("separator", { name: "Resize the panes" });
    expect(divider).toHaveAttribute("title", "Drag to resize · Double-click to even");
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(run().ratios[0]).toBeCloseTo(0.55);
    fireEvent.keyDown(divider, { key: "ArrowLeft", shiftKey: true });
    expect(run().ratios[0]).toBeCloseTo(0.54);
    for (let i = 0; i < 10; i++) fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(run().ratios[0]).toBeCloseTo(0.8);
    fireEvent.doubleClick(divider);
    expect(run().ratios[0]).toBe(0.5);
  });

  it("drags the divider, refitting on frames and telling the PTY only on release", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const divider = screen.getByRole("separator");
    const area = divider.parentElement!;
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue({ left: 100, width: 1000 } as DOMRect);
    fireEvent.pointerDown(divider, { button: 0, pointerId: 1 });
    expect(useTerminalLayoutStore.getState().resizing).toBe(true);
    fireEvent.pointerMove(divider, { clientX: 400, pointerId: 1 });
    expect(run().ratios[0]).toBeCloseTo(0.3);
    fireEvent.pointerUp(divider, { pointerId: 1 });
    expect(useTerminalLayoutStore.getState().resizing).toBe(false);
  });

  it("an empty seat invites a session: a click opens the switcher, its CTA opens one here", async () => {
    seed(["a"], ["a", null], 0);
    mockIpc.createTerminal.mockResolvedValue({ id: "n", label: "Terminal 2", position: 1 });
    const onOpenBeside = vi.fn();
    render(<RunPanes workspaceId={WS} onOpenBeside={onOpenBeside} />);
    const seat = screen.getByTestId("run-empty-seat");
    expect(seat).toHaveTextContent("Beside");
    expect(seat).toHaveTextContent("Bring a session alongside.");
    // The label voice, not a brass mono eyebrow; the CTA is an everyday
    // ghost button in sans, not a serif phrase.
    expect(screen.getByText("Beside").className).toContain("octo-label");
    expect(screen.getByText("Beside").className).not.toContain("brass");
    const cta = screen.getByRole("button", { name: "Open a new session here" });
    expect(cta.dataset.variant).toBe("ghost");
    expect(cta.className).not.toContain("font-serif");
    expect(published()).toEqual(["a"]);

    fireEvent.click(seat);
    expect(onOpenBeside).toHaveBeenCalledTimes(1);
    expect(run().focused).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open a new session here" }));
    });
    expect(onOpenBeside).toHaveBeenCalledTimes(1);
    expect(run().slots).toEqual(["a", "n"]);
  });

  it("rounds the card's bottom corners on the panes that reach them, and no other corner", () => {
    const r = "calc(var(--radius-card) - 1px)";
    const corners = (count: number, orientation: "side" | "stacked") =>
      paneGrid(count, orientation, evenRatios(count)).areas.map(paneCorners);
    // One pane holds both bottom corners.
    expect(corners(1, "side")).toEqual([`0 0 ${r} ${r}`]);
    // Two side by side: one corner each. Stacked: the lower pane holds both.
    expect(corners(2, "side")).toEqual([`0 0 0 ${r}`, `0 0 ${r} 0`]);
    expect(corners(2, "stacked")).toEqual([undefined, `0 0 ${r} ${r}`]);
    // Three around a large slot 0.
    expect(corners(3, "side")).toEqual([`0 0 0 ${r}`, undefined, `0 0 ${r} 0`]);
    expect(corners(3, "stacked")).toEqual([undefined, `0 0 0 ${r}`, `0 0 ${r} 0`]);
    // Four: only the bottom row.
    expect(corners(4, "side")).toEqual([undefined, undefined, `0 0 0 ${r}`, `0 0 ${r} 0`]);
  });

  it("publishes each pane's corners with its slot, and splits the panes with the soft hairline", () => {
    sized(1400);
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const radiusOf = (id: string) =>
      Object.values(useTerminalSlotsStore.getState().slots).find((s) => s.terminalId === id)?.radius;
    expect(radiusOf("a")).toBe("0 0 0 calc(var(--radius-card) - 1px)");
    expect(radiusOf("b")).toBe("0 0 calc(var(--radius-card) - 1px) 0");
    expect(screen.getByRole("separator").className).toContain("bg-octo-hairline-soft");
  });

  it("lays three panes around a large slot 0, with a main and a side divider", () => {
    seed(["a", "b", "c"], ["a", "b", "c"], 2);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(published()).toEqual(["a", "b", "c"]);
    const [main, side] = screen.getAllByRole("separator");
    expect(main).toHaveAttribute("aria-orientation", "vertical");
    expect(side).toHaveAttribute("aria-orientation", "horizontal");
    // The side divider moves with ↑/↓ and leaves the main split alone.
    fireEvent.keyDown(side, { key: "ArrowDown" });
    fireEvent.keyDown(side, { key: "ArrowRight" });
    expect(run().ratios[0]).toBe(0.5);
    expect(run().ratios[1]).toBeCloseTo(0.55);
    fireEvent.doubleClick(side);
    expect(run().ratios).toEqual([0.5, 0.5]);
  });

  it("keeps an orientation override at three panes, and has no layout choices in a pane's menu", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    // Orientation and pane count live on the session line's layout button.
    fireEvent.click(screen.getByTestId("run-pane-menu-0"));
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    expect(screen.getByRole("menu")).not.toHaveTextContent(/Stack|Side by side|Automatic/);
    fireEvent.keyDown(window, { key: "Escape" });

    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => setOrientation(l, "stacked")));
    expect(screen.getByRole("separator")).toHaveAttribute("aria-orientation", "horizontal");
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowUp" });
    expect(run().ratios[0]).toBeCloseTo(0.45);

    // The override holds at three panes.
    act(() => useTerminalsStore.getState().openBeside(WS, null));
    expect(screen.getAllByRole("separator")[0]).toHaveAttribute("aria-orientation", "horizontal");
    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => setOrientation(l, "auto")));
    expect(screen.getAllByRole("separator")[0]).toHaveAttribute("aria-orientation", "vertical");
  });

  it("never changes orientation on a drag or an even: wide stays side by side", () => {
    sized(1600);
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const divider = () => screen.getByRole("separator");
    expect(divider()).toHaveAttribute("aria-orientation", "vertical");
    fireEvent.pointerDown(divider(), { button: 0, pointerId: 1 });
    // 480px is under 72 columns (≈ 562px): the split doesn't decide, the width does.
    fireEvent.pointerMove(divider(), { clientX: 480, pointerId: 1 });
    expect(run().ratios[0]).toBeCloseTo(0.3);
    expect(divider()).toHaveAttribute("aria-orientation", "vertical");
    fireEvent.pointerMove(divider(), { clientX: 720, pointerId: 1 });
    fireEvent.pointerUp(divider(), { pointerId: 1 });
    expect(run().ratios[0]).toBeCloseTo(0.45);
    expect(divider()).toHaveAttribute("aria-orientation", "vertical");
    fireEvent.doubleClick(divider());
    expect(run().ratios[0]).toBe(0.5);
    expect(divider()).toHaveAttribute("aria-orientation", "vertical");
  });

  it("stacks under 72 columns at an even split, and a divider never un-stacks it", () => {
    sized(1100);
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const divider = () => screen.getByRole("separator");
    expect(divider()).toHaveAttribute("aria-orientation", "horizontal");
    fireEvent.keyDown(divider(), { key: "ArrowDown" });
    expect(run().ratios[0]).toBeCloseTo(0.55);
    expect(divider()).toHaveAttribute("aria-orientation", "horizontal");
    fireEvent.doubleClick(divider());
    expect(divider()).toHaveAttribute("aria-orientation", "horizontal");
  });

  it("decides again when the count changes: narrow three stack, four are the grid", () => {
    sized(1000);
    seed(["a", "b", "c", "d"], ["a", "b", "c"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const orientations = () => screen.getAllByRole("separator").map((d) => d.getAttribute("aria-orientation"));
    expect(orientations()).toEqual(["horizontal", "vertical"]);
    act(() => useTerminalsStore.getState().openBeside(WS, "d"));
    expect(orientations()).toEqual(["vertical", "horizontal"]);
    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => leaveView(l, 3)));
    expect(orientations()).toEqual(["horizontal", "vertical"]);
  });

  it("lays the panes out as grid tracks that glide, except during a drag", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const area = screen.getByTestId("run-pane-0").parentElement!;
    expect(area.style.gridTemplateColumns).toBe("0.5fr 0.5fr");
    expect(area.style.gridTemplateRows).toBe("1fr 0fr");
    expect(area.style.transition).toContain("grid-template-rows var(--dur-standard) var(--ease-octo)");
    expect(screen.getByTestId("run-pane-1").style.gridColumn).toBe("2 / 3");

    fireEvent.pointerDown(screen.getByRole("separator"), { button: 0, pointerId: 1 });
    expect(area.style.transition).toBe("");
    fireEvent.pointerUp(screen.getByRole("separator"), { pointerId: 1 });
  });

  it("puts four panes in a 2×2 grid with one shared cross and no orientation choice", () => {
    sized(700);
    seed(["a", "b", "c", "d"], ["a", "b", "c", "d"], 3);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    vi.restoreAllMocks();
    expect(published()).toEqual(["a", "b", "c", "d"]);
    // Narrow, yet still the grid: the 72-column rule doesn't apply at four.
    const dividers = screen.getAllByRole("separator");
    expect(dividers.map((d) => d.getAttribute("aria-orientation"))).toEqual(["vertical", "horizontal"]);
    fireEvent.keyDown(dividers[1], { key: "ArrowDown", shiftKey: true });
    expect(run().ratios).toEqual([0.5, 0.51]);
    fireEvent.click(screen.getByTestId("run-pane-menu-3"));
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    expect(screen.getByRole("menu")).toHaveTextContent("Leave the view");

    // Leaving a pane shifts the rest down and lays out three.
    fireEvent.click(screen.getByRole("menuitem", { name: /Leave the view/ }));
    fireEvent.click(screen.getByTestId("run-pane-leave-1"));
    expect(run().slots).toEqual(["a", "c"]);
  });

  it("ends a drag the divider never saw released, so the PTYs get their size again", () => {
    seed(["a", "b"], ["a", "b"]);
    const { unmount } = render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.pointerDown(screen.getByRole("separator"), { button: 0, pointerId: 1 });
    expect(document.body.style.cursor).toBe("col-resize");
    // The view drops to one pane mid-drag.
    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, slots: ["a"], focused: 0, ratios: [] })));
    expect(useTerminalLayoutStore.getState().resizing).toBe(false);
    expect(document.body.style.cursor).toBe("");

    // And when Run goes away mid-drag.
    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, slots: ["a", "b"], ratios: [0.5] })));
    fireEvent.pointerDown(screen.getByRole("separator"), { button: 0, pointerId: 1 });
    unmount();
    expect(useTerminalLayoutStore.getState().resizing).toBe(false);
    expect(document.body.style.cursor).toBe("");
  });
});
