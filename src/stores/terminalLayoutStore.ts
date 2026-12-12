import { create } from "zustand";

// Which sessions Run puts on screen, per workspace
// (docs/superpowers/specs/2026-11-03-run-session-pair-design.md). The reducers
// below are pure; `terminalsStore.updateLayout` is the one path that commits a
// layout, so `activeByWs` (the focused slot's session) can never drift from it.
// Run and Talk layouts persist in localStorage; deleted sessions are pruned on
// load (`terminalsStore.loadTerminals`) and on delete (`forget`).

/** Most panes Run shows at once (a 2×2 grid). */
export const MAX_SLOTS = 4;
const RATIO_MIN = 0.2;
const RATIO_MAX = 0.8;

export type Orientation = "auto" | "side" | "stacked";

/** One grid: up to four panes, as the user composed them. */
export interface Grid {
  /** Reading order. `null` is an empty seat (or, alone, no session yet). */
  slots: (string | null)[];
  orientation: Orientation;
  /** One fraction per divider: none for 1 pane, `[split]` for 2,
   *  `[mainSplit, sideSplit]` for 3, `[colSplit, rowSplit]` for 4. */
  ratios: number[];
  /** Index of the focused slot. */
  focused: number;
}

/**
 * Run's view of a workspace (#1576): the grid shown last, which every
 * reducer below changes, and the workspace's other grids, which only showing
 * one of them (`show`), starting one (`startGrid`) or taking a session out of
 * one (a move, a close) ever changes. A session sits in at most one grid.
 */
export interface RunLayout extends Grid {
  /** A session shown on its own, outside the grid (`show`): the slots stay
   *  exactly as the user composed them, to come back to. Transient view
   *  state, never persisted, so a relaunch restores the grid. Absent while
   *  the grid is on screen. Never a session of any grid. */
  solo?: string;
  /** The grid on screen stays a grid at one pane: it was started on purpose
   *  (*Start a new grid*) or shown again from `parked`. Without it, one pane
   *  is just the view, as it always was: a click on a loose session's tab
   *  shows that session in it. Gone once the grid holds no session. */
  kept?: true;
  /** The workspace's other grids, the one shown most recently first. Each
   *  holds a session; one that loses its last is gone. */
  parked?: Grid[];
}

export const EMPTY_RUN_LAYOUT: RunLayout = {
  slots: [null],
  orientation: "auto",
  ratios: [],
  focused: 0,
};

/** Even dividers for `count` panes. */
export function evenRatios(count: number): number[] {
  return count <= 1 ? [] : count === 2 ? [0.5] : [0.5, 0.5];
}

/** The session in the focused slot, or null. */
export function focusedId(layout: RunLayout): string | null {
  return layout.slots[layout.focused] ?? null;
}

/** The session on screen that has the focus: the one shown on its own, else
 *  the focused slot's. What `activeByWs` holds. */
export function shownId(layout: RunLayout): string | null {
  return layout.solo ?? focusedId(layout);
}

/** The sessions on screen now: the one shown on its own, else the grid's. */
export function onScreen(layout: RunLayout): readonly (string | null)[] {
  return layout.solo !== undefined ? [layout.solo] : layout.slots;
}

/** The grid back on screen, focused where it was: ends a solo view. */
export function backToGrid(layout: RunLayout): RunLayout {
  if (layout.solo === undefined) return layout;
  const { solo: _solo, ...grid } = layout;
  return grid;
}

/**
 * Keeps a solo view honest after the slots change: it ends once its session
 * is in the grid, and when no slot shows a session any more (the grid's last
 * one went), the solo session takes the one pane rather than leave Run blank.
 */
export function settleSolo(layout: RunLayout): RunLayout {
  const solo = layout.solo;
  if (solo === undefined) return layout;
  if (layout.slots.includes(solo)) return backToGrid(layout);
  if (layout.slots.every((s) => s === null)) return withSlots(backToGrid(layout), [solo], 0);
  return layout;
}

/** A layout with `slots`, keeping the dividers when the count didn't change.
 *  A grid left with no session stops being one (`kept` goes). */
function withSlots(layout: RunLayout, slots: (string | null)[], focused: number): RunLayout {
  const ratios = slots.length === layout.slots.length ? layout.ratios : evenRatios(slots.length);
  const next: RunLayout = { ...layout, slots, ratios, focused: clampIndex(focused, slots.length) };
  if (!holdsSession(slots)) delete next.kept;
  return settleGrids(settleSolo(next));
}

// ─── Several grids ────────────────────────────────────────────────

const holdsSession = (slots: readonly (string | null)[]) => slots.some((s) => s !== null);

/** The grid alone, without the view state around it. */
function gridOf(layout: Grid): Grid {
  return { slots: layout.slots, orientation: layout.orientation, ratios: layout.ratios, focused: layout.focused };
}

/** Whether the layout on screen is a grid: two or more panes, or one kept on
 *  purpose (`kept`), holding a session. One pane otherwise is just the view. */
export function isGrid(layout: RunLayout): boolean {
  return holdsSession(layout.slots) && (layout.slots.length > 1 || layout.kept === true);
}

/** The other grid holding `id`, or -1. */
export function parkedIndex(layout: RunLayout, id: string): number {
  return layout.parked?.findIndex((g) => g.slots.includes(id)) ?? -1;
}

