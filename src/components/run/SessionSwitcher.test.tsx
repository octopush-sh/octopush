/**
 * Tests for the ⌘⌥K session switcher — the palette that answers "which
 * session do I want" when the session line's icons aren't enough.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import type { SessionRole } from "../../lib/sessionRole";

const mockIpc = {
  listTerminals: vi.fn(),
  createTerminal: vi.fn(),
  renameTerminal: vi.fn<(id: string, label: string) => Promise<void>>(),
  deleteTerminal: vi.fn<(id: string) => Promise<void>>(),
  listPtySessions: vi.fn(),
};
vi.mock("../../lib/ipc", () => ({ ipc: mockIpc }));

const { useTerminalsStore } = await import("../../stores/terminalsStore");
const { useTerminalLayoutStore } = await import("../../stores/terminalLayoutStore");
const { useAttentionStore } = await import("../../stores/attentionStore");
const { SessionSwitcher, orderWaitingFirst } = await import("./SessionSwitcher");

const WS = "ws-switcher";

function seed(
  sessions: Array<{ id: string; label: string; role?: SessionRole; busy?: boolean; command?: string }>,
  activeId?: string,
) {
  useTerminalsStore.setState({
    terminalsByWs: {
      [WS]: sessions.map((s, i) => ({
        id: s.id,
        label: s.label,
        position: i,
        running: true,
        busy: s.busy ?? false,
        restored: false,
        role: s.role ?? ("shell" as SessionRole),
        command: s.command ?? null,
      })),
    },
    activeByWs: { [WS]: activeId ?? sessions[0]?.id ?? null },
  });
}

beforeEach(() => {
  useTerminalsStore.setState({ terminalsByWs: {}, activeByWs: {} });
  useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, talkByWs: {}, talkFocusedByWs: {} });
  useAttentionStore.setState({ flagsByWs: {}, waitsByTerminal: {}, waitingByTerminal: {}, soundEnabled: false });
  vi.clearAllMocks();
});

describe("SessionSwitcher — waiting sessions first", () => {
  it("orders waits oldest first, then on-screen waits, then the rest in rail order", () => {
    const rows = ["a", "b", "c", "d", "e"].map((id, index) => ({ t: { id }, index }));
    const waits: Record<string, { reason: "permission" | "input"; since: number | null }> = {
      d: { reason: "input", since: 200 },
      b: { reason: "permission", since: 100 },
      e: { reason: "input", since: null },
    };
    const out = orderWaitingFirst(rows, (id) => waits[id] ?? null);
    expect(out.map((r) => r.t.id)).toEqual(["b", "d", "e", "a", "c"]);
    // Each row keeps its own ⌘⌥N address.
    expect(out.map((r) => r.index)).toEqual([1, 3, 4, 0, 2]);
  });

  it("lists the oldest waiting session first with its number, suffix and 'here' intact", () => {
    vi.useFakeTimers();
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }, { id: "c", label: "tests" }], "a");
    vi.setSystemTime(1_000);
    useAttentionStore.getState().ping(WS, "terminal", "c", "permission");
    vi.setSystemTime(2_000);
    useAttentionStore.getState().ping(WS, "terminal", "b", "input");
    vi.useRealTimers();
    const onClose = vi.fn();
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} />);

    const rows = screen.getAllByRole("option").filter((r) => r.dataset.testid?.startsWith("session-switcher-row-"));
    expect(rows.map((r) => r.dataset.testid)).toEqual([
      "session-switcher-row-c",
      "session-switcher-row-b",
      "session-switcher-row-a",
    ]);
    expect(rows[0].textContent).toContain("3");
    expect(screen.getByTestId("session-switcher-waiting-c").textContent).toContain("waiting on permission");
    expect(screen.getByTestId("session-switcher-waiting-b").textContent).toContain("waiting on your input");
    expect(screen.queryByTestId("session-switcher-waiting-a")).toBeNull();
    expect(rows[2].textContent).toContain("here");

    // ⏎ goes to the longest wait.
    fireEvent.keyDown(screen.getByTestId("session-switcher-input"), { key: "Enter" });
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("c");
  });
});

describe("SessionSwitcher — Talk's seat", () => {
  it("lists every session but the seat's own, Run's shown ones too, and seats the pick", () => {
    const onClose = vi.fn();
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }, { id: "c", label: "tests" }]);
    show(["a", "b"], 1);
    useTerminalLayoutStore.getState().seatTalkSession(WS, "c");
    const run = useTerminalLayoutStore.getState().getRun(WS);
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} talk />);

    expect(screen.getByPlaceholderText("Which session sits beside this one?")).toBeTruthy();
    expect(screen.queryByTestId("session-switcher-row-c")).toBeNull();
    expect(screen.getByTestId("session-switcher-row-a")).toBeTruthy();
    expect(screen.getByTestId("session-switcher-new").textContent).toBe("Open a new session beside");

    fireEvent.keyDown(screen.getByTestId("session-switcher-input"), { key: "Enter" });
    expect(useTerminalLayoutStore.getState().getTalk(WS)).toMatchObject({ terminalId: "a", open: true });
    // Run is untouched: same layout, same focused session.
    expect(useTerminalLayoutStore.getState().getRun(WS)).toBe(run);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("b");
    expect(onClose).toHaveBeenCalled();
  });
});

/** Put `slots` on screen, focusing `focused`. */
function show(slots: (string | null)[], focused = 0) {
  useTerminalsStore.getState().updateLayout(WS, (l) => ({ ...l, slots, focused }));
}
const slots = () => useTerminalLayoutStore.getState().getRun(WS).slots;
const FIVE = ["a", "b", "c", "d", "e"].map((id) => ({ id, label: `Label ${id}` }));

