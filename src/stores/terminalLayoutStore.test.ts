import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  leaveView,
  EMPTY_RUN_LAYOUT,
  EMPTY_TALK_SEAT,
  LAYOUTS_KEY,
  pruneTalk,
  readLayouts,
  seatTalk,
  setTalkWidth,
  toggleTalk,
  assign,
  besideAction,
  besideReplaces,
  besideSlot,
  focus,
  focusedId,
  leave,
  openBeside,
  paneGrid,
  prune,
  resolveOrientation,
  setOrientation,
  setRatios,
  swap,
  touchMru,
  backToGrid,
  onScreen,
  settleSolo,
  show,
  shownId,
  step,
  slotName,
  choosePaneLayout,
  maxPaneCount,
  paneLayoutOf,
  setPaneCount,
  splitOrientation,
  useTerminalLayoutStore,
  inGrid,
  isGrid,
  settleGrids,
  startGrid,
  tabGroups,
  tabOrder,
  type RunLayout,
} from "./terminalLayoutStore";

function layout(slots: (string | null)[], focused = 0): RunLayout {
  return { ...EMPTY_RUN_LAYOUT, slots, focused, ratios: slots.length <= 1 ? [] : slots.length === 2 ? [0.5] : [0.5, 0.5] };
}

describe("terminalLayout reducers", () => {
  it("assign puts a session in a slot and focuses it", () => {
    const next = assign(layout(["A", "B"]), 1, "C");
    expect(next.slots).toEqual(["A", "C"]);
    expect(focusedId(next)).toBe("C");
  });

  it("assign only focuses a session already on screen (one pane per session)", () => {
    const next = assign(layout(["A", "B"], 0), 0, "B");
    expect(next.slots).toEqual(["A", "B"]);
    expect(next.focused).toBe(1);
  });

  it("assign at the slot count appends, never past four", () => {
    expect(assign(layout(["A"]), 1, "B").slots).toEqual(["A", "B"]);
    const full = layout(["A", "B", "C", "D"]);
    expect(assign(full, 4, "E")).toBe(full);
  });

  it("openBeside fills the first empty seat, else appends", () => {
    expect(openBeside(layout(["A", null, "C"]), "B").slots).toEqual(["A", "B", "C"]);
    const appended = openBeside(layout(["A", "B"]), "C");
    expect(appended.slots).toEqual(["A", "B", "C"]);
    expect(appended.focused).toBe(2);
    expect(appended.ratios).toEqual([0.5, 0.5]);
  });

  it("openBeside replaces the focused pane at four with no empty seat", () => {
    expect(openBeside(layout(["A", "B", "C", "D"], 2), "E").slots).toEqual(["A", "B", "E", "D"]);
  });

  it("openBeside of a shown session only focuses it", () => {
    const next = openBeside(layout(["A", "B"], 0), "B");
    expect(next.slots).toEqual(["A", "B"]);
    expect(next.focused).toBe(1);
  });

  it("openBeside(null) adds at most one empty seat and keeps focus", () => {
    const seated = openBeside(layout(["A"]), null);
    expect(seated.slots).toEqual(["A", null]);
    expect(seated.focused).toBe(0);
    expect(openBeside(seated, null)).toBe(seated);
    const full = layout(["A", "B", "C", "D"]);
    expect(openBeside(full, null)).toBe(full);
  });

  it("openBeside honours a lower pane cap", () => {
    expect(openBeside(layout(["A", "B"], 1), "C", 2).slots).toEqual(["A", "C"]);
    const two = layout(["A", "B"]);
    expect(openBeside(two, null, 2)).toBe(two);
  });

  it("step leaves a focused empty seat empty and shows the session on its own", () => {
    const seat = layout(["A", null], 1);
    const first = step(seat, "C");
    expect(first.slots).toEqual(["A", null]);
    expect(first.solo).toBe("C");
    expect(first.focused).toBe(1);
    expect(step(first, "D").solo).toBe("D");
    expect(step(first, "C")).toBe(first);
    // A session in the grid is focused where it is, as `show` does.
    expect(step(seat, "A")).toEqual(show(seat, "A"));
    // Elsewhere a step is `show`: one pane still shows the session there.
    expect(step(layout([null]), "C")).toEqual(show(layout([null]), "C"));
    expect(step(layout(["A", "B"], 1), "C")).toEqual(show(layout(["A", "B"], 1), "C"));
  });

  it("besideSlot picks the seat, else the end, else the focused pane", () => {
    expect(besideSlot(layout(["A", null]))).toBe(1);
    expect(besideSlot(layout(["A", "B"]))).toBe(2);
    expect(besideSlot(layout(["A", "B", "C", "D"], 3))).toBe(3);
    expect(besideReplaces(layout(["A", "B", "C", "D"]))).toBe(true);
    expect(besideReplaces(layout(["A", "B", null, "D"]))).toBe(false);
    expect(besideReplaces(layout(["A", "B"]), 2)).toBe(true);
  });

  it("besideAction pairs while a session is hidden, else leaves a seat", () => {
    expect(besideAction(layout(["A"]), true)).toBe("pair");
    expect(besideAction(layout(["A"]), false)).toBe("seat");
    // The seat is already there: the switcher can only open a session into it.
    expect(besideAction(layout(["A", null]), false)).toBe("pair");
    expect(besideAction(layout(["A", "B", "C", "D"]), false)).toBeNull();
    expect(besideAction(layout(["A", "B", "C", "D"]), true)).toBe("pair");
    expect(besideAction(layout([null]), true)).toBeNull();
  });

  it("leave shifts later slots down and hands focus to the next pane", () => {
    const next = leave(layout(["A", "B", "C", "D"], 1), 1);
    expect(next.slots).toEqual(["A", "C", "D"]);
    expect(focusedId(next)).toBe("C");
    expect(focusedId(leave(layout(["A", "B", "C"], 2), 2))).toBe("A");
    expect(focusedId(leave(layout(["A", "B", "C"], 2), 0))).toBe("C");
  });

  it("leave returns to one pane with even dividers, and the last pane empties", () => {
    const one = leave({ ...layout(["A", "B"]), ratios: [0.3] }, 0);
    expect(one.slots).toEqual(["B"]);
    expect(one.ratios).toEqual([]);
    expect(leave(layout(["A"]), 0).slots).toEqual([null]);
  });

  it("leaveView beside only empty seats keeps the session on screen and drops the seats", () => {
    const next = leaveView(layout(["A", null], 0), 0);
    expect(next.slots).toEqual(["A"]);
    expect(focusedId(next)).toBe("A");
    // Otherwise it is plain leave.
    expect(leaveView(layout(["A", "B"], 0), 0).slots).toEqual(["B"]);
    expect(leaveView(layout(["A", null], 0), 1).slots).toEqual(["A"]);
  });

  it("swap exchanges two slots and focus follows its session", () => {
    const next = swap(layout(["A", "B", "C"], 0), 0, 2);
    expect(next.slots).toEqual(["C", "B", "A"]);
    expect(focusedId(next)).toBe("A");
  });

  it("focus clamps to the slots and never moves sessions", () => {
    const l = layout(["A", "B"]);
    expect(focus(l, 1).slots).toEqual(["A", "B"]);
    expect(focus(l, 9).focused).toBe(1);
    expect(focus(l, 0)).toBe(l);
  });

  it("setOrientation sets the override", () => {
    expect(setOrientation(layout(["A", "B"]), "stacked").orientation).toBe("stacked");
  });

  it("setRatios clamps to 0.2–0.8 and ignores the wrong number of dividers", () => {
    expect(setRatios(layout(["A", "B", "C"]), [0.05, 0.95]).ratios).toEqual([0.2, 0.8]);
    const two = layout(["A", "B"]);
    expect(setRatios(two, [0.4, 0.4])).toBe(two);
    expect(setRatios(two, [Number.NaN])).toBe(two);
  });

  it("prune drops slots whose sessions are gone, as leaving does", () => {
    const next = prune(layout(["A", "B", "C"], 1), (id) => id !== "B");
    expect(next.slots).toEqual(["A", "C"]);
    expect(focusedId(next)).toBe("C");
    expect(prune(layout(["A"]), () => false).slots).toEqual([null]);
  });

  it("touchMru moves a session to the front", () => {
    expect(touchMru(["A", "B", "C"], "C")).toEqual(["C", "A", "B"]);
  });
});