/** Whether `id` sits in a grid, shown or not. A session that is in none is
 *  loose: a click on its tab shows it on its own. */
export function inGrid(layout: RunLayout, id: string): boolean {
  return (isGrid(layout) && layout.slots.includes(id)) || parkedIndex(layout, id) !== -1;
}

/** Every grid of the workspace, the one on screen first, as `{ grid, shown }`. */
export function gridsOf(layout: RunLayout): { grid: Grid; shown: boolean }[] {
  const others = (layout.parked ?? []).map((grid) => ({ grid, shown: false }));
  return isGrid(layout) ? [{ grid: gridOf(layout), shown: true }, ...others] : others;
}

/** The grids to keep once the grid on screen gives way to another: it goes
 *  first among them when it is a grid; one pane that was only the view goes. */
function parkShown(layout: RunLayout): Grid[] {
  const parked = layout.parked ?? [];
  return isGrid(layout) ? [gridOf(layout), ...parked] : parked;
}

/** A layout with `parked` as its other grids (absent when there are none). */
function withParked(layout: RunLayout, parked: Grid[]): RunLayout {
  const { parked: _old, ...rest } = layout;
  return parked.length > 0 ? { ...rest, parked } : rest;
}

/**
 * Keeps the grids apart after the grid on screen changed: a session placed in
 * it leaves the other grid it sat in, which closes the gap as `leave` does,
 * and a grid left with no session is gone. When the grid on screen holds no
 * session any more and nothing is shown on its own, the grid shown before it
 * comes back. Pure.
 */
export function settleGrids(layout: RunLayout): RunLayout {
  const parked = layout.parked;
  if (parked === undefined) return layout;
  const taken = new Set(layout.slots.filter((s): s is string => s !== null));
  let changed = false;
  const kept: Grid[] = [];
  for (const g of parked) {
    let next: Grid = g;
    for (let i = next.slots.length - 1; i >= 0; i--) {
      const id = next.slots[i];
      if (id !== null && taken.has(id)) next = gridOf(leave(next, i));
    }
    if (next !== g) changed = true;
    if (holdsSession(next.slots)) kept.push(next);
    else changed = true;
  }
  const out = changed ? withParked(layout, kept) : layout;
  if (!holdsSession(out.slots) && out.solo === undefined && kept.length > 0) {
    return { ...withParked(out, kept.slice(1)), ...kept[0], kept: true };
  }
  return out;
}

/** Show the other grid `index` exactly as it was composed, focused on `slot`
 *  (else where it was). The grid on screen joins the others, unchanged. */
function showParked(layout: RunLayout, index: number, slot?: number): RunLayout {
  const parked = layout.parked ?? [];
  const target = parked[index];
  if (!target) return layout;
  // `parkShown` reads the grid alone: a solo view over it ends here.
  const rest = parkShown({ ...layout, parked: parked.filter((_, i) => i !== index) });
  const focused = slot === undefined ? target.focused : clampIndex(slot, target.slots.length);
  return withParked({ ...target, focused, kept: true }, rest);
}

/**
 * *Start a new grid* with `id`: a one-pane grid of that session, shown and
 * kept. The grid on screen joins the others, unchanged; a session that sat
 * in another grid leaves it (`settleGrids`).
 */
export function startGrid(layout: RunLayout, id: string): RunLayout {
  if (isGrid(layout) && layout.slots.length === 1 && layout.slots[0] === id) return backToGrid(layout);
  const parked = parkShown(backToGrid(layout));
  return settleGrids(withParked({ slots: [id], orientation: "auto", ratios: [], focused: 0, kept: true }, parked));
}

function clampIndex(i: number, length: number): number {
  return Math.max(0, Math.min(length - 1, i));
}

/** Focus a slot. Focus never moves a session between slots. Focusing a pane
 *  of the grid brings the grid back if a session was shown on its own. */
export function focus(layout: RunLayout, slot: number): RunLayout {
  const grid = backToGrid(layout);
  const focused = clampIndex(slot, grid.slots.length);
  return focused === grid.focused ? grid : { ...grid, focused };
}

/**
 * Put `id` in `slot` and focus it. `slot === slots.length` appends a new slot
 * (up to four). A session already on screen is only focused where it is: a
 * session is in at most one slot. Placing a session is a change to the grid,
 * so the grid comes back on screen; a slot that can't take it changes nothing.
 */
export function assign(layout: RunLayout, slot: number, id: string | null): RunLayout {
  if (id !== null) {
    const at = layout.slots.indexOf(id);
    if (at !== -1) return focus(layout, at);
  }
  if (slot === layout.slots.length) {
    if (slot >= MAX_SLOTS) return layout;
    return withSlots(backToGrid(layout), [...layout.slots, id], slot);
  }
  if (slot < 0 || slot > layout.slots.length) return layout;
  const slots = layout.slots.slice();
  slots[slot] = id;
  return withSlots(backToGrid(layout), slots, slot);
}