describe("SessionSwitcher — pairing", () => {
  it("asks which session sits beside and lists only sessions not on screen", () => {
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }, { id: "c", label: "tests" }]);
    show(["a"]);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} pairing />);

    expect(screen.getByPlaceholderText("Which session sits beside this one?")).toBeTruthy();
    expect(screen.queryByTestId("session-switcher-row-a")).toBeNull();
    // Rows keep their rail number.
    expect(screen.getByTestId("session-switcher-row-c").textContent).toContain("3");
    expect(screen.getByTestId("session-switcher-new").textContent).toBe("Open a new session beside");
    expect(screen.queryByTestId("session-switcher-replaces")).toBeNull();
  });

  it("lists loose sessions first, and a pick from another grid moves it out of that grid (#1576)", () => {
    const onClose = vi.fn();
    seed(FIVE);
    show(["a", "b"]);
    useTerminalsStore.getState().startGrid(WS, "d");
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} pairing />);

    const rows = screen.getAllByRole("option").filter((r) => r.dataset.testid?.startsWith("session-switcher-row-"));
    expect(rows.map((r) => r.dataset.testid?.replace("session-switcher-row-", ""))).toEqual(["c", "e", "a", "b"]);
    // Rows keep their tab number: grid 1's tabs come first.
    expect(screen.getByTestId("session-switcher-row-a").textContent).toContain("1");

    fireEvent.click(screen.getByTestId("session-switcher-row-b"));
    expect(slots()).toEqual(["d", "b"]);
    expect(useTerminalLayoutStore.getState().getRun(WS).parked?.map((g) => g.slots)).toEqual([["a"]]);
  });

  it("puts the pick in a new pane beside, then closes", () => {
    const onClose = vi.fn();
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }]);
    show(["a"]);
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} pairing />);

    fireEvent.keyDown(screen.getByTestId("session-switcher-input"), { key: "Enter" });
    expect(slots()).toEqual(["a", "b"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("b");
    expect(onClose).toHaveBeenCalled();
  });

  it("with four panes full, a pick asks which pane next, the focused one preselected", () => {
    seed(FIVE);
    show(["a", "b", "c"], 0);
    const { unmount } = render(<SessionSwitcher workspaceId={WS} onClose={() => {}} pairing />);
    // Three panes still have room for a fourth.
    expect(screen.queryByTestId("session-switcher-replaces")).toBeNull();
    unmount();

    const onClose = vi.fn();
    show(["a", "b", "c", "d"], 2);
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} pairing />);
    expect(screen.getByTestId("session-switcher-replaces").textContent).toBe(
      "Four panes are full: you pick the pane next.",
    );
    const input = screen.getByTestId("session-switcher-input");
    fireEvent.keyDown(input, { key: "Enter" });
    // Nothing moved yet: the second step lists the panes.
    expect(slots()).toEqual(["a", "b", "c", "d"]);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId("session-switcher-row-e")).toBeNull();
    expect(screen.getByTestId("session-switcher-replaces").textContent).toBe(
      "Label e takes the pane you pick; the session there keeps running.",
    );
    const panes = screen.getAllByRole("option");
    expect(panes.map((p) => p.textContent)).toEqual([
      "Label atop-left",
      "Label btop-right",
      "Label cbottom-left",
      "Label dbottom-right",
    ]);
    // The same rows as Show in pane…: the layout's mini-map with the slot filled.
    expect(panes[1].querySelector("svg")).toHaveAttribute("data-slot", "1");
    expect(panes[1]).toHaveAttribute("title", "Show Label e in the top-right pane · Label b keeps running");
    expect(panes[2]).toHaveAttribute("aria-selected", "true");
    expect(panes[0]).toHaveAttribute("data-tour", "run-pair-pane");
    // ⏎⏎: the focused pane.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(slots()).toEqual(["a", "b", "e", "d"]);
    expect(onClose).toHaveBeenCalled();
  });

  it("the pane step moves with the arrow keys, takes a click, and ⌫ goes back to the sessions", () => {
    seed(FIVE);
    show(["a", "b", "c", "d"], 0);
    const { unmount } = render(<SessionSwitcher workspaceId={WS} onClose={() => {}} pairing />);
    const input = screen.getByTestId("session-switcher-input");
    fireEvent.click(screen.getByTestId("session-switcher-row-e"));
    expect(input).toHaveAttribute("readonly");
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Backspace" });
    // Back, and nothing was closed or moved.
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    expect(screen.getByTestId("session-switcher-row-e")).toBeTruthy();
    expect(input).not.toHaveAttribute("readonly");

    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(slots()).toEqual(["a", "b", "e", "d"]);
    unmount();

    show(["a", "b", "c", "d"], 0);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} pairing />);
    fireEvent.click(screen.getByTestId("session-switcher-row-e"));
    fireEvent.click(screen.getByTestId("pane-picker-slot-3"));
    expect(slots()).toEqual(["a", "b", "c", "e"]);
  });

  it("⌘⌥K's ⌥⏎ asks for the pane while a session is shown on its own over a full grid", () => {
    seed([...FIVE, { id: "f", label: "Label f" }]);
    show(["a", "b", "c", "d"], 3);
    act(() => useTerminalsStore.getState().setActive(WS, "e"));
    expect(useTerminalLayoutStore.getState().getRun(WS).solo).toBe("e");
    const { unmount } = render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);
    // The focused pane is hidden behind the solo view: the pane is asked for.
    expect(screen.getByTestId("session-switcher-alt-hint").textContent).toBe("⌥⏎ · Pick a pane");
    {
      const input = screen.getByTestId("session-switcher-input");
      for (let i = 0; i < 5; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter", altKey: true });
      expect(screen.getByTestId("pane-picker-slot-3")).toHaveAttribute("aria-selected", "true");
      fireEvent.keyDown(input, { key: "ArrowUp" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(slots()).toEqual(["a", "b", "f", "d"]);
      // The pick changed the grid, so the grid is back on screen.
      expect(useTerminalLayoutStore.getState().getRun(WS).solo).toBeUndefined();
    }
    unmount();
    show(["a", "b", "c", "d"], 3);
    act(() => useTerminalsStore.getState().setActive(WS, "e"));
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);
    // ⏎ shows the pick as a tab click does: f takes the solo view, the grid stays.
    const input = screen.getByTestId("session-switcher-input");
    for (let i = 0; i < 5; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(slots()).toEqual(["a", "b", "c", "d"]);
    expect(useTerminalLayoutStore.getState().getRun(WS).solo).toBe("f");
  });

  it("opens a new session straight into the empty seat", async () => {
    seed([{ id: "a", label: "main" }]);
    show(["a", null]);
    mockIpc.createTerminal.mockResolvedValue({ id: "new", label: "Terminal 2", position: 1 });
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} pairing />);

    await act(async () => {
      fireEvent.click(screen.getByTestId("session-switcher-new"));
    });
    expect(mockIpc.createTerminal).toHaveBeenCalledWith(WS, "Terminal 2");
    // The seat takes it; the pane that was focused still shows "a".
    expect(slots()).toEqual(["a", "new"]);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("new");
  });

  it("Escape closes the pairing switcher and leaves the layout alone", () => {
    const onClose = vi.fn();
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }]);
    show(["a"]);
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} pairing />);

    fireEvent.keyDown(screen.getByTestId("session-switcher-input"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(slots()).toEqual(["a"]);
    expect(useTerminalLayoutStore.getState().getRun(WS).focused).toBe(0);
    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("a");
  });

  it("still closes the selected session with Backspace on an empty query", () => {
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }]);
    show(["a"]);
    mockIpc.deleteTerminal.mockResolvedValue(undefined);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} pairing />);

    fireEvent.keyDown(screen.getByTestId("session-switcher-input"), { key: "Backspace" });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("b");
  });

  it("⌥⏎ in ⌘⌥K opens the selected session beside instead of switching", () => {
    const onClose = vi.fn();
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }]);
    show(["a"]);
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} />);

    const input = screen.getByTestId("session-switcher-input");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    expect(slots()).toEqual(["a", "b"]);
    expect(onClose).toHaveBeenCalled();
  });

  it("the ⌘⌥K footer says ⌥⏎ asks for a pane once there is no room left", () => {
    seed(FIVE);
    show(["a"]);
    const { unmount } = render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);
    expect(screen.getByTestId("session-switcher-alt-hint").textContent).toBe("⌥⏎ · Beside");
    unmount();

    show(["a", "b", "c", "d"], 0);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);
    expect(screen.getByTestId("session-switcher-alt-hint").textContent).toBe("⌥⏎ · Pick a pane");
    // The header line stays a pairing-mode thing until the pane step.
    expect(screen.queryByTestId("session-switcher-replaces")).toBeNull();
    const input = screen.getByTestId("session-switcher-input");
    for (let i = 0; i < 4; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    expect(slots()).toEqual(["a", "b", "c", "d"]);
    // ⌥⏎ again on the preselected focused pane.
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    expect(slots()).toEqual(["e", "b", "c", "d"]);
  });

  it("⌥⏎ on a session already in a full grid only focuses its pane, with no pane step", () => {
    seed(FIVE);
    show(["a", "b", "c", "d"], 0);
    const onClose = vi.fn();
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} />);
    const input = screen.getByTestId("session-switcher-input");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter", altKey: true });
    expect(slots()).toEqual(["a", "b", "c", "d"]);
    expect(useTerminalLayoutStore.getState().getRun(WS).focused).toBe(1);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("SessionSwitcher", () => {
  it("lists every session with its number and what it is doing", () => {
    seed([
      { id: "a", label: "main", role: "git" },
      { id: "b", label: "dev", role: "dev", busy: true, command: "npm run dev" },
    ]);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);

    const rowA = screen.getByTestId("session-switcher-row-a");
    const rowB = screen.getByTestId("session-switcher-row-b");
    expect(rowA.textContent).toContain("main");
    expect(rowA.textContent).toContain("git");
    // A busy session shows the command itself rather than its role phrase.
    expect(rowB.textContent).toContain("npm run dev");
  });

  it("marks where you already are", () => {
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }], "b");
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);

    expect(screen.getByTestId("session-switcher-row-b").textContent).toContain("here");
    expect(screen.getByTestId("session-switcher-row-a").textContent).not.toContain("here");
  });

  it("filters on label, role and running command", () => {
    seed([
      { id: "a", label: "main", role: "git" },
      { id: "b", label: "dev", role: "dev", busy: true, command: "npm run dev" },
    ]);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);

    fireEvent.change(screen.getByTestId("session-switcher-input"), { target: { value: "npm" } });
    expect(screen.queryByTestId("session-switcher-row-a")).toBeNull();
    expect(screen.getByTestId("session-switcher-row-b")).toBeTruthy();
  });

  it("switches with the arrow keys and Enter, then closes", () => {
    const onClose = vi.fn();
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }], "a");
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} />);

    const input = screen.getByTestId("session-switcher-input");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(useTerminalsStore.getState().getActiveId(WS)).toBe("b");
    expect(onClose).toHaveBeenCalled();
  });

  it("closes a session with Backspace, but only on an empty query", () => {
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }]);
    mockIpc.deleteTerminal.mockResolvedValue(undefined);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);

    const input = screen.getByTestId("session-switcher-input");
    fireEvent.change(input, { target: { value: "dev" } });
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("a");
  });

  it("does not fire the same close twice on a fast double ⌫", async () => {
    seed([{ id: "a", label: "main" }, { id: "b", label: "dev" }]);
    // A delete that hasn't resolved yet still holds the row in the list, so a
    // second press would delete the same id and toast a failure for a session
    // that closed perfectly well.
    let resolve!: () => void;
    mockIpc.deleteTerminal.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);

    const input = screen.getByTestId("session-switcher-input");
    fireEvent.keyDown(input, { key: "Backspace" });
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledTimes(1);

    resolve();
  });

  it("asks before ⌫ closes a session that is busy; Escape keeps it and the palette stays", async () => {
    seed([
      { id: "a", label: "agent", busy: true, command: "claude", role: "agent" },
      { id: "b", label: "dev" },
    ]);
    mockIpc.deleteTerminal.mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} />);
    const input = screen.getByTestId("session-switcher-input");

    fireEvent.keyDown(input, { key: "Backspace" });
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", { name: "Confirm closing the session" });
    expect(dialog).toHaveTextContent("claude is still running in agent.");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep the session" }));

    // Escape answers the question on top, not the palette under it.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Confirm closing the session" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    expect(screen.getByTestId("session-switcher-row-a")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Backspace" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close the session" }));
    });
    expect(mockIpc.deleteTerminal).toHaveBeenCalledWith("a");
    expect(mockIpc.deleteTerminal).toHaveBeenCalledTimes(1);
  });

  it("asks before ⌫ closes a quiet session that waits on the user", () => {
    seed([
      { id: "a", label: "main" },
      { id: "b", label: "agent", command: "claude", role: "agent" },
    ]);
    act(() => useAttentionStore.getState().ping(WS, "terminal", "b", "permission"));
    render(<SessionSwitcher workspaceId={WS} onClose={vi.fn()} />);
    // The waiting session lists first, so ⌫ means it.
    fireEvent.keyDown(screen.getByTestId("session-switcher-input"), { key: "Backspace" });
    expect(mockIpc.deleteTerminal).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Confirm closing the session" })).toHaveTextContent(
      "claude is waiting on permission in agent.",
    );
  });

  it("opens a new session from the last row", () => {
    seed([{ id: "a", label: "main" }]);
    mockIpc.createTerminal.mockResolvedValue({ id: "new", label: "Terminal 2", position: 1 });
    const onClose = vi.fn();
    render(<SessionSwitcher workspaceId={WS} onClose={onClose} />);

    fireEvent.click(screen.getByTestId("session-switcher-new"));
    expect(mockIpc.createTerminal).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("says so when nothing matches instead of showing an empty box", () => {
    seed([{ id: "a", label: "main" }]);
    render(<SessionSwitcher workspaceId={WS} onClose={() => {}} />);

    fireEvent.change(screen.getByTestId("session-switcher-input"), { target: { value: "zzz" } });
    expect(screen.getByText("No session matches that.")).toBeTruthy();
  });
});