describe("terminalLayout geometry", () => {
  const CELL = 8; // 72 columns = 576px

  it("auto decides from the width at even splits, never from the dividers", () => {
    // 72 columns = 576px, so two or three even panes need 1152px.
    expect(resolveOrientation(layout(["A", "B"]), 1200, CELL)).toBe("side");
    expect(resolveOrientation(layout(["A", "B"]), 1100, CELL)).toBe("stacked");
    expect(resolveOrientation(layout(["A", "B", "C"]), 1152, CELL)).toBe("side");
    expect(resolveOrientation(layout(["A", "B", "C"]), 1151, CELL)).toBe("stacked");
    // A divider moved anywhere changes nothing: wide stays side by side, narrow stays stacked.
    for (const r of [0.2, 0.45, 0.5, 0.7, 0.8]) {
      expect(resolveOrientation({ ...layout(["A", "B"]), ratios: [r] }, 1600, CELL)).toBe("side");
      expect(resolveOrientation({ ...layout(["A", "B", "C"]), ratios: [r, 0.5] }, 1600, CELL)).toBe("side");
      expect(resolveOrientation({ ...layout(["A", "B"]), ratios: [r] }, 1000, CELL)).toBe("stacked");
    }
    // Unmeasured: side by side.
    expect(resolveOrientation(layout(["A", "B"]), 0, CELL)).toBe("side");
  });

  it("an override wins for two and three panes; four are always the grid", () => {
    const stacked = setOrientation(layout(["A", "B"]), "stacked");
    expect(resolveOrientation(stacked, 3000, CELL)).toBe("stacked");
    expect(resolveOrientation(setOrientation(layout(["A", "B", "C"]), "side"), 300, CELL)).toBe("side");
    // The override outlives a change of count, until Automatic again.
    expect(openBeside(stacked, "C").orientation).toBe("stacked");
    expect(resolveOrientation(setOrientation(layout(["A", "B", "C", "D"]), "stacked"), 3000, CELL)).toBe("side");
    expect(resolveOrientation(layout(["A", "B", "C", "D"]), 300, CELL)).toBe("side");
  });

  it("places every count in one 2×2 grid whose tracks sum to one", () => {
    expect(paneGrid(2, "side", [0.4])).toMatchObject({
      columns: [0.4, 0.6],
      rows: [1, 0],
      areas: [{ column: [1, 2], row: [1, 3] }, { column: [2, 3], row: [1, 3] }],
    });
    expect(paneGrid(2, "stacked", [0.4])).toMatchObject({ columns: [1, 0], rows: [0.4, 0.6] });
    // Three: a large slot 0, the main divider beside it, the side one between the pair.
    expect(paneGrid(3, "side", [0.6, 0.3])).toMatchObject({
      areas: [{ column: [1, 2], row: [1, 3] }, { column: [2, 3], row: [1, 2] }, { column: [2, 3], row: [2, 3] }],
      dividers: [
        { ratio: 0, axis: "x", at: 0.6, from: 0, to: 1 },
        { ratio: 1, axis: "y", at: 0.3, from: 0.6, to: 1 },
      ],
    });
    const stacked = paneGrid(3, "stacked", [0.6, 0.3]);
    expect(stacked).toMatchObject({ columns: [0.3, 0.7], rows: [0.6, 0.4] });
    expect(stacked.areas.map((a) => a.column)).toEqual([[1, 3], [1, 2], [2, 3]]);
    expect(stacked.dividers.map((d) => d.axis)).toEqual(["y", "x"]);
    // Four in reading order around one shared cross: each line runs the whole way.
    const four = paneGrid(4, "side", [0.4, 0.6]);
    expect(four.areas.map((a) => [a.column[0], a.row[0]])).toEqual([[1, 1], [2, 1], [1, 2], [2, 2]]);
    expect(four.dividers).toEqual([
      { ratio: 0, axis: "x", at: 0.4, from: 0, to: 1 },
      { ratio: 1, axis: "y", at: 0.6, from: 0, to: 1 },
    ]);
  });
});