/**
 * Show `id`: a click on its tab, `⌘⌥N`, the switcher's `⏎`, `⌘⌥←/→`, a new
 * session. The grid is a layout the user composed, so this never changes it:
 *
 *  - a session in the grid: its pane takes the focus (and the grid comes
 *    back if another session was shown on its own);
 *  - a session in another grid: that grid is shown as it was composed,
 *    focused on its pane, and the grid on screen joins the others unchanged;
 *  - while a session is shown on its own, another loose one takes its place;
 *  - with one pane that is only the view (not `kept`), it shows in that
 *    pane, as it always did;
 *  - with the focus on an empty seat, it takes the seat: nothing is replaced;
 *  - otherwise it is shown on its own, over the grid, which keeps its slots,
 *    dividers and focus to come back to (`backToGrid`).
 */
export function show(layout: RunLayout, id: string | null): RunLayout {
  if (id === null) return assign(layout, layout.focused, null);
  const at = layout.slots.indexOf(id);
  if (at !== -1) return focus(layout, at);
  const other = parkedIndex(layout, id);
  if (other !== -1) return showParked(layout, other, layout.parked![other].slots.indexOf(id));
  if (layout.solo !== undefined) return layout.solo === id ? layout : { ...layout, solo: id };
  if ((layout.slots.length === 1 && !layout.kept) || layout.slots[layout.focused] === null) {
    return assign(layout, layout.focused, id);
  }
  return { ...layout, solo: id };
}

/**
 * ⌘⌥←/→'s step to `id`: `show`, except that a focused empty seat of a grid
 * stays empty and the session is shown on its own over the grid instead. A
 * step is browsing, not placing: passing through a session never parks it in
 * the grid, and the cycle comes back round to the seat (`backToGrid`).
 */
export function step(layout: RunLayout, id: string): RunLayout {
  const seat = layout.slots.length > 1 && layout.slots[layout.focused] === null;
  if (!seat || layout.slots.includes(id) || parkedIndex(layout, id) !== -1) return show(layout, id);
  return layout.solo === id ? layout : { ...layout, solo: id };
}

/** True when Open beside has no seat and no room left (`max` panes, none
 *  empty): a pick then replaces the session in the focused pane. */
export function besideReplaces(layout: RunLayout, max = MAX_SLOTS): boolean {
  return !layout.slots.includes(null) && layout.slots.length >= max;
}

/** The slot Open beside fills: the first empty seat, else a new slot at the
 *  end, else (no room) the focused pane. */
export function besideSlot(layout: RunLayout, max = MAX_SLOTS): number {
  const seat = layout.slots.indexOf(null);
  if (seat !== -1) return seat;
  return besideReplaces(layout, max) ? layout.focused : layout.slots.length;
}

/**
 * What Open beside does now: `"pair"` opens the pairing switcher, `"seat"`
 * appends an empty seat (every session is already on screen), null nothing
 * (no session on screen yet, or no room and nothing to bring in).
 * `hasHidden` is whether any session is not on screen.
 */
export function besideAction(
  layout: RunLayout,
  hasHidden: boolean,
  max = MAX_SLOTS,
): "pair" | "seat" | null {
  if (layout.slots.every((id) => id === null)) return null;
  if (hasHidden || layout.slots.includes(null)) return "pair";
  return layout.slots.length < max ? "seat" : null;
}

/**
 * Open beside: `id` goes in the first empty seat, else a new slot at the end;
 * with `max` panes and no empty seat it replaces the focused pane. `null` adds
 * an empty seat (at most one, never past `max`) and keeps focus. It changes
 * the grid, so the grid comes back on screen.
 */
export function openBeside(layout: RunLayout, id: string | null, max = MAX_SLOTS): RunLayout {
  const seat = layout.slots.indexOf(null);
  if (id === null) {
    if (seat !== -1 || layout.slots.length >= max) return layout;
    return withSlots(backToGrid(layout), [...layout.slots, null], layout.focused);
  }
  if (layout.slots.includes(id)) return assign(layout, layout.slots.indexOf(id), id);
  return assign(layout, besideSlot(layout, max), id);
}

/**
 * Remove a slot; the ones after it shift down. A focused slot hands focus to
 * the next pane in reading order. The last slot empties instead of going.
 */
export function leave(layout: RunLayout, slot: number): RunLayout {
  if (slot < 0 || slot >= layout.slots.length) return layout;
  if (layout.slots.length === 1) return withSlots(layout, [null], 0);
  const slots = layout.slots.filter((_, i) => i !== slot);
  const focused =
    layout.focused > slot
      ? layout.focused - 1
      : layout.focused === slot && slot >= slots.length
        ? 0
        : layout.focused;
  return withSlots(layout, slots, focused);
}

/**
 * The user leaving a pane (a split pane label's minus, *Leave the view*). Like `leave`, except that
 * leaving a session beside nothing but empty seats drops the seats instead:
 * the view returns to one pane showing that session, never to a blank Run
 * while the session still exists. (`prune` keeps using `leave`.)
 */
export function leaveView(layout: RunLayout, slot: number): RunLayout {
  const id = layout.slots[slot];
  const next = leave(layout, slot);
  if (id != null && next.slots.every((s) => s === null)) return withSlots(layout, [id], 0);
  return next;
}

