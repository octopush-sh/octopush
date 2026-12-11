/**
 * ⌘D as App wires it (`openBesideShortcut`): a session shown on its own goes
 * beside through `openSoloBeside`; otherwise Open beside pairs or adds a seat.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../lib/ipc", () => ({ ipc: {} }));
vi.mock("../Toasts", () => ({ pushToast: vi.fn() }));
let modalOpen = false;
vi.mock("../ModalShell", () => ({ isModalOpen: () => modalOpen }));

const { openBesideShortcut } = await import("./openBeside");
const { useTerminalsStore } = await import("../../stores/terminalsStore");
const { useTerminalLayoutStore } = await import("../../stores/terminalLayoutStore");

const ws = "ws-beside";
const session = (id: string, position: number) => ({
  id, label: id, position, running: true, busy: false, restored: false, role: "shell" as const, command: null,
});
const run = () => useTerminalLayoutStore.getState().getRun(ws);

/** Seed `ids` as sessions and put `slots` on screen, focusing `focused`. */
function seed(ids: string[], slots: (string | null)[], focused = 0) {
  useTerminalsStore.setState({ terminalsByWs: { [ws]: ids.map(session) } });
  useTerminalsStore.getState().updateLayout(ws, (l) => ({ ...l, slots, focused, ratios: [] }));
}

describe("⌘D, Open beside, as App wires it", () => {
  beforeEach(() => {
    useTerminalsStore.setState({ terminalsByWs: {}, activeByWs: {}, setupByTerminal: {} });
    useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, talkByWs: {}, talkFocusedByWs: {}, pickPaneByWs: {} });
    modalOpen = false;
  });

  it("puts the session shown on its own beside, and never opens the pairing switcher for it", () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    useTerminalsStore.getState().setActive(ws, "c");
    expect(run().solo).toBe("c");
    const pair = vi.fn();
    expect(openBesideShortcut(ws, pair)).toBe(true);
    expect(run().slots).toEqual(["a", "b", "c"]);
    expect(run().solo).toBeUndefined();
    expect(pair).not.toHaveBeenCalled();
  });

  it("with four panes full, asks the strip for Show in pane and changes nothing", () => {
    seed(["a", "b", "c", "d", "e"], ["a", "b", "c", "d"], 0);
    useTerminalsStore.getState().setActive(ws, "e");
    const before = run();
    const pair = vi.fn();
    expect(openBesideShortcut(ws, pair)).toBe(true);
    expect(run()).toBe(before);
    expect(useTerminalLayoutStore.getState().pickPaneByWs[ws]).toBe("e");
    expect(pair).not.toHaveBeenCalled();
  });

  it("without a solo view, opens the pairing switcher or an empty seat as before", () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    const pair = vi.fn();
    expect(openBesideShortcut(ws, pair)).toBe(true);
    expect(pair).toHaveBeenCalledTimes(1);

    seed(["a", "b"], ["a", "b"], 0);
    expect(openBesideShortcut(ws, pair)).toBe(true);
    expect(run().slots).toEqual(["a", "b", null]);
    expect(pair).toHaveBeenCalledTimes(1);
  });

  it("does nothing under another dialog, or with no workspace", () => {
    seed(["a", "b", "c"], ["a", "b"], 0);
    useTerminalsStore.getState().setActive(ws, "c");
    const before = run();
    const pair = vi.fn();
    modalOpen = true;
    expect(openBesideShortcut(ws, pair)).toBe(false);
    modalOpen = false;
    expect(openBesideShortcut(null, pair)).toBe(false);
    expect(run()).toBe(before);
    expect(pair).not.toHaveBeenCalled();
  });
});