describe("terminalLayoutStore", () => {
  beforeEach(() => useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, resizing: false }));

  it("records the focused session as most recently used", () => {
    const s = useTerminalLayoutStore.getState();
    s.commitRun("ws", layout(["A"]));
    s.commitRun("ws", layout(["B"]));
    s.commitRun("ws", layout(["A", "B"], 1));
    expect(useTerminalLayoutStore.getState().getMru("ws")).toEqual(["B", "A"]);
  });

  it("finds the most recent session that is not on screen", () => {
    const s = useTerminalLayoutStore.getState();
    s.commitRun("ws", layout(["C"]));
    s.commitRun("ws", layout(["B"]));
    s.commitRun("ws", layout(["A"]));
    const exists = (id: string) => id !== "B";
    expect(useTerminalLayoutStore.getState().recentNotShown("ws", exists)).toBe("C");
    s.forget("ws", "C");
    expect(useTerminalLayoutStore.getState().recentNotShown("ws", exists)).toBeNull();
  });
});

describe("Talk's seat", () => {
  beforeEach(() =>
    useTerminalLayoutStore.setState({ runByWs: {}, mruByWs: {}, talkByWs: {}, talkFocusedByWs: {}, resizing: false }),
  );

  it("keeps the seat's focus per workspace and drops it when the seat closes", () => {
    const s = useTerminalLayoutStore.getState();
    s.seatTalkSession("A", "a1");
    s.seatTalkSession("B", "b1");
    s.setTalkFocused("B", false);
    // Focus in A's seat says nothing about B's.
    expect(useTerminalLayoutStore.getState().talkFocusedByWs).toEqual({ A: true, B: false });
    s.updateTalk("A", toggleTalk);
    expect(useTerminalLayoutStore.getState().talkFocusedByWs.A).toBe(false);
    s.seatTalkSession("A", "a1");
    s.forgetWorkspace("A");
    expect(useTerminalLayoutStore.getState().talkFocusedByWs).toEqual({ B: false });
  });

  it("toggles keeping its session, clamps its width and prunes a gone session", () => {
    const seat = seatTalk(EMPTY_TALK_SEAT, "A");
    expect(seat).toEqual({ ...EMPTY_TALK_SEAT, terminalId: "A", open: true });
    expect(toggleTalk(seat)).toEqual({ ...seat, open: false });
    expect(setTalkWidth(seat, 0.95).width).toBe(0.8);
    expect(setTalkWidth(seat, 0.05).width).toBe(0.2);
    expect(setTalkWidth(seat, Number.NaN)).toBe(seat);
    expect(pruneTalk(seat, () => true)).toBe(seat);
    expect(pruneTalk(seat, () => false)).toEqual({ ...seat, terminalId: null });
  });

  it("forgetting a session empties the seat that held it", () => {
    const s = useTerminalLayoutStore.getState();
    s.seatTalkSession("ws", "A");
    s.forget("ws", "B");
    expect(useTerminalLayoutStore.getState().getTalk("ws").terminalId).toBe("A");
    s.forget("ws", "A");
    expect(useTerminalLayoutStore.getState().getTalk("ws")).toEqual({ ...EMPTY_TALK_SEAT, open: true });
  });
});