/** Swap two slots' sessions. Focus stays with the session that had it. */
export function swap(layout: RunLayout, a: number, b: number): RunLayout {
  const n = layout.slots.length;
  if (a === b || a < 0 || b < 0 || a >= n || b >= n) return layout;
  const slots = layout.slots.slice();
  [slots[a], slots[b]] = [slots[b], slots[a]];
  const focused = layout.focused === a ? b : layout.focused === b ? a : layout.focused;
  return { ...layout, slots, focused };
}

export function setOrientation(layout: RunLayout, orientation: Orientation): RunLayout {
  return orientation === layout.orientation ? layout : { ...layout, orientation };
}

/** Set the dividers, each clamped to 0.2–0.8. A list of the wrong length for
 *  the pane count is ignored. */
export function setRatios(layout: RunLayout, ratios: number[]): RunLayout {
  if (ratios.length !== evenRatios(layout.slots.length).length) return layout;
  if (ratios.some((r) => !Number.isFinite(r))) return layout;
  return { ...layout, ratios: ratios.map((r) => Math.max(RATIO_MIN, Math.min(RATIO_MAX, r))) };
}

// ─── Pane count (the layout button) ───────────────────────────────

/** The layouts the session tabs' layout button offers. */
export type PaneLayout = "one" | "two-side" | "two-stacked" | "three" | "four";

export const PANE_LAYOUT_COUNT: Record<PaneLayout, number> = {
  one: 1,
  "two-side": 2,
  "two-stacked": 2,
  three: 3,
  four: 4,
};

/** The layout on screen: the pane count and, for two panes, how they sit
 *  (`orientation` is what `resolveOrientation` gave). */
export function paneLayoutOf(count: number, orientation: "side" | "stacked"): PaneLayout {
  if (count <= 1) return "one";
  if (count === 2) return orientation === "side" ? "two-side" : "two-stacked";
  return count === 3 ? "three" : "four";
}

/** Most panes a workspace with `sessionCount` sessions can fill: one each,
 *  plus the one empty seat a layout may hold. */
export function maxPaneCount(sessionCount: number, max = MAX_SLOTS): number {
  return Math.max(1, Math.min(max, sessionCount + 1));
}

/**
 * Lay Run out in `count` panes. More panes: an empty seat and then each new
 * pane take the next session of `order` (session order) that is not on
 * screen and in no other grid (those grids stay as composed); when none is
 * left, one empty seat is added and the layout stops
 * there (a layout holds at most one). Fewer panes: an empty seat goes first,
 * then the trailing panes, sparing the focused session so the pane the user
 * is typing in is never the one that leaves. Leaving never closes a session,
 * and focus stays with the session that had it.
 */
export function setPaneCount(
  layout: RunLayout,
  count: number,
  order: readonly string[],
  max = MAX_SLOTS,
): RunLayout {
  const target = Math.max(1, Math.min(max, Math.round(count)));
  if (target === layout.slots.length) return layout;

  if (target < layout.slots.length) {
    let next = layout;
    while (next.slots.length > target) {
      const seat = next.slots.lastIndexOf(null);
      let victim = seat;
      if (victim === -1) {
        victim = next.slots.length - 1;
        if (victim === next.focused) victim -= 1;
      }
      next = leave(next, victim);
    }
    return next;
  }

  const slots = layout.slots.slice();
  const hidden = order.filter((id) => !slots.includes(id) && parkedIndex(layout, id) === -1);
  const seat = slots.indexOf(null);
  // A lone empty pane (no session yet) is not a seat to keep empty.
  if (seat !== -1 && hidden.length > 0) slots[seat] = hidden.shift()!;
  while (slots.length < target && hidden.length > 0) slots.push(hidden.shift()!);
  if (slots.length < target && !slots.includes(null)) slots.push(null);
  if (slots.length === layout.slots.length && slots.every((id, i) => id === layout.slots[i])) return layout;
  return withSlots(layout, slots, layout.focused);
}

/** A pick from the layout button: the pane count, and for the two-pane
 *  layouts the orientation the user asked for (an override, as before).
 *  It lays out the grid, so a solo view ends, and the session that was shown
 *  on its own stays on screen whenever the grid changes size: a smaller grid
 *  (*One pane* included) sheds its trailing panes as usual, sparing the
 *  focused one, down to one fewer, and the solo session takes the last pane
 *  with the focus; a larger grid takes it first for a new pane. The grid's
 *  own count just brings the grid back. */
export function choosePaneLayout(
  layout: RunLayout,
  choice: PaneLayout,
  order: readonly string[],
  max = MAX_SLOTS,
): RunLayout {
  const target = Math.max(1, Math.min(max, PANE_LAYOUT_COUNT[choice]));
  let base = layout;
  if (layout.solo !== undefined) {
    const solo = layout.solo;
    const grid = backToGrid(layout);
    if (target < grid.slots.length) {
      base =
        target === 1
          ? withSlots(grid, [solo], 0)
          : assign(setPaneCount(grid, target - 1, order, max), target - 1, solo);
    } else {
      base = grid;
      order = [solo, ...order.filter((id) => id !== solo)];
    }
  }
  const sized = setPaneCount(base, target, order, max);
  if (choice === "two-side") return setOrientation(sized, "side");
  if (choice === "two-stacked") return setOrientation(sized, "stacked");
  return sized;
}

// ─── Geometry ─────────────────────────────────────────────────────

