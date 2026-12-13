import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

const mockIpc = {
  createTerminal: vi.fn(),
  renameTerminal: vi.fn<(id: string, label: string) => Promise<void>>(),
  deleteTerminal: vi.fn<(id: string) => Promise<void>>(),
  openFileInSystem: vi.fn<(path: string) => Promise<void>>(),
};
vi.mock("../../lib/ipc", () => ({ ipc: mockIpc }));
const noop = () => {};

const { useTerminalsStore } = await import("../../stores/terminalsStore");
const { useTerminalLayoutStore, evenRatios, leaveView, setOrientation } = await import("../../stores/terminalLayoutStore");
const { useTerminalSlotsStore } = await import("../../stores/terminalSlotsStore");
const { RunPanes, paneCorners } = await import("./RunPanes");
const { paneGrid } = await import("../../stores/terminalLayoutStore");
const { useAttentionStore } = await import("../../stores/attentionStore");
const { useWorkspaceListenersStore } = await import("../../stores/workspaceListenersStore");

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
  it("shows a lone pane as the terminal alone: no line under the tabs repeats its name", () => {
    seed(["a", "b"], ["a"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(published()).toEqual(["a"]);
    // Its name, state, ⌘⌥N and menu are its tab's (owner feedback on v0.4.169).
    expect(screen.queryByTestId("run-pane-caption-0")).toBeNull();
    expect(screen.queryByText("Label a")).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    expect(screen.queryByTestId("run-pane-leave-0")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows nothing to name for a lone pane with no session yet", () => {
    seed(["a"], [null]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(screen.queryByTestId("run-pane-caption-0")).toBeNull();
    expect(screen.queryByTestId("run-empty-seat")).toBeNull();
    expect(published()).toEqual([]);
  });

  it("labels each pane of a split with its session, the focused one ivory; a press focuses", () => {
    seed(["a", "b"], ["a", "b"], 1);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(published()).toEqual(["a", "b"]);
    const label = (slot: number) => screen.getByTestId(`run-pane-caption-${slot}`);
    expect(label(0)).toHaveTextContent("Label a");
    expect(label(0).dataset.focused).toBe("false");
    // A 28px line on the theme's terminal ground, under the card's head: the
    // terminal ground toggle changes xterm alone, never this line.
    expect(label(0).className).toContain("h-7");
    expect(label(0).className).toContain("bg-octo-terminal-bg");
    expect(label(0).className).toContain("border-octo-hairline-soft");
    // Focused: ivory name over a border-strong line. The other: sage, mute icon.
    expect(label(1).className).toContain("var(--color-octo-border-strong)");
    expect(screen.getByTestId("run-pane-name-1").className).toContain("text-octo-ivory");
    expect(label(0).className).not.toContain("border-strong");
    expect(screen.getByTestId("run-pane-name-0").className).toContain("text-octo-sage");
    // What it is doing rides the name's title; the words are the tab's. The
    // icon names the role.
    expect(screen.getByTestId("run-pane-name-0")).toHaveAttribute("title", "Label a · shell at the prompt");
    expect(screen.getByTestId("run-pane-role-0")).toHaveAttribute("title", "shell at the prompt");
    patch("b", { role: "dev" });
    expect(screen.getByTestId("run-pane-role-1")).toHaveAttribute("title", "dev server");

    // A press on a label focuses its pane without moving sessions.
    fireEvent.click(label(0));
    expect(run().slots).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("a");
  });

  it("shows the port a server-role session serves, which opens it without moving the focus (#1599)", () => {
    seed(["a", "b"], ["a", "b"], 1);
    mockIpc.openFileInSystem.mockResolvedValue(undefined);
    act(() =>
      useWorkspaceListenersStore.setState({
        byWs: {
          [WS]: [
            { port: 3000, pid: 7, process: "node", inBlock: false, terminal: "a" },
            { port: 40021, pid: 8, process: "node", inBlock: true, terminal: "a" },
            { port: 40022, pid: 9, process: "node", inBlock: true, terminal: "b" },
          ],
        },
      }),
    );
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    // A shell at the prompt shows none, even under a listener.
    expect(screen.queryByTestId("run-pane-port-0")).toBeNull();
    patch("a", { role: "dev" });
    // The block's port first.
    const port = screen.getByTestId("run-pane-port-0");
    expect(port).toHaveTextContent(":40021");
    expect(port).toHaveAttribute("title", "Open http://localhost:40021 in your browser");
    expect(screen.queryByTestId("run-pane-port-1")).toBeNull();
    fireEvent.click(port);
    expect(mockIpc.openFileInSystem).toHaveBeenCalledWith("http://localhost:40021");
    expect(useTerminalsStore.getState().getActiveId(WS)).not.toBe("a");
    act(() => useWorkspaceListenersStore.setState({ byWs: {} }));
  });

  it("holds no menu, rename, state line or jump key: the tab holds those, once", () => {
    seed(["a", "b"], ["a", "b"], 0);
    patch("a", { busy: true, command: "npm run dev", role: "dev", restored: true });
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const label = screen.getByTestId("run-pane-caption-0");
    // The minus is its one control.
    expect(Array.from(label.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Leave the view",
    ]);
    expect(label).not.toHaveTextContent("npm run dev");
    expect(label).not.toHaveTextContent("⌘⌥1");
    expect(label).not.toHaveTextContent("Restored");
    fireEvent.doubleClick(screen.getByTestId("run-pane-name-0"));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    // Work never borrows brass.
    const icon = screen.getByTestId("run-pane-role-0").querySelector("svg")!.getAttribute("class");
    expect(`${icon} ${screen.getByTestId("run-pane-name-0").className}`).not.toContain("brass");
  });

  it("marks only the label of the on-screen pane Claude Code is waiting on", async () => {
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

  it("leaves the view with the minus, back to one pane, and keeps the session running", () => {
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
    // One pane again: no label, its tab names it.
    expect(screen.queryByTestId("run-pane-caption-0")).toBeNull();
    expect(screen.queryByTestId("run-pane-leave-0")).toBeNull();
  });

  it("labels an empty seat as such, and lets it leave", () => {
    seed(["a"], ["a", null], 0);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    expect(screen.getByTestId("run-pane-caption-1")).toHaveTextContent("Empty seat");
    fireEvent.click(screen.getByTestId("run-pane-leave-1"));
    expect(run().slots).toEqual(["a"]);
  });

  it("puts no close × on any pane, alone or split", () => {
    const closers = () =>
      screen
        .queryAllByTestId(/^run-pane-caption-/)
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

  it("keeps an orientation override at three panes", () => {
    seed(["a", "b"], ["a", "b"]);
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    // Orientation and pane count live on the tabs' layout button.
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

    // Leaving a pane shifts the rest down and lays out three.
    fireEvent.click(screen.getByTestId("run-pane-leave-3"));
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

describe("RunPanes — a session shown on its own", () => {
  const grid4 = ["a", "b", "c", "d"];

  it("shows the solo session alone under a strip that says the grid is kept", () => {
    seed(["a", "b", "c", "d", "e"], grid4, 2);
    act(() => useTerminalsStore.getState().setActive(WS, "e"));
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    // Only the solo session is drawn; the grid's sessions keep running, hidden.
    expect(published()).toEqual(["e"]);
    expect(screen.getByTestId("run-pane-solo")).toBeInTheDocument();
    expect(screen.queryByTestId("run-pane-0")).toBeNull();
    expect(screen.queryByTestId("run-pane-caption-0")).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    const strip = screen.getByTestId("run-solo-strip");
    expect(strip).toHaveTextContent("Shown on its own");
    // The words are the status; the button beside them is not part of it.
    expect(strip).not.toHaveAttribute("role");
    const status = screen.getByRole("status");
    expect(strip.contains(status)).toBe(true);
    expect(status).toHaveTextContent("Shown on its own");
    expect(status).toHaveTextContent("· your 4 panes wait in the grid");
    expect(status.querySelector("button")).toBeNull();
    expect(strip).toHaveTextContent("· your 4 panes wait in the grid");
    expect(strip.className).toContain("octo-rise-in");
    expect(strip).toHaveAttribute("data-tour", "run-solo-strip");
    // The way back: a sans ghost button with the grid's own glyph and ⌘[.
    const back = screen.getByRole("button", { name: /Back to the grid/ });
    expect(back).toHaveAttribute("title", "Back to the grid · ⌘[");
    expect(back).toHaveAttribute("data-variant", "ghost");
    expect(back).toHaveAttribute("data-tour", "run-solo-back");
    expect(back).toHaveTextContent("⌘[");
    expect(back.querySelector("svg")).toHaveAttribute("data-layout", "four");
    // The whole body, with the card's two bottom corners.
    const solo = useTerminalSlotsStore.getState().slots;
    expect(Object.values(solo)[0].radius).toBe(paneCorners({ column: [1, 3], row: [1, 3] }));
  });

  it("Back to the grid brings every pane back where it was, focused as it was", () => {
    seed(["a", "b", "c", "d", "e"], grid4, 3);
    act(() => useTerminalsStore.getState().setActive(WS, "e"));
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    fireEvent.click(screen.getByRole("button", { name: /Back to the grid/ }));
    expect(run().solo).toBeUndefined();
    expect(run().slots).toEqual(grid4);
    expect(run().focused).toBe(3);
    expect(published()).toEqual(grid4);
    expect(screen.queryByTestId("run-solo-strip")).toBeNull();
    expect(screen.getByTestId("run-pane-caption-3").dataset.focused).toBe("true");
    expect(screen.getAllByRole("separator")).toHaveLength(2);
  });

  it("keeps the grid's tracks while solo, so coming back moves nothing", () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    act(() => useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, ratios: [0.3] })));
    const { container } = render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    const area = container.firstElementChild as HTMLElement;
    const columns = area.style.gridTemplateColumns;
    act(() => useTerminalsStore.getState().setActive(WS, "c"));
    expect(area.style.gridTemplateColumns).toBe(columns);
    expect(run().ratios).toEqual([0.3]);
    expect(screen.getByTestId("run-solo-strip")).toHaveTextContent("· your 2 panes wait in the grid");
  });

  it("closing the solo session returns to the grid", async () => {
    seed(["a", "b", "c"], ["a", "b"], 1);
    act(() => useTerminalsStore.getState().setActive(WS, "c"));
    render(<RunPanes workspaceId={WS} onOpenBeside={noop} />);
    await act(async () => {
      await useTerminalsStore.getState().deleteTerminal(WS, "c");
    });
    expect(screen.queryByTestId("run-solo-strip")).toBeNull();
    expect(published()).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("b");
  });
});