describe("terminal layout persistence", () => {
  beforeEach(() => localStorage.clear());

  it("writes Run and Talk layouts through to localStorage", () => {
    const s = useTerminalLayoutStore.getState();
    s.commitRun("ws", layout(["A", "B"], 1));
    s.seatTalkSession("ws", "A");
    const saved = JSON.parse(localStorage.getItem(LAYOUTS_KEY) ?? "null");
    expect(saved.run.ws).toEqual(layout(["A", "B"], 1));
    expect(saved.talk.ws).toEqual({ ...EMPTY_TALK_SEAT, terminalId: "A", open: true });
  });

  it("reads back only well-formed layouts", () => {
    const read = readLayouts({
      run: {
        ok: { slots: ["A", null], orientation: "stacked", ratios: [0.9], focused: 1 },
        twice: { slots: ["A", "A"], orientation: "auto", ratios: [0.5], focused: 0 },
        seats: { slots: ["A", null, null], orientation: "auto", ratios: [0.5, 0.5], focused: 0 },
        many: { slots: ["A", "B", "C", "D", "E"] },
        none: { slots: [] },
        odd: { slots: ["A", "B"], orientation: "diagonal", ratios: [0.5, 0.5], focused: 7 },
      },
      talk: { ok: { terminalId: "A", width: 0.1, open: true }, bad: "seat" },
    });
    expect(read.run).toEqual({
      ok: { slots: ["A", null], orientation: "stacked", ratios: [0.8], focused: 1 },
      odd: { slots: ["A", "B"], orientation: "auto", ratios: [0.5], focused: 1 },
    });
    expect(read.talk).toEqual({ ok: { terminalId: "A", width: 0.2, open: true } });
    expect(readLayouts("nope")).toEqual({ run: {}, talk: {} });
  });

  it("restores the stored layouts when the app starts", async () => {
    localStorage.setItem(
      LAYOUTS_KEY,
      JSON.stringify({
        run: { ws: layout(["A", "B"], 1) },
        talk: { ws: { terminalId: "B", width: 0.4, open: true } },
      }),
    );
    vi.resetModules();
    const fresh = await import("./terminalLayoutStore");
    const s = fresh.useTerminalLayoutStore.getState();
    expect(s.getRun("ws")).toEqual(layout(["A", "B"], 1));
    expect(s.getTalk("ws")).toEqual({ terminalId: "B", width: 0.4, open: true });
  });
});