/** Narrowest pane, in terminal columns, that `auto` still puts side by side. */
export const MIN_SIDE_COLUMNS = 72;

/** A divider: the line at `at` across `axis` (`"x"` splits left from right),
 *  spanning `from`–`to` of the other axis, set by `ratios[ratio]`. */
export interface Divider {
  ratio: number;
  axis: "x" | "y";
  at: number;
  from: number;
  to: number;
}

/**
 * Where `auto` lands for this layout `width` pixels wide with `cellWidth`-pixel
 * columns: side by side when every pane of an EVEN side-by-side layout for the
 * current count would keep 72 columns, else stacked. The dividers never enter
 * into it, so dragging or evening one never changes the orientation; only the
 * width and the pane count do. An override wins; one and four panes have no
 * choice (four are always a 2×2 grid), so they report `"side"`. An unmeasured
 * width stays side by side.
 */
export function resolveOrientation(layout: RunLayout, width: number, cellWidth: number): "side" | "stacked" {
  const count = layout.slots.length;
  if (count !== 2 && count !== 3) return "side";
  if (layout.orientation !== "auto") return layout.orientation;
  if (width <= 0 || cellWidth <= 0) return "side";
  // Even, two panes are halves; three are a half beside a stacked pair, so
  // the narrowest pane is half the width either way.
  const split = evenRatios(count)[0];
  const narrowest = width * Math.min(split, 1 - split);
  return narrowest / cellWidth >= MIN_SIDE_COLUMNS ? "side" : "stacked";
}

/** How two or three panes of this workspace sit at this width, whatever the
 *  count on screen now: what the layout button shows and checks. */
export function splitOrientation(layout: RunLayout, width: number, cellWidth: number): "side" | "stacked" {
  return resolveOrientation({ ...layout, slots: [null, null] }, width, cellWidth);
}

const SLOT_NAMES: Record<2 | 3, Record<"side" | "stacked", readonly string[]>> = {
  2: { side: ["left", "right"], stacked: ["top", "bottom"] },
  3: { side: ["left", "top-right", "bottom-right"], stacked: ["top", "bottom-left", "bottom-right"] },
};
const FOUR_SLOT_NAMES = ["top-left", "top-right", "bottom-left", "bottom-right"] as const;

/** Where slot `slot` sits among `count` panes, in words ("top-right"), as
 *  `paneGrid` lays them out; null for a lone pane or a slot that isn't one. */
export function slotName(count: number, orientation: "side" | "stacked", slot: number): string | null {
  if (slot < 0 || slot >= count) return null;
  if (count === 4) return FOUR_SLOT_NAMES[slot];
  if (count === 2 || count === 3) return SLOT_NAMES[count][orientation][slot];
  return null;
}

/** A slot's place in `paneGrid`: 1-based grid lines, `[start, end]`. */
export interface GridArea {
  column: [number, number];
  row: [number, number];
}

/**
 * The slots and dividers for `count` panes (spec "Slots and layout") as one
 * 2×2 grid: two column and two row tracks in `fr` (each pair sums to 1), each
 * slot's area and the dividers. Three panes: slot 0 is the large pane, the
 * main divider between it and the pair, the side divider between the pair.
 * Four: one shared cross. Every layout uses two tracks per axis, an unused one
 * at `0fr`, so a change between any two interpolates the tracks: the
 * grid-rows `0fr↔1fr` idiom (spec "Motion").
 */
export function paneGrid(
  count: number,
  orientation: "side" | "stacked",
  ratios: number[],
): { columns: [number, number]; rows: [number, number]; areas: GridArea[]; dividers: Divider[] } {
  const a = ratios[0] ?? 0.5;
  const b = ratios[1] ?? 0.5;
  const at = (c0: number, c1: number, r0: number, r1: number): GridArea => ({ column: [c0, c1], row: [r0, r1] });
  const main = orientation === "side" ? "x" : "y";
  const cross = main === "x" ? "y" : "x";
  if (count <= 1) return { columns: [1, 0], rows: [1, 0], areas: [at(1, 3, 1, 3)], dividers: [] };
  const first: Divider = { ratio: 0, axis: count === 4 ? "x" : main, at: a, from: 0, to: 1 };
  if (count === 2) {
    const dividers: Divider[] = [first];
    return orientation === "side"
      ? { columns: [a, 1 - a], rows: [1, 0], areas: [at(1, 2, 1, 3), at(2, 3, 1, 3)], dividers }
      : { columns: [1, 0], rows: [a, 1 - a], areas: [at(1, 3, 1, 2), at(1, 3, 2, 3)], dividers };
  }
  if (count === 3) {
    const dividers: Divider[] = [first, { ratio: 1, axis: cross, at: b, from: a, to: 1 }];
    return orientation === "side"
      ? { columns: [a, 1 - a], rows: [b, 1 - b], areas: [at(1, 2, 1, 3), at(2, 3, 1, 2), at(2, 3, 2, 3)], dividers }
      : { columns: [b, 1 - b], rows: [a, 1 - a], areas: [at(1, 3, 1, 2), at(1, 2, 2, 3), at(2, 3, 2, 3)], dividers };
  }
  return {
    columns: [a, 1 - a],
    rows: [b, 1 - b],
    areas: [at(1, 2, 1, 2), at(2, 3, 1, 2), at(1, 2, 2, 3), at(2, 3, 2, 3)],
    dividers: [first, { ratio: 1, axis: "y", at: b, from: 0, to: 1 }],
  };
}