describe("pane count (the layout button)", () => {
  const order = ["A", "B", "C", "D", "E"];

  it("fills new panes with the next sessions not on screen, in session order", () => {
    const three = setPaneCount(layout(["C"]), 3, order);
    expect(three.slots).toEqual(["C", "A", "B"]);
    expect(three.ratios).toEqual([0.5, 0.5]);
    // Focus stays with the session that had it.
    expect(focusedId(three)).toBe("C");
    expect(setPaneCount(three, 4, order).slots).toEqual(["C", "A", "B", "D"]);
  });

  it("fills an empty seat before it adds a pane", () => {
    expect(setPaneCount(layout(["A", null]), 3, order).slots).toEqual(["A", "B", "C"]);
  });

  it("adds one empty seat when the sessions run out, and stops there", () => {
    const next = setPaneCount(layout(["A"]), 4, ["A", "B"]);
    expect(next.slots).toEqual(["A", "B", null]);
    // Already holding its one seat: nothing more to add.
    expect(setPaneCount(next, 4, ["A", "B"])).toBe(next);
    expect(setPaneCount(layout(["A"]), 2, ["A"]).slots).toEqual(["A", null]);
  });

  it("takes the trailing panes off screen for a smaller layout", () => {
    const two = setPaneCount(layout(["A", "B", "C", "D"]), 2, order);
    expect(two.slots).toEqual(["A", "B"]);
    expect(two.ratios).toEqual([0.5]);
    expect(setPaneCount(two, 1, order).slots).toEqual(["A"]);
  });

  it("spares the focused session and drops an empty seat first", () => {
    const one = setPaneCount(layout(["A", "B", "C", "D"], 3), 1, order);
    expect(one.slots).toEqual(["D"]);
    expect(focusedId(one)).toBe("D");
    expect(setPaneCount(layout(["A", "B", "C"], 1), 2, order).slots).toEqual(["A", "B"]);
    expect(setPaneCount(layout(["A", null, "B"], 0), 2, order).slots).toEqual(["A", "B"]);
    // An empty seat in focus is not a session to keep on screen.
    expect(setPaneCount(layout(["A", null], 1), 1, order).slots).toEqual(["A"]);
  });

  it("is a no-op at the count on screen, and clamps to one through four", () => {
    const two = layout(["A", "B"]);
    expect(setPaneCount(two, 2, order)).toBe(two);
    expect(setPaneCount(two, 9, order).slots).toHaveLength(4);
    expect(setPaneCount(two, 0, order).slots).toEqual(["A"]);
  });

  it("a two-pane pick sets the orientation; the others leave it alone", () => {
    const stacked = choosePaneLayout(layout(["A"]), "two-stacked", order);
    expect(stacked.slots).toEqual(["A", "B"]);
    expect(stacked.orientation).toBe("stacked");
    expect(choosePaneLayout(stacked, "three", order).orientation).toBe("stacked");
    expect(choosePaneLayout(stacked, "two-side", order).orientation).toBe("side");
    expect(choosePaneLayout(layout(["A"]), "four", order).orientation).toBe("auto");
  });

  it("names the layout on screen", () => {
    expect(paneLayoutOf(1, "stacked")).toBe("one");
    expect(paneLayoutOf(2, "side")).toBe("two-side");
    expect(paneLayoutOf(2, "stacked")).toBe("two-stacked");
    expect(paneLayoutOf(3, "side")).toBe("three");
    expect(paneLayoutOf(4, "side")).toBe("four");
  });

  it("reaches one pane per session plus one seat, up to four", () => {
    expect(maxPaneCount(1)).toBe(2);
    expect(maxPaneCount(2)).toBe(3);
    expect(maxPaneCount(3)).toBe(4);
    expect(maxPaneCount(9)).toBe(4);
  });

  it("splitOrientation is how two panes would sit, whatever is on screen", () => {
    // 72 columns of 8px each side need 1152px.
    expect(splitOrientation(layout(["A"]), 1200, 8)).toBe("side");
    expect(splitOrientation(layout(["A"]), 1000, 8)).toBe("stacked");
    expect(splitOrientation(layout(["A", "B", "C", "D"]), 1000, 8)).toBe("stacked");
    expect(splitOrientation(setOrientation(layout(["A"]), "side"), 1000, 8)).toBe("side");
  });

  it("keeps the measured split out of the persisted layouts", () => {
    localStorage.removeItem(LAYOUTS_KEY);
    useTerminalLayoutStore.getState().setSplit("ws-split", "stacked");
    expect(useTerminalLayoutStore.getState().splitByWs["ws-split"]).toBe("stacked");
    expect(localStorage.getItem(LAYOUTS_KEY)).toBeNull();
    useTerminalLayoutStore.getState().forgetWorkspace("ws-split");
    expect(useTerminalLayoutStore.getState().splitByWs["ws-split"]).toBeUndefined();
  });
});

describe("the grid stays put: a session shown on its own", () => {
  const four = () => layout(["A", "B", "C", "D"], 2);
  const solo = (l: RunLayout, id: string): RunLayout => ({ ...l, solo: id });

  it("show puts a session off the grid on its own, and the grid keeps every slot", () => {
    const before = four();
    const next = show(before, "E");
    expect(next.solo).toBe("E");
    // Same slots, same dividers, same orientation, same focused pane.
    expect(next.slots).toEqual(["A", "B", "C", "D"]);
    expect(next.ratios).toBe(before.ratios);
    expect(next.orientation).toBe(before.orientation);
    expect(next.focused).toBe(2);
    expect(shownId(next)).toBe("E");
    expect(focusedId(next)).toBe("C");
    expect(onScreen(next)).toEqual(["E"]);
  });

  it("show on a session in the grid brings the grid back with that pane focused", () => {
    const next = show(solo(four(), "E"), "B");
    expect(next.solo).toBeUndefined();
    expect("solo" in next).toBe(false);
    expect(next.slots).toEqual(["A", "B", "C", "D"]);
    expect(next.focused).toBe(1);
    expect(shownId(next)).toBe("B");
  });

  it("from solo, another session off the grid only changes the solo view", () => {
    const from = solo(four(), "E");
    const next = show(from, "F");
    expect(next.solo).toBe("F");
    expect(next.slots).toBe(from.slots);
    expect(next.focused).toBe(2);
    // Showing the session already shown changes nothing.
    expect(show(from, "E")).toBe(from);
  });

  it("with one pane, show puts the session in it, as it always did", () => {
    const next = show(layout(["A"]), "B");
    expect(next.slots).toEqual(["B"]);
    expect(next.solo).toBeUndefined();
  });

  it("with an empty seat in focus, show fills the seat: nothing is replaced", () => {
    const next = show(layout(["A", "B", null], 2), "C");
    expect(next.slots).toEqual(["A", "B", "C"]);
    expect(next.solo).toBeUndefined();
    // Any other pane in focus: the session is shown on its own instead.
    expect(show(layout(["A", "B", null], 0), "C").solo).toBe("C");
  });

  it("backToGrid restores the grid focused where it was", () => {
    const back = backToGrid(solo(four(), "E"));
    expect(back).toEqual(four());
    expect("solo" in back).toBe(false);
    const grid = four();
    expect(backToGrid(grid)).toBe(grid);
  });

  it("placing a session in the grid ends the solo view", () => {
    // The solo session itself, placed explicitly.
    const placed = assign(solo(four(), "E"), 1, "E");
    expect(placed.slots).toEqual(["A", "E", "C", "D"]);
    expect(placed.solo).toBeUndefined();
    expect(focusedId(placed)).toBe("E");
    // Another one opened beside: the grid comes back to show it.
    const beside = openBeside(solo(layout(["A", "B"]), "E"), "F");
    expect(beside.slots).toEqual(["A", "B", "F"]);
    expect(beside.solo).toBeUndefined();
    // Focusing a pane is looking at the grid.
    expect(focus(solo(four(), "E"), 0)).toEqual(layout(["A", "B", "C", "D"], 0));
  });

  it("swapping or leaving a pane keeps the session shown on its own", () => {
    const swapped = swap(solo(four(), "E"), 0, 1);
    expect(swapped.slots).toEqual(["B", "A", "C", "D"]);
    expect(swapped.solo).toBe("E");
    const left = leaveView(solo(four(), "E"), 0);
    expect(left.slots).toEqual(["B", "C", "D"]);
    expect(left.solo).toBe("E");
  });

  it("settleSolo ends solo once its session is in the grid, and gives it the pane when the grid empties", () => {
    expect(settleSolo({ ...layout(["A", "E"]), solo: "E" }).solo).toBeUndefined();
    const lone = leave(solo(layout(["A"]), "E"), 0);
    expect(lone.slots).toEqual(["E"]);
    expect(lone.solo).toBeUndefined();
    const grid = solo(four(), "E");
    expect(settleSolo(grid)).toBe(grid);
  });

  it("prune drops a solo view whose session is gone, and keeps one whose session lives", () => {
    const gone = prune(solo(four(), "E"), (id) => id !== "E");
    expect(gone).toEqual(four());
    expect(prune(solo(four(), "E"), () => true).solo).toBe("E");
  });

  it("a layout pick from solo lays the grid out: One pane keeps the session on screen", () => {
    const order = ["A", "B", "C", "D", "E", "F"];
    const one = choosePaneLayout(solo(four(), "E"), "one", order);
    expect(one.slots).toEqual(["E"]);
    expect(one.solo).toBeUndefined();
    // A larger grid takes the solo session first for its new pane.
    const three = choosePaneLayout(solo(layout(["A", "B"]), "E"), "three", order);
    expect(three.slots).toEqual(["A", "B", "E"]);
    expect(three.solo).toBeUndefined();
    // The grid's own layout picked again: just the grid, back.
    expect(choosePaneLayout(solo(four(), "E"), "four", order)).toEqual(four());
  });

  it("a smaller layout from solo keeps the solo session on screen, as One pane does", () => {
    const order = ["A", "B", "C", "D", "E"];
    // Four panes, C focused, E shown on its own.
    const two = choosePaneLayout(solo(four(), "E"), "two-stacked", order);
    expect(two.slots).toEqual(["C", "E"]);
    expect(focusedId(two)).toBe("E");
    expect(two.solo).toBeUndefined();
    expect(two.orientation).toBe("stacked");
    const three = choosePaneLayout(solo(four(), "E"), "three", order);
    // The trailing panes leave, sparing the focused one; E takes the last.
    expect(three.slots).toEqual(["A", "C", "E"]);
    expect(focusedId(three)).toBe("E");
    expect(three.ratios).toEqual([0.5, 0.5]);
    // An empty seat goes first, as from the grid.
    const seated = choosePaneLayout(solo(layout(["A", null, "B"], 0), "E"), "two-side", order);
    expect(seated.slots).toEqual(["A", "E"]);
  });

  it("commits solo as the session in use, and never writes it to disk", () => {
    localStorage.removeItem(LAYOUTS_KEY);
    const s = useTerminalLayoutStore.getState();
    s.commitRun("ws-solo", solo(four(), "E"));
    expect(s.getMru("ws-solo")[0]).toBe("E");
    expect(s.recentNotShown("ws-solo", () => true)).toBeNull();
    const saved = JSON.parse(localStorage.getItem(LAYOUTS_KEY) ?? "null");
    expect(saved.run["ws-solo"]).toEqual(four());
    expect("solo" in saved.run["ws-solo"]).toBe(false);
    s.forgetWorkspace("ws-solo");
  });

  it("forgets a workspace's pending Show in pane request with the workspace", () => {
    const s = useTerminalLayoutStore.getState();
    s.pickPaneFor("ws-gone", "E");
    s.pickPaneFor("ws-kept", "F");
    expect(useTerminalLayoutStore.getState().pickPaneByWs["ws-gone"]).toBe("E");
    s.forgetWorkspace("ws-gone");
    expect("ws-gone" in useTerminalLayoutStore.getState().pickPaneByWs).toBe(false);
    expect(useTerminalLayoutStore.getState().pickPaneByWs["ws-kept"]).toBe("F");
    s.clearPickPane("ws-kept");
    // Clearing nothing leaves the state as it is.
    const before = useTerminalLayoutStore.getState();
    s.clearPickPane("ws-kept");
    expect(useTerminalLayoutStore.getState()).toBe(before);
  });

  it("reads old layouts as before, and a stray solo in storage as nothing", () => {
    const read = readLayouts({
      run: {
        old: { slots: ["A", "B", "C", "D"], orientation: "auto", ratios: [0.4, 0.6], focused: 3 },
        stray: { slots: ["A", "B"], orientation: "side", ratios: [0.5], focused: 0, solo: "E" },
      },
    });
    expect(read.run.old).toEqual({ slots: ["A", "B", "C", "D"], orientation: "auto", ratios: [0.4, 0.6], focused: 3 });
    expect(read.run.stray).toEqual({ slots: ["A", "B"], orientation: "side", ratios: [0.5], focused: 0 });
    expect("solo" in read.run.stray).toBe(false);
  });

  it("names every slot by where it sits", () => {
    expect(slotName(1, "side", 0)).toBeNull();
    expect([0, 1].map((i) => slotName(2, "side", i))).toEqual(["left", "right"]);
    expect([0, 1].map((i) => slotName(2, "stacked", i))).toEqual(["top", "bottom"]);
    expect([0, 1, 2].map((i) => slotName(3, "side", i))).toEqual(["left", "top-right", "bottom-right"]);
    expect([0, 1, 2].map((i) => slotName(3, "stacked", i))).toEqual(["top", "bottom-left", "bottom-right"]);
    expect([0, 1, 2, 3].map((i) => slotName(4, "stacked", i))).toEqual([
      "top-left",
      "top-right",
      "bottom-left",
      "bottom-right",
    ]);
    expect(slotName(4, "side", 4)).toBeNull();
    expect(slotName(2, "side", -1)).toBeNull();
  });

  it("names agree with where paneGrid puts each slot", () => {
    // Left/right from the column, top/bottom from the row, for every layout.
    for (const [count, orientation] of [[2, "side"], [2, "stacked"], [3, "side"], [3, "stacked"], [4, "side"]] as const) {
      paneGrid(count, orientation, [0.5, 0.5]).areas.forEach((a, i) => {
        const name = slotName(count, orientation, i) ?? "";
        const full = (r: [number, number]) => r[0] === 1 && r[1] === 3;
        if (!full(a.column)) expect(name).toContain(a.column[0] === 1 ? "left" : "right");
        if (!full(a.row)) expect(name).toContain(a.row[0] === 1 ? "top" : "bottom");
      });
    }
  });
});