/** Drop every slot whose session no longer exists, exactly as leaving it, in
 *  every grid (one left with no session is gone), and a solo view whose
 *  session went. */
export function prune(layout: RunLayout, exists: (id: string) => boolean): RunLayout {
  let next = layout.solo !== undefined && !exists(layout.solo) ? backToGrid(layout) : layout;
  if (next.parked?.some((g) => g.slots.some((id) => id !== null && !exists(id)))) {
    const parked = next.parked
      .map((g) => gridOf(prune(g, exists)))
      .filter((g) => holdsSession(g.slots));
    next = withParked(next, parked);
  }
  for (let i = next.slots.length - 1; i >= 0; i--) {
    const id = next.slots[i];
    if (id !== null && !exists(id)) next = leave(next, i);
  }
  return settleGrids(next);
}

/**
 * The session tabs in groups: each grid's sessions together, in the grid's
 * reading order, where its first session stands in `ids` (session order);
 * the loose sessions between them, each run of them one group. Every id of
 * `ids` appears once. Pure.
 */
export function tabGroups(
  ids: readonly string[],
  layout: RunLayout | undefined,
): { grid: boolean; ids: string[] }[] {
  const grids = layout ? gridsOf(layout).map((g) => g.grid.slots) : [];
  const known = new Set(ids);
  const placed = new Set<string>();
  const groups: { grid: boolean; ids: string[] }[] = [];
  for (const id of ids) {
    if (placed.has(id)) continue;
    const slots = grids.find((s) => s.includes(id));
    if (slots) {
      const members = slots.filter((s): s is string => s !== null && known.has(s));
      members.forEach((s) => placed.add(s));
      groups.push({ grid: true, ids: members });
      continue;
    }
    placed.add(id);
    const last = groups[groups.length - 1];
    if (last && !last.grid) last.ids.push(id);
    else groups.push({ grid: false, ids: [id] });
  }
  return groups;
}

/** The session tabs' order (`tabGroups`, flat): what ⌘⌥N and ⌘⌥←/→ follow. */
export function tabOrder(ids: readonly string[], layout: RunLayout | undefined): string[] {
  return tabGroups(ids, layout).flatMap((g) => g.ids);
}

/** `id` first, then the rest of `mru` without it. */
export function touchMru(mru: string[], id: string): string[] {
  return mru[0] === id ? mru : [id, ...mru.filter((x) => x !== id)];
}

// ─── Talk's seat ──────────────────────────────────────────────────

/** Talk's one terminal beside the conversation. It has no focus of its own
 *  in Run's sense: nothing here ever changes `activeByWs`. */
export interface TalkSeat {
  /** The session in the seat, or null (an empty seat). */
  terminalId: string | null;
  /** The seat's share of the canvas width, 0.2–0.8. */
  width: number;
  open: boolean;
}

export const EMPTY_TALK_SEAT: TalkSeat = { terminalId: null, width: 0.5, open: false };

/** True while every PTY's size is held: a divider drag or a fold settling. */
export const ptySizeHeld = (s: { resizing: boolean; settling: boolean }) => s.resizing || s.settling;

const clampRatio = (r: number) => Math.max(RATIO_MIN, Math.min(RATIO_MAX, r));

/** Open the seat, or close it. Closing keeps its session for next time. */
export function toggleTalk(seat: TalkSeat): TalkSeat {
  return { ...seat, open: !seat.open };
}

/** Put `id` in the seat and open it. */
export function seatTalk(seat: TalkSeat, id: string | null): TalkSeat {
  return seat.open && seat.terminalId === id ? seat : { ...seat, terminalId: id, open: true };
}

export function setTalkWidth(seat: TalkSeat, width: number): TalkSeat {
  return Number.isFinite(width) ? { ...seat, width: clampRatio(width) } : seat;
}

/** Empty the seat when its session no longer exists. */
export function pruneTalk(seat: TalkSeat, exists: (id: string) => boolean): TalkSeat {
  return seat.terminalId !== null && !exists(seat.terminalId) ? { ...seat, terminalId: null } : seat;
}

// ─── Persistence ──────────────────────────────────────────────────

export const LAYOUTS_KEY = "octopush.terminalLayouts";