describe("several grids per workspace (#1576)", () => {
  // Grid 1 (A, B, C) on screen; D, E, F loose.
  const one = () => layout(["A", "B", "C"], 1);

  it("starts a one-pane grid of a loose session; the grid on screen keeps every pane", () => {
    const shown = show(one(), "D");
    expect(shown.solo).toBe("D");
    const next = startGrid(shown, "D");
    expect(next.slots).toEqual(["D"]);
    expect(next.kept).toBe(true);
    expect(next.solo).toBeUndefined();
    expect(next.parked).toEqual([{ slots: ["A", "B", "C"], orientation: "auto", ratios: [0.5, 0.5], focused: 1 }]);
    expect(isGrid(next)).toBe(true);
    expect(inGrid(next, "A")).toBe(true);
    expect(inGrid(next, "E")).toBe(false);
  });

  it("builds a second grid with Open beside, then switches by a click on any tab, changing neither", () => {
    let l = startGrid(one(), "D");
    l = openBeside(l, "E");
    l = openBeside(l, "F");
    expect(l.slots).toEqual(["D", "E", "F"]);
    // A click on B shows grid 1 exactly as composed, focused on B.
    l = show(l, "B");
    expect(l.slots).toEqual(["A", "B", "C"]);
    expect(l.focused).toBe(1);
    expect(l.parked?.[0].slots).toEqual(["D", "E", "F"]);
    // A click on F brings grid 2 back, focused on F.
    l = show(l, "F");
    expect(l.slots).toEqual(["D", "E", "F"]);
    expect(focusedId(l)).toBe("F");
    expect(l.parked?.[0].slots).toEqual(["A", "B", "C"]);
    // Stepping through a session of the other grid shows that grid too.
    expect(step(l, "A").slots).toEqual(["A", "B", "C"]);
  });

  it("a started one-pane grid shows a loose session on its own, not in its pane", () => {
    const next = show(startGrid(one(), "D"), "E");
    expect(next.slots).toEqual(["D"]);
    expect(next.solo).toBe("E");
    // One pane that is only the view still takes the session, as it always did.
    expect(show(layout(["D"]), "E").slots).toEqual(["E"]);
  });

  it("moves a session from another grid, which closes the gap as leave does", () => {
    let l = openBeside(startGrid(one(), "D"), "B");
    expect(l.slots).toEqual(["D", "B"]);
    expect(l.parked?.[0].slots).toEqual(["A", "C"]);
    // Show in pane moves one too.
    l = assign(l, 0, "C");
    expect(l.slots).toEqual(["C", "B"]);
    expect(l.parked?.[0].slots).toEqual(["A"]);
    // Taking its last session ends that grid; nothing asks.
    l = openBeside(l, "A");
    expect(l.slots).toEqual(["C", "B", "A"]);
    expect(l.parked).toBeUndefined();
  });

  it("fills new panes from the layout button with loose sessions only", () => {
    const next = setPaneCount(startGrid(one(), "D"), 3, ["A", "B", "C", "D", "E"]);
    expect(next.slots).toEqual(["D", "E", null]);
    expect(next.parked?.[0].slots).toEqual(["A", "B", "C"]);
  });

  it("a grid whose last session closes is gone, and the grid shown before comes back", () => {
    let l = prune(startGrid(one(), "D"), (id) => id !== "D");
    expect(l.slots).toEqual(["A", "B", "C"]);
    expect(l.parked).toBeUndefined();
    // A session of the other grid closing leaves that grid, and only it.
    l = prune(startGrid(l, "E"), (id) => id !== "B");
    expect(l.slots).toEqual(["E"]);
    expect(l.parked?.[0].slots).toEqual(["A", "C"]);
    l = prune(l, (id) => !["A", "B", "C"].includes(id));
    expect(l.slots).toEqual(["E"]);
    expect(l.parked).toBeUndefined();
  });

  it("settleGrids keeps a session in one grid only", () => {
    const l: RunLayout = { ...layout(["A", "B"]), parked: [layout(["B", "C"]), layout(["A"])] };
    expect(settleGrids(l).parked).toEqual([{ slots: ["C"], orientation: "auto", ratios: [], focused: 0 }]);
  });

  it("groups the tabs: each grid's together in reading order, loose ones between", () => {
    const l: RunLayout = { ...layout(["C", "A"]), parked: [layout(["F", "D"])] };
    const ids = ["A", "B", "C", "D", "E", "F", "G"];
    expect(tabGroups(ids, l)).toEqual([
      { grid: true, ids: ["C", "A"] },
      { grid: false, ids: ["B"] },
      { grid: true, ids: ["F", "D"] },
      { grid: false, ids: ["E", "G"] },
    ]);
    expect(tabOrder(ids, l)).toEqual(["C", "A", "B", "F", "D", "E", "G"]);
    // One pane that is only the view is no grid: its session is loose.
    expect(tabGroups(["A", "B"], layout(["B"]))).toEqual([{ grid: false, ids: ["A", "B"] }]);
    expect(tabOrder(["A", "B"], undefined)).toEqual(["A", "B"]);
  });

  it("loads the one-grid value stored before several grids as that one grid, unchanged", () => {
    const old = { slots: ["A", "B", null], orientation: "stacked", ratios: [0.3, 0.6], focused: 2 };
    const read = readLayouts({ run: { ws: old }, talk: {} });
    expect(read.run.ws).toEqual(old);
    expect("parked" in read.run.ws).toBe(false);
    expect("kept" in read.run.ws).toBe(false);
  });

  it("reads several grids back, dropping another grid that repeats a session or holds none", () => {
    const read = readLayouts({
      run: {
        ws: {
          slots: ["D"],
          orientation: "auto",
          ratios: [],
          focused: 0,
          kept: true,
          parked: [
            { slots: ["A", "B", "C"], orientation: "side", ratios: [0.4, 0.5], focused: 2 },
            { slots: ["D", "E"], orientation: "auto", ratios: [0.5], focused: 0 },
            { slots: [null], orientation: "auto", ratios: [], focused: 0 },
            "nope",
          ],
        },
      },
    });
    expect(read.run.ws).toEqual({
      slots: ["D"],
      orientation: "auto",
      ratios: [],
      focused: 0,
      kept: true,
      parked: [{ slots: ["A", "B", "C"], orientation: "side", ratios: [0.4, 0.5], focused: 2 }],
    });
  });

  it("writes every grid through, without the solo view, so a relaunch restores both", () => {
    const l = openBeside(openBeside(startGrid(one(), "D"), "E"), "F");
    useTerminalLayoutStore.getState().commitRun("ws-grids", show(l, "G"));
    const back = readLayouts(JSON.parse(localStorage.getItem(LAYOUTS_KEY) ?? "null")).run["ws-grids"];
    expect(back.slots).toEqual(["D", "E", "F"]);
    expect(back.solo).toBeUndefined();
    expect(back.parked?.map((g) => g.slots)).toEqual([["A", "B", "C"]]);
  });
});