interface Persisted {
  run: Record<string, RunLayout>;
  talk: Record<string, TalkSeat>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A stored Run layout, or null when it isn't one (a session twice, a bad
 * count): a layout that breaks the one-pane-per-session rule is dropped. The
 * other grids (`parked`, #1576) were added beside the fields of the one grid
 * a workspace had before, so a value stored before them reads as that one
 * grid, unchanged. Another grid that is malformed, holds no session or
 * repeats a session of a grid before it is dropped alone.
 */
function readRun(v: unknown): RunLayout | null {
  const grid = readGrid(v);
  if (!grid || !isRecord(v)) return null;
  const out: RunLayout = v.kept === true && holdsSession(grid.slots) ? { ...grid, kept: true } : grid;
  if (!Array.isArray(v.parked)) return out;
  const seen = new Set(grid.slots.filter((s) => s !== null));
  const parked: Grid[] = [];
  for (const raw of v.parked as unknown[]) {
    const g = readGrid(raw);
    const ids = g?.slots.filter((s): s is string => s !== null) ?? [];
    if (!g || ids.length === 0 || ids.some((id) => seen.has(id))) continue;
    ids.forEach((id) => seen.add(id));
    parked.push(g);
  }
  return withParked(out, parked);
}

function readGrid(v: unknown): Grid | null {
  if (!isRecord(v) || !Array.isArray(v.slots)) return null;
  const slots = v.slots as unknown[];
  if (slots.length < 1 || slots.length > MAX_SLOTS) return null;
  if (!slots.every((s) => s === null || typeof s === "string")) return null;
  const ids = slots.filter((s) => s !== null);
  // At most one empty seat.
  if (new Set(ids).size !== ids.length || slots.length - ids.length > 1) return null;
  const orientation: Orientation =
    v.orientation === "side" || v.orientation === "stacked" ? v.orientation : "auto";
  const base: Grid = {
    slots: slots as (string | null)[],
    orientation,
    ratios: evenRatios(slots.length),
    focused: clampIndex(Number.isInteger(v.focused) ? (v.focused as number) : 0, slots.length),
  };
  return Array.isArray(v.ratios) ? gridOf(setRatios(base, v.ratios as number[])) : base;
}

function readTalk(v: unknown): TalkSeat | null {
  if (!isRecord(v)) return null;
  return setTalkWidth(
    {
      terminalId: typeof v.terminalId === "string" ? v.terminalId : null,
      width: EMPTY_TALK_SEAT.width,
      open: v.open === true,
    },
    typeof v.width === "number" ? v.width : EMPTY_TALK_SEAT.width,
  );
}

/** The layouts in a stored value, keeping only the well-formed ones. Pure. */
export function readLayouts(raw: unknown): Persisted {
  const out: Persisted = { run: {}, talk: {} };
  if (!isRecord(raw)) return out;
  for (const [key, read] of [["run", readRun], ["talk", readTalk]] as const) {
    const byWs = raw[key];
    if (!isRecord(byWs)) continue;
    for (const [ws, v] of Object.entries(byWs)) {
      const layout = read(v);
      if (layout) (out[key] as Record<string, unknown>)[ws] = layout;
    }
  }
  return out;
}

function loadLayouts(): Persisted {
  try {
    return readLayouts(JSON.parse(localStorage.getItem(LAYOUTS_KEY) ?? "null"));
  } catch {
    return { run: {}, talk: {} };
  }
}

function saveLayouts(layouts: Persisted) {
  try {
    localStorage.setItem(LAYOUTS_KEY, JSON.stringify(layouts));
  } catch (err) {
    console.error("Failed to persist terminal layouts:", err);
  }
}

// ─── Store ────────────────────────────────────────────────────────

const EMPTY_MRU: string[] = [];
const stored = loadLayouts();

interface TerminalLayoutStore {
  runByWs: Record<string, RunLayout>;
  /** Sessions most recently focused first, per workspace. */
  mruByWs: Record<string, string[]>;
  /** True while a divider is being dragged: panes refit on animation frames
   *  and only tell the PTY their size on pointer-up. */
  resizing: boolean;
  /** Per workspace, how two or three panes sit at the canvas's current width
   *  (`splitOrientation`), published by `RunPanes`, which measures it. Live
   *  state for the layout button; never persisted. */
  splitByWs: Record<string, "side" | "stacked">;
  setSplit: (workspaceId: string, orientation: "side" | "stacked") => void;
  /** True while a mode switch's Companion fold glides (`useFoldSettle`):
   *  like `resizing`, panes refit on frames and tell the PTY their size once,
   *  when it settles. Separate from `resizing`, which also stills the glides. */
  settling: boolean;

  getRun: (workspaceId: string) => RunLayout;
  getMru: (workspaceId: string) => string[];
  /** The most recently used session that is not on screen. */
  recentNotShown: (workspaceId: string, exists: (id: string) => boolean) => string | null;
  /** Commit a layout. Called only by `terminalsStore.updateLayout`. */
  commitRun: (workspaceId: string, layout: RunLayout) => void;
  /** Forget a deleted session: its MRU entry, and Talk's seat if it held it. */
  forget: (workspaceId: string, id: string) => void;
  /** Forget a deleted workspace's layouts and MRU. */
  forgetWorkspace: (workspaceId: string) => void;
  setResizing: (resizing: boolean) => void;
  setSettling: (settling: boolean) => void;
  /** Per workspace, a session whose Show in pane picker was asked for from
   *  outside the session tabs (⌘D on a solo view with four panes full). The
   *  tabs open the picker under its tab and clear it. Never persisted. */
  pickPaneByWs: Record<string, string>;
  pickPaneFor: (workspaceId: string, id: string) => void;
  clearPickPane: (workspaceId: string) => void;

  talkByWs: Record<string, TalkSeat>;
  /** Per workspace, true while Talk's seat holds keyboard focus (the user
   *  clicked into it or just picked its session); the conversation taking
   *  focus, or the seat closing, clears it. Separate from Run's focused slot,
   *  and never written to `activeByWs`. */
  talkFocusedByWs: Record<string, boolean>;
  getTalk: (workspaceId: string) => TalkSeat;
  /** Change a seat. A seat that closes gives up keyboard focus. */
  updateTalk: (workspaceId: string, fn: (seat: TalkSeat) => TalkSeat) => void;
  /** Put `id` in Talk's seat, open it and give it keyboard focus. */
  seatTalkSession: (workspaceId: string, id: string) => void;
  setTalkFocused: (workspaceId: string, focused: boolean) => void;
}

export const useTerminalLayoutStore = create<TerminalLayoutStore>((set, get) => ({
  runByWs: stored.run,
  mruByWs: {},
  resizing: false,
  settling: false,
  splitByWs: {},
  talkByWs: stored.talk,
  talkFocusedByWs: {},
  pickPaneByWs: {},

  pickPaneFor: (workspaceId, id) => set((s) => ({ pickPaneByWs: { ...s.pickPaneByWs, [workspaceId]: id } })),

  clearPickPane: (workspaceId) =>
    set((s) => {
      if (!(workspaceId in s.pickPaneByWs)) return s;
      const { [workspaceId]: _gone, ...pickPaneByWs } = s.pickPaneByWs;
      return { pickPaneByWs };
    }),

  getRun: (workspaceId) => get().runByWs[workspaceId] ?? EMPTY_RUN_LAYOUT,

  getTalk: (workspaceId) => get().talkByWs[workspaceId] ?? EMPTY_TALK_SEAT,

  updateTalk: (workspaceId, fn) => {
    set((s) => {
      const prev = s.talkByWs[workspaceId] ?? EMPTY_TALK_SEAT;
      const next = fn(prev);
      return next === prev ? s : { talkByWs: { ...s.talkByWs, [workspaceId]: next } };
    });
    if (!get().getTalk(workspaceId).open) get().setTalkFocused(workspaceId, false);
  },

  seatTalkSession: (workspaceId, id) => {
    get().updateTalk(workspaceId, (seat) => seatTalk(seat, id));
    get().setTalkFocused(workspaceId, true);
  },

  setTalkFocused: (workspaceId, focused) =>
    set((s) =>
      (s.talkFocusedByWs[workspaceId] ?? false) === focused
        ? s
        : { talkFocusedByWs: { ...s.talkFocusedByWs, [workspaceId]: focused } },
    ),

  getMru: (workspaceId) => get().mruByWs[workspaceId] ?? EMPTY_MRU,

  recentNotShown: (workspaceId, exists) => {
    const shown = onScreen(get().getRun(workspaceId));
    return get().getMru(workspaceId).find((id) => exists(id) && !shown.includes(id)) ?? null;
  },

  commitRun: (workspaceId, layout) =>
    set((s) => {
      const id = shownId(layout);
      const mru = s.mruByWs[workspaceId] ?? EMPTY_MRU;
      const nextMru = id === null ? mru : touchMru(mru, id);
      if (s.runByWs[workspaceId] === layout && nextMru === mru) return s;
      return {
        runByWs: { ...s.runByWs, [workspaceId]: layout },
        mruByWs: nextMru === mru ? s.mruByWs : { ...s.mruByWs, [workspaceId]: nextMru },
      };
    }),

  forget: (workspaceId, id) => {
    set((s) => {
      const mru = s.mruByWs[workspaceId];
      if (!mru?.includes(id)) return s;
      return { mruByWs: { ...s.mruByWs, [workspaceId]: mru.filter((x) => x !== id) } };
    });
    get().updateTalk(workspaceId, (seat) => pruneTalk(seat, (x) => x !== id));
  },

  forgetWorkspace: (workspaceId) =>
    set((s) => {
      const { [workspaceId]: _run, ...runByWs } = s.runByWs;
      const { [workspaceId]: _mru, ...mruByWs } = s.mruByWs;
      const { [workspaceId]: _talk, ...talkByWs } = s.talkByWs;
      const { [workspaceId]: _focused, ...talkFocusedByWs } = s.talkFocusedByWs;
      const { [workspaceId]: _split, ...splitByWs } = s.splitByWs;
      const { [workspaceId]: _pick, ...pickPaneByWs } = s.pickPaneByWs;
      return { runByWs, mruByWs, talkByWs, talkFocusedByWs, splitByWs, pickPaneByWs };
    }),

  setSplit: (workspaceId, orientation) =>
    set((s) =>
      s.splitByWs[workspaceId] === orientation
        ? s
        : { splitByWs: { ...s.splitByWs, [workspaceId]: orientation } },
    ),

  setResizing: (resizing) => set((s) => (s.resizing === resizing ? s : { resizing })),
  setSettling: (settling) => set((s) => (s.settling === settling ? s : { settling })),
}));

// Every layout change is written through: a restart reopens the same panes.
// A solo view is not: it is how the grid is being looked at, not the grid.
useTerminalLayoutStore.subscribe((s, prev) => {
  if (s.runByWs !== prev.runByWs || s.talkByWs !== prev.talkByWs) {
    const run = Object.fromEntries(Object.entries(s.runByWs).map(([ws, l]) => [ws, backToGrid(l)]));
    saveLayouts({ run, talk: s.talkByWs });
  }
});
