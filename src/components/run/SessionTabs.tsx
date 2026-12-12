import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, List, Moon, Plus, Sun } from "lucide-react";
import { DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { RUN_PANES, moveSession, useTerminalsStore, type TerminalState } from "../../stores/terminalsStore";
import {
  PANE_LAYOUT_COUNT,
  besideReplaces,
  choosePaneLayout,
  gridsOf,
  inGrid,
  leaveView,
  maxPaneCount,
  onScreen,
  paneLayoutOf,
  setOrientation,
  slotName,
  swap,
  tabGroups,
  useTerminalLayoutStore,
  type PaneLayout,
} from "../../stores/terminalLayoutStore";
import { useAttentionStore } from "../../stores/attentionStore";
import { useTerminalPrefs, type TerminalGround } from "../../stores/terminalPrefsStore";
import { useThemeStore } from "../../stores/themeStore";
import { isDarkBackground } from "../../lib/contrast";
import { useModifierPeek } from "../../hooks/useModifierPeek";
import { useAnchoredMenu } from "../../lib/useAnchoredMenu";
import { iconForSessionRole } from "../../lib/roleIcons";
import { sessionDoing, sessionDotTone, type SessionDotTone } from "../../lib/sessionDoing";
import { MENU_HEADER, MENU_ITEM, MENU_ITEM_ROUGE, MENU_SEP } from "../../lib/menuStyles";
import { tourId } from "../../lib/tour/ids";
import { dur, ease } from "../../lib/tokens";
import { prefersReducedMotion } from "../../lib/motion";
import { MenuSurface } from "../MenuSurface";
import { PaneLayoutIcon } from "../icons/PaneLayoutIcon";
import { ICON_BUTTON_CLASS } from "../controls/Button";
import { closeAsksFirst, useCloseSession } from "./useCloseSession";
import { MENU_HINT, PaneRows, paneNote } from "./PaneRows";

interface Props {
  workspaceId: string;
  /** Opens the ⌘⌥K switcher: the `+N` tab and the narrow strip's one button. */
  onOpenSwitcher: () => void;
  /** Open beside: the pairing switcher, for an on-screen session's menu. */
  onOpenBeside: () => void;
}

// ─── What fits ────────────────────────────────────────────────────

/** Most session tabs the strip shows; past it the last one reads `+N`. */
export const MAX_CELLS = 8;

/** A tab without its name: 26px, the role icon alone. */
const CELL_PX = 26;
/** A control of the strip that is not a session (`+`, the layout button, the
 *  folded strip's list button): the 28px icon button of spec §3.8. */
const CONTROL_PX = 28;
const GAP_PX = 2;
/** The room between one grid's tabs and the next group's (#1576): `ml-1.5`
 *  beside the strip's 2px gap. Keep the class and this in step. */
export const GROUP_GAP_PX = 6;
/** The `+N` tab (mono 11px, two digits). */
const MORE_PX = 34;
/** The folded strip's `N sessions` button (mono 11px, two digits). */
const SESSIONS_PX = 88;
/** The controls after the tabs, at the strip's right end: the terminal ground
 *  toggle and the layout button. */
const TAIL_PX = [CONTROL_PX, CONTROL_PX];

/** The root's padding each side: room inside its clip for the one focus ring
 *  (1.5px, 2px off the tab). Not room for tabs. */
export const LINE_PAD_PX = 4;

/** A name longer than this many characters truncates in its tab. */
const NAME_MAX_CH = 16;
/** One character of a name in mono 11.5px: JetBrains Mono's advance is 0.6em. */
const NAME_CH_PX = 6.9;
/** The chevron's slot in a named tab: its 16px and 4px after it. Every named
 *  tab keeps it, shown or not, so revealing the chevron (opacity only) never
 *  moves a tab: a tab that widened under the pointer slid its neighbours and
 *  `+` out from under it. */
export const CHEVRON_PX = 16 + 4;
/** A named tab around its name: 8px in, the 13px icon, a 6px gap, the name,
 *  a 6px gap, the 6px status dot, 4px, then the chevron's slot. */
export const NAMED_FRAME_PX = 8 + 13 + 6 + 6 + 6 + 4 + CHEVRON_PX;
/** The slot glyph's place in a named tab: a 6px gap and the 11px glyph,
 *  after the dot. Every named tab keeps it whenever the workspace has two or
 *  more sessions (or the grid two or more panes), its session in the grid or
 *  not, so neither a session entering or leaving the grid nor the grid going
 *  from one pane to two ever moves a tab under the pointer. */
export const SLOT_PX = 6 + 11;

/** Whether named tabs keep the slot glyph's place: from the second session
 *  on, since only then can a grid of two panes hold sessions (a grid can
 *  also be one session and an empty seat). Pure. */
export function reservesSlot(sessionCount: number, paneCount: number): boolean {
  return sessionCount > 1 || paneCount > 1;
}

/**
 * The sessions that get a tab, in session order. Up to `capacity` all do;
 * past it the last place is the `+N` tab, so one fewer do, and the focused
 * session keeps a tab even when it sits beyond them (the strip must always
 * say where the focus is).
 */
export function visibleSessions(
  ids: readonly string[],
  focusedId: string | null,
  capacity = MAX_CELLS,
): { shown: string[]; more: number } {
  if (ids.length <= capacity) return { shown: [...ids], more: 0 };
  const shown = ids.slice(0, capacity - 1);
  if (focusedId !== null && ids.includes(focusedId) && !shown.includes(focusedId)) {
    shown[shown.length - 1] = focusedId;
  }
  return { shown, more: ids.length - shown.length };
}

/** What the strip shows at a given width. `+` and the layout button always do. */
export interface LinePlan {
  /** Every session's tab, only the focused session's, or none: the last
   *  rung, where the list button is the whole strip. */
  cells: "all" | "focused" | "none";
  /** The button that opens ⌘⌥K: `+N` after the tabs, or the folded strip's
   *  `N sessions`, which becomes a list icon when that is all that fits. */
  counter: "none" | "more" | "sessions" | "list";
  /** Which tabs carry their session's name beside the icon: every one (the
   *  first rung), or only the focused one, whose siblings shed to icons (the
   *  second). Left out on the rungs below, where every tab is an icon. */
  named?: "all" | "focused";
}

/** Atoms laid in a row with the strip's gap between them. */
const row = (...atoms: number[]) => atoms.reduce((sum, w) => sum + w, 0) + Math.max(0, atoms.length - 1) * GAP_PX;

/** A tab's width with its session's name: the name truncates past
 *  `NAME_MAX_CH` characters, so a long one costs no more than that. With
 *  `slotted` (a grid of two or more panes), its slot glyph's place too. */
export function namedCellWidth(label: string, slotted = false): number {
  return Math.ceil(
    NAMED_FRAME_PX + (slotted ? SLOT_PX : 0) + Math.min([...label].length, NAME_MAX_CH) * NAME_CH_PX,
  );
}

/** The strip's width with `cells` icon tabs (and the `+N` tab), beside its
 *  fixed parts: `+` after the tabs, the ground toggle and the layout button. */
export function lineWidth(cells: number, hasMore: boolean): number {
  return row(...Array<number>(cells).fill(CELL_PX), ...(hasMore ? [MORE_PX] : []), CONTROL_PX, ...TAIL_PX);
}

/** The strip's width with a named tab for each of `labels`, or, given
 *  `onlyIndex`, a named tab for that one and icon tabs for the rest. A named
 *  tab's width holds its chevron's slot (`NAMED_FRAME_PX`), so nothing it
 *  reveals can push the controls out of the head's clip. */
export function namedLineWidth(
  labels: readonly string[],
  hasMore = false,
  onlyIndex = -1,
  slotted = false,
): number {
  const tabs = labels.map((l, i) => (onlyIndex === -1 || i === onlyIndex ? namedCellWidth(l, slotted) : CELL_PX));
  return row(...tabs, ...(hasMore ? [MORE_PX] : []), CONTROL_PX, ...TAIL_PX);
}

/**
 * The strip's floor: the fold button as an icon, the focused session's tab
 * as an icon, `+`, the ground toggle and the layout button, plus the root's
 * padding each side. The strip is the head of the Run card (#1352), so this
 * is its own floor rather than a track reserved beside the mode switcher.
 */
export const LINE_FLOOR_PX = row(CONTROL_PX, CELL_PX, CONTROL_PX, ...TAIL_PX) + 2 * LINE_PAD_PX;

/**
 * The strip's last rung: the list button alone, plus the root's padding. On
 * a row too narrow for the floor the strip keeps this much, so switching is
 * never lost to a narrow canvas: ⌘⌥K lists every session and opens a new one.
 */
export const LINE_LAST_PX = CONTROL_PX + 2 * LINE_PAD_PX;

/**
 * The strip on its demotion ladder: it sheds whole atoms, never half of one.
 * Every tab carries its name while every named tab fits; then the focused
 * tab keeps its name (and its chevron) while the others shed to icons; then
 * the focused one sheds its name too. Too narrow for every icon, the tabs
 * fold from the left into one `N sessions` button that opens ⌘⌥K; narrower
 * still that button is a list icon beside the focused session's tab, `+` and
 * the view's two controls. Narrower than those, the list button is all that
 * is left, and it never goes. An unmeasured track (jsdom, a hidden canvas)
 * decides nothing, and every tab stays, named.
 */
export function planLine(
  available: number,
  cells: number,
  hasMore: boolean,
  labels: readonly string[] = [],
  focusedIndex = -1,
  slotted = false,
): LinePlan {
  const counter = hasMore ? "more" : "none";
  const nameable = labels.length > 0 && labels.length === cells;
  if (nameable && (available <= 0 || namedLineWidth(labels, hasMore, -1, slotted) <= available)) {
    return { cells: "all", counter, named: "all" };
  }
  if (
    nameable &&
    cells > 1 &&
    focusedIndex >= 0 &&
    namedLineWidth(labels, hasMore, focusedIndex, slotted) <= available
  ) {
    return { cells: "all", counter, named: "focused" };
  }
  if (available <= 0 || lineWidth(cells, hasMore) <= available) {
    return { cells: "all", counter };
  }
  if (row(SESSIONS_PX, CELL_PX, CONTROL_PX, ...TAIL_PX) <= available) {
    return { cells: "focused", counter: "sessions" };
  }
  if (LINE_FLOOR_PX - 2 * LINE_PAD_PX <= available) {
    return { cells: "focused", counter: "list" };
  }
  return { cells: "none", counter: "list" };
}

// ─── The instant label (icon tabs) ────────────────────────────────

interface Tip {
  id: string;
  /** Viewport coordinates of the label's top-left corner. */
  left: number;
  top: number;
}

/** A pointer crossing the 2px between two tabs must not blink the label. */
const TIP_GRACE_MS = 80;
/** `.octo-fade-out`'s duration. */
const TIP_EXIT_MS = 120;

/** The one label under the strip: where it is and whether it is fading out. */
function useInstantLabel() {
  const [tip, setTip] = useState<Tip | null>(null);
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useRef<string | null>(null);

  const show = useCallback((id: string, anchor: HTMLElement) => {
    clearTimeout(timer.current);
    const r = anchor.getBoundingClientRect();
    current.current = id;
    setLeaving(false);
    // Under the tab, from its left edge: the strip starts at the card's left,
    // so a label hung from the tab's right would run off toward the rail.
    setTip({ id, left: Math.max(8, r.left - 2), top: r.bottom + 5 });
  }, []);

  const hide = useCallback((id: string) => {
    if (current.current !== id) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setLeaving(true);
      timer.current = setTimeout(() => {
        current.current = null;
        setLeaving(false);
        setTip(null);
      }, TIP_EXIT_MS);
    }, TIP_GRACE_MS);
  }, []);

  /** Fade out now, whatever opened it. */
  const dismiss = useCallback(() => {
    if (current.current === null) return;
    clearTimeout(timer.current);
    setLeaving(true);
    timer.current = setTimeout(() => {
      current.current = null;
      setLeaving(false);
      setTip(null);
    }, TIP_EXIT_MS);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  // A click anywhere ends the reading, as it does for any tooltip — including
  // a click on the tab itself, whose pane is about to answer.
  const open = tip !== null;
  useEffect(() => {
    if (!open) return;
    window.addEventListener("click", dismiss, true);
    return () => window.removeEventListener("click", dismiss, true);
  }, [open, dismiss]);

  return { tip, leaving, show, hide, dismiss };
}

// ─── Drag to reorder ──────────────────────────────────────────────

interface SortableTabProps {
  id: string;
  /** A folded strip shows one tab, which has nowhere to go; a tab being
   *  renamed holds still under the caret. */
  disabled: boolean;
  className: string;
  /** The tab starts a group after another (a grid's, or loose ones'). */
  groupStart?: boolean;
  tour?: string;
  onMouseEnter: (el: HTMLElement) => void;
  onMouseLeave: () => void;
  onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void;
  /** A middle-click on the tab: pressed and released on it. */
  onMiddleClick: () => void;
  children: ReactNode;
}

/**
 * A tab's box, draggable along the strip. It moves by a horizontal
 * translation only, on the house curve; the tab it is dragged over makes
 * room. A press that travels under 5px is still a click. The box is the tab's
 * ground, so the chevron sits inside the tab; the focus ring is drawn on it
 * too (`.octo-session-tab` in `styles.css`).
 */
function SortableTab({
  id,
  disabled,
  className,
  groupStart,
  tour,
  onMouseEnter,
  onMouseLeave,
  onContextMenu,
  onMiddleClick,
  children,
}: SortableTabProps) {
  // The middle button was pressed on this tab and not dragged off it.
  const middlePressed = useRef(false);
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id,
    disabled,
    transition: { duration: dur.quick, easing: ease.octo },
  });
  return (
    <div
      ref={setNodeRef}
      role="presentation"
      data-tour={tour}
      data-testid={`session-tab-box-${id}`}
      data-dragging={isDragging ? "true" : undefined}
      data-group-start={groupStart ? "true" : undefined}
      style={{ transform: CSS.Translate.toString(transform && { ...transform, y: 0 }), transition }}
      className={`group/tab octo-session-tab octo-fade-in relative flex h-[26px] shrink-0 items-center rounded-control transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${className} ${
        isDragging ? "z-[1] cursor-grabbing bg-octo-panel-2" : ""
      }`}
      {...listeners}
      // A middle-click acts on the button's release, not on `auxclick`:
      // WebKit before Safari 18.2 (the app's webview on older macOS) never
      // fires `auxclick`. Where it does fire, it only has its default
      // swallowed, so one press acts once. The press must start on this tab;
      // one dragged off it (`mouseleave`) does nothing. The middle button
      // never starts a drag (dnd-kit's sensor takes the primary one only),
      // and its press must not start the browser's autoscroll.
      onMouseDown={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        middlePressed.current = true;
      }}
      onMouseUp={(e) => {
        if (e.button !== 1 || !middlePressed.current) return;
        middlePressed.current = false;
        e.preventDefault();
        onMiddleClick();
      }}
      onAuxClick={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onContextMenu={onContextMenu}
      onMouseEnter={(e) => onMouseEnter(e.currentTarget)}
      onMouseLeave={() => {
        middlePressed.current = false;
        onMouseLeave();
      }}
    >
      {children}
    </div>
  );
}

// ─── The strip ────────────────────────────────────────────────────

const LAYOUTS: { value: PaneLayout; label: string; hint?: string }[] = [
  { value: "one", label: "One pane" },
  { value: "two-side", label: "Two, side by side", hint: "⌘D" },
  { value: "two-stacked", label: "Two, stacked" },
  { value: "three", label: "Three" },
  { value: "four", label: "Four" },
];

/** A control of the strip that is not a session (`+`, the layout button): the
 *  28px icon button. */
const CONTROL = ICON_BUTTON_CLASS;

/** The buttons that stand for sessions without a tab: `+N`, `N sessions`. */
const COUNTER = `octo-fade-in relative flex h-7 min-w-7 shrink-0 items-center justify-center whitespace-nowrap rounded-control px-1.5 font-mono text-[11px] text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass`;

/** A status dot's colour (`sessionDotTone`): status colours only, and brass
 *  only where the session needs the user. `off` is a ring, not a fill, so it
 *  reads apart from `rest` without its colour. */
const DOT: Record<SessionDotTone, string> = {
  attention: "bg-octo-brass",
  failed: "bg-octo-rouge",
  live: "bg-octo-verdigris",
  off: "border border-octo-mute",
  rest: "bg-octo-mute",
};

/** How much of the card's ground an off-screen tab takes under the pointer:
 *  `hover:bg-octo-card/50`, half the head-to-card step a shown tab takes, so
 *  hover always sits below the shown tab. Keep the class and this in step. */
export const TAB_HOVER_MIX = 0.5;

/** How long after a rename opens a lost focus is the pane taking it, not the
 *  user leaving: activating a tab hands the keyboard to its terminal 50ms
 *  later (`TerminalPane`), which can land on a quick double-click's input. */
const RENAME_SETTLE_MS = 250;

/** The session menu: whose, and where it opens (viewport coordinates). */
interface MenuAt {
  id: string;
  x: number;
  y: number;
}

/**
 * Run's session tabs — the head of the Run card (#1352, spec §3.11), and,
 * since the owner's feedback on v0.4.169, the one row that names a session:
 * the line under it that repeated the name is gone, and so is the window
 * bar's "New session" (the strip's `+` is the one).
 *
 * One tab per session, in session order. A tab is the session's role icon,
 * its name in mono and a status dot, with a chevron that opens the session's
 * menu: shown under the pointer, on keyboard focus and always on the focused
 * session's tab. Each fact has one channel:
 *
 *  - **the icon** is the session's role (`iconForSessionRole`), and flips to
 *    its ⌘⌥N number while ⌥ is held;
 *  - **the tab's ink and ground** are presence: ivory on the card's ground
 *    in a pane, mute off screen;
 *  - **the underline** is focus: brass under the focused pane's session;
 *  - **the dot** is the session's state (`sessionDotTone`): brass when it
 *    needs the user, rouge when it failed, verdigris while something runs, a
 *    ring when nothing lives in it, mute at rest. The words are the tab's
 *    `title`, with its ⌘⌥N.
 *
 * Click shows the session (⌥-click opens it beside); double-click or F2
 * renames it in place; right-click, the chevron, ⇧F10 or the context-menu key
 * open its menu (Rename, Open beside, Swap, Leave the view, Close); a
 * middle-click closes it, asking first when something would be lost.
 * Dragging a tab reorders the sessions (`reorderTerminals`), and ⌘⌥N
 * follows. After the tabs: `+`; at the right end, the view's controls: the
 * terminal ground toggle and the layout button.
 *
 * Narrow, the tabs shed their names (the focused one last) and then fold
 * (`planLine`). An icon tab has no room for its name or the chevron: hovering
 * or focusing it opens the instant label (name, state, ⌘⌥N), and its menu
 * opens from a right-click or the keyboard.
 */
export function SessionTabs({ workspaceId, onOpenSwitcher, onOpenBeside }: Props) {
  const terminals = useTerminalsStore((s) => s.getTerminals(workspaceId));
  const focusedId = useTerminalsStore((s) => s.getActiveId(workspaceId));
  const setActive = useTerminalsStore((s) => s.setActive);
  const openBeside = useTerminalsStore((s) => s.openBeside);
  const createTerminal = useTerminalsStore((s) => s.createTerminal);
  const renameTerminal = useTerminalsStore((s) => s.renameTerminal);
  const updateLayout = useTerminalsStore((s) => s.updateLayout);
  const reorderTerminals = useTerminalsStore((s) => s.reorderTerminals);
  const setupByTerminal = useTerminalsStore((s) => s.setupByTerminal);
  const layout = useTerminalLayoutStore((s) => s.runByWs[workspaceId]);
  const split = useTerminalLayoutStore((s) => s.splitByWs[workspaceId]);
  const flag = useAttentionStore((s) => s.flagsByWs[workspaceId]);
  // Hook waits are per session, so every waiting tab is marked, not only the
  // one that pinged last: off screen (`waitsByTerminal`) and on screen
  // (`waitingByTerminal`, which the line under the tabs used to read).
  const waits = useAttentionStore((s) => s.waitsByTerminal);
  const waitingOnScreen = useAttentionStore((s) => s.waitingByTerminal);
  const stoppedByTerminal = useAttentionStore((s) => s.stoppedByTerminal);
  const peek = useModifierPeek();
  const label = useInstantLabel();
  const ground = useTerminalPrefs((s) => s.ground);
  const toggleGround = useTerminalPrefs((s) => s.toggleGround);
  const theme = useThemeStore((s) => s.theme);
  const [requestClose, closeConfirm] = useCloseSession(workspaceId);

  const rootRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  // Right-aligned under the button; the menu clamps to the viewport.
  const layoutMenu = useAnchoredMenu((r) => ({ x: r.right - 224, y: r.bottom + 6 }));
  // A tab focused by a press is being clicked, not read: only keyboard focus
  // opens the label, and a label the keyboard opened outlives the pointer.
  const pressed = useRef(false);
  const keyboardId = useRef<string | null>(null);
  // Past 5px a press is a drag; dnd-kit then swallows the click that ends it.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  // ── The session menu and the inline rename ──
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const menuIdRef = useRef<string | null>(null);
  menuIdRef.current = menu?.id ?? null;
  // A press on a chevron closes its open menu first (the menu's outside-press
  // runs on mousedown, in the capture phase) and reaches the chevron later in
  // the same event: that press must not open the menu again
  // (`useAnchoredMenu`'s rule, here for one menu shared by every tab).
  const closedBy = useRef<Event | undefined>(undefined);
  const closedByThisPress = useRef(false);
  /** The Show in pane picker: for which session, and where it opens. */
  const [placing, setPlacing] = useState<MenuAt | null>(null);
  const placingIdRef = useRef<string | null>(null);
  placingIdRef.current = placing?.id ?? null;
  /** Where the keyboard was when the picker opened from a request (⌘D on a
   *  solo view): the solo session's terminal, as a rule. Closing gives it
   *  back there, since that session stays shown and focused, so its pane
   *  never takes the keyboard again by itself. */
  const pickerReturnRef = useRef<HTMLElement | null>(null);
  const [rename, setRename] = useState<{ id: string; draft: string } | null>(null);
  const renameOpenedAt = useRef(0);
  /** The tab to give the keyboard back to once a rename ends from the keys. */
  const refocusAfterRename = useRef<string | null>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  /** A focus the strip gives back (after a menu or a rename) is not a reading:
   *  it opens no instant label. */
  const quietFocus = useRef(false);

  // The row's width is set by the Run card, never by this content, so
  // folding the tabs can't feed back into the measurement. The root's
  // padding (room for a focus ring inside its clip) is not room for tabs.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setAvailable(Math.max(0, el.clientWidth - 2 * LINE_PAD_PX));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** The grid as the user composed it, also while a session is shown on its
   *  own over it; and the sessions on screen now. */
  const grid = layout?.slots ?? [focusedId];
  const shownIds = layout ? onScreen(layout) : grid;
  /** Every named tab keeps a place for its slot glyph (`reservesSlot`). */
  const slotted = reservesSlot(terminals.length, grid.length);
  const count = grid.length;
  const orientation = split ?? (layout?.orientation === "stacked" ? "stacked" : "side");
  const current = paneLayoutOf(count, orientation);
  /** Every grid of the workspace, the one on screen first (#1576). */
  const grids = layout ? gridsOf(layout) : [];
  /** Where a session sits: its grid's shape and its slot there (for the slot
   *  glyph), and, in a grid of two or more panes, the slot in words. */
  const placeOf = (id: string) => {
    for (const { grid: g, shown } of grids) {
      const slot = g.slots.indexOf(id);
      if (slot === -1) continue;
      const o = shown || g.orientation === "auto" ? orientation : g.orientation;
      const where = slotName(g.slots.length, o, slot);
      return { slot, shape: shown ? current : paneLayoutOf(g.slots.length, o), orientation: o, where, shown };
    }
    return null;
  };
  /** Where a session sits in a grid of two or more panes, in words
   *  ("top-right pane", "top-right pane of another grid"), or null. */
  const whereOf = (id: string) => {
    const place = placeOf(id);
    return place?.where ? `${place.where} pane${place.shown ? "" : " of another grid"}` : null;
  };
  const ringingId = flag?.kind === "terminal" ? (flag.terminalId ?? null) : null;
  const waitOf = (id: string) => waits[id]?.reason ?? waitingOnScreen[id] ?? null;
  /** Rang while it wasn't the one in focus. */
  const rang = (id: string) => id !== focusedId && ringingId === id;
  /** Off-screen marks, for the buttons that stand for sessions without a tab. */
  const marked = (id: string) => id !== focusedId && (!!waits[id] || ringingId === id);

  // Each grid's tabs together, in its reading order (`tabGroups`); ⌘⌥N
  // follows this order too.
  const groups = tabGroups(
    terminals.map((t) => t.id),
    layout,
  );
  const ids = groups.flatMap((g) => g.ids);
  const groupOf = new Map(groups.flatMap((g, n) => g.ids.map((id) => [id, n] as const)));
  /** A tab that starts a group after another: the gap goes before it. */
  const startsGroup = (list: readonly string[], k: number) =>
    k > 0 && groupOf.get(list[k]) !== groupOf.get(list[k - 1]);
  const all = visibleSessions(ids, focusedId);
  const shownLabels = all.shown.map((id) => terminals.find((t) => t.id === id)?.label ?? "");
  const groupGaps = all.shown.filter((_, k) => startsGroup(all.shown, k)).length;
  const plan = planLine(
    available > 0 ? Math.max(1, available - groupGaps * GROUP_GAP_PX) : 0,
    all.shown.length,
    all.more > 0,
    shownLabels,
    all.shown.indexOf(focusedId ?? ""),
    slotted,
  );
  const folded = plan.cells !== "all";
  /** The last rung: the list button is the whole strip. */
  const bare = plan.cells === "none";
  const isNamed = (id: string) => plan.named === "all" || (plan.named === "focused" && id === focusedId);
  const cellIds =
    plan.cells === "all" ? all.shown : plan.cells === "focused" ? all.shown.filter((id) => id === focusedId) : [];
  const cells = cellIds.flatMap((id) => terminals.find((t) => t.id === id) ?? []);
  const uncelled = terminals.filter((t) => !cellIds.includes(t.id));
  const uncelledMarked = uncelled.some((t) => marked(t.id));
  // The tour points at the first waiting session not in focus, wherever it shows.
  const firstWaitingId = terminals.find((t) => waits[t.id] && t.id !== focusedId)?.id ?? null;
  const waitingTourOnCounter = firstWaitingId !== null && !cellIds.includes(firstWaitingId);
  // One tab stop for the whole strip: the focused session's tab, else the
  // first control there is. Arrow keys travel from there.
  const stopId = cells.some((t) => t.id === focusedId) ? focusedId : (cells[0]?.id ?? null);
  const stopsOnCounter = stopId === null && plan.counter !== "none";
  const stopsOnNew = stopId === null && !stopsOnCounter;

  const reachable = maxPaneCount(terminals.length, RUN_PANES);
  const automatic = (layout?.orientation ?? "auto") === "auto";

  /** Click: show the session (`show`): its pane when it is in the grid,
   *  else on its own over the grid, or in the one pane there is.
   *  ⌥-click: open it beside (the empty seat, a new pane up to four); with
   *  four panes full it asks which pane it takes (Show in pane…), never
   *  replacing one silently. */
  const activate = (id: string, beside: boolean) => {
    if (beside && !grid.includes(id) && !!layout && besideReplaces(layout, RUN_PANES)) openPickerAtTab(id);
    else if (beside) openBeside(workspaceId, id);
    else setActive(workspaceId, id);
  };

  /** A tab dropped on another takes its place in the session order, among
   *  every session (tabs or not), so ⌘⌥N follows what the strip shows. */
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    reorderTerminals(workspaceId, moveSession(ids, String(active.id), String(over.id))).catch(console.error);
  };

  /** Roving focus across every control of the strip. */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const from = (e.target as HTMLElement).closest<HTMLElement>("[data-line-stop]");
    if (!from || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const stops = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-line-stop]"));
    const at = stops.indexOf(from);
    if (at === -1) return;
    e.preventDefault();
    const to =
      e.key === "ArrowLeft"
        ? Math.max(0, at - 1)
        : e.key === "ArrowRight"
          ? Math.min(stops.length - 1, at + 1)
          : e.key === "Home"
            ? 0
            : stops.length - 1;
    stops[to]?.focus();
  };

  /** What a session is doing, in words: the tab's title, the instant label
   *  and the dot's meaning. A session that rang says so, since its dot alone
   *  is only a colour. */
  const doingOf = (t: TerminalState) => {
    const wait = waitOf(t.id);
    const stopped = t.id in stoppedByTerminal;
    const doing = sessionDoing(t, { wait, setup: setupByTerminal[t.id], stopped }).text;
    return !wait && rang(t.id) ? `${doing} · rang` : doing;
  };
  const toneOf = (t: TerminalState) =>
    sessionDotTone(t, {
      wait: waitOf(t.id),
      setup: setupByTerminal[t.id],
      rang: rang(t.id),
      stopped: t.id in stoppedByTerminal,
    });

  /** Give the keyboard back to a tab, or, when it went (closed, folded), to
   *  the strip's tab stop. Unless `always` (a menu of the strip closing,
   *  which holds the focus it gives back), only when the focus is lost or
   *  already in the strip: never away from a dialog. */
  const focusTab = useCallback((id: string | null, always = false) => {
    const active = document.activeElement;
    if (!always && active && active !== document.body && !rootRef.current?.contains(active)) return;
    const el =
      (id ? tabRefs.current.get(id) : undefined) ??
      rootRef.current?.querySelector<HTMLElement>('[data-line-stop][tabindex="0"]');
    if (!el?.isConnected) return;
    quietFocus.current = true;
    el.focus({ preventScroll: true });
    quietFocus.current = false;
  }, []);

  const closeMenu = useCallback(() => {
    closedBy.current = window.event;
    const id = menuIdRef.current;
    setMenu(null);
    // A press elsewhere still lands where it was aimed: the browser moves
    // focus to its target after this.
    focusTab(id, true);
  }, [focusTab]);

  /** Close the menu for a pick, then run it. */
  const pick = (run: () => void) => () => {
    closeMenu();
    run();
  };

  /** Where a menu opens under a tab. */
  const underTab = (id: string): MenuAt => {
    // A session with no tab (past +N, or a folded strip) opens it under the
    // strip's start instead.
    const box =
      rootRef.current?.querySelector<HTMLElement>(`[data-testid="session-tab-box-${id}"]`) ?? rootRef.current;
    const r = box?.getBoundingClientRect();
    return { id, x: r ? r.left : 0, y: r ? r.bottom + 6 : 0 };
  };

  /** The menu under a tab: from the chevron and from the keyboard. */
  const openMenuAtTab = (id: string) => {
    label.dismiss();
    setMenu(underTab(id));
  };

  /** Show in pane…, under a tab (⌥-click with four panes full; the tab has
   *  the keyboard, and gets it back). */
  function openPickerAtTab(id: string) {
    label.dismiss();
    setMenu(null);
    pickerReturnRef.current = null;
    setPlacing(underTab(id));
  }

  /** The picker closing (Escape, a press elsewhere, a pick) gives the
   *  keyboard back where it was when a request opened it, else to the
   *  session's tab. */
  const closePicker = useCallback(() => {
    const id = placingIdRef.current;
    const back = pickerReturnRef.current;
    pickerReturnRef.current = null;
    setPlacing(null);
    if (back?.isConnected) back.focus({ preventScroll: true });
    else focusTab(id, true);
  }, [focusTab]);

  // Show in pane… asked for from outside the strip (⌘D on a session shown on
  // its own, four panes full): open it under that session's tab. A request
  // is answered once, and only while that session is still the one shown on
  // its own: a stale one (the strip remounted after an error, the view
  // changed meanwhile) is dropped, never opened later.
  const pickRequest = useTerminalLayoutStore((s) => s.pickPaneByWs[workspaceId]);
  useEffect(() => {
    if (pickRequest === undefined) return;
    const layouts = useTerminalLayoutStore.getState();
    layouts.clearPickPane(workspaceId);
    if (layouts.getRun(workspaceId).solo !== pickRequest) return;
    if (!terminals.some((t) => t.id === pickRequest)) return;
    // Already open for this session (⌘D again, or a held key repeating):
    // keep it, and keep the place the keyboard goes back to. Saving the
    // picker's own row as that place would leave focus on <body> once it closes.
    if (placingIdRef.current === pickRequest) return;
    openPickerAtTab(pickRequest);
    // Nor a row of a menu open meanwhile (another session's picker, a
    // session menu): it closes with this one. Then the tab is the way back.
    const active = document.activeElement;
    pickerReturnRef.current =
      active instanceof HTMLElement && active !== document.body && !active.closest('[role="menu"]') ? active : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- answers the request alone
  }, [pickRequest, workspaceId]);

  const startRename = (id: string) => {
    const t = terminals.find((s) => s.id === id);
    if (!t) return;
    label.dismiss();
    renameOpenedAt.current = performance.now();
    setRename({ id, draft: t.label });
  };

  const commitRename = () => {
    if (!rename) return;
    const t = terminals.find((s) => s.id === rename.id);
    const next = rename.draft.trim();
    if (t && next && next !== t.label) renameTerminal(workspaceId, t.id, next).catch(console.error);
    setRename(null);
  };

  // A rename ended from the keyboard hands focus back to its tab.
  useEffect(() => {
    if (rename !== null || refocusAfterRename.current === null) return;
    const id = refocusAfterRename.current;
    refocusAfterRename.current = null;
    focusTab(id);
  }, [rename, focusTab]);

  // A menu or a rename for a session that went (closed from ⌘⌥K, from the
  // menu itself) goes with it; a tab that folded away takes its rename.
  const idsKey = ids.join("\n");
  const cellsKey = cellIds.join("\n");
  useEffect(() => {
    if (menu && !ids.includes(menu.id)) setMenu(null);
    if (placing && !ids.includes(placing.id)) setPlacing(null);
    if (rename && !cellIds.includes(rename.id)) setRename(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the id lists
  }, [idsKey, cellsKey]);

  // The label is measured once, against its tab: when the strip may have
  // moved under it (the panes changed and the Companion folded, the card
  // resized, another session took the focus, a session opened or closed and
  // the tabs shifted), it goes rather than point at where the tab used to be.
  const dismissLabel = label.dismiss;
  useEffect(() => dismissLabel(), [dismissLabel, count, available, focusedId, idsKey]);

  // The layout button sheds on the last rung: its menu goes with it rather
  // than hang from nothing, and doesn't come back when the button does.
  const layoutOpen = layoutMenu.menu !== null;
  const closeLayout = layoutMenu.close;
  useEffect(() => {
    if (bare && layoutOpen) closeLayout();
  }, [bare, layoutOpen, closeLayout]);

  // A tab that left the strip under the pointer never reports the pointer
  // leaving, so the label goes with its tab.
  const tipSession = label.tip ? cells.find((t) => t.id === label.tip?.id) : undefined;
  const tipIndex = tipSession ? ids.indexOf(tipSession.id) : -1;
  const menuSession = menu ? terminals.find((t) => t.id === menu.id) : undefined;
  const placingSession = placing ? terminals.find((t) => t.id === placing.id) : undefined;
  // The tour points at the first tab that carries a slot glyph.
  const firstSlottedId = slotted ? (cells.find((t) => isNamed(t.id) && placeOf(t.id) !== null)?.id ?? null) : null;
  // And at the first tab off the grid and off screen: a click shows it on its own.
  const firstOffGridId =
    count > 1
      ? (cells.find((t) => !grid.includes(t.id) && !shownIds.includes(t.id) && !(layout && inGrid(layout, t.id)))
          ?.id ?? null)
      : null;
  /** In no grid, while the workspace has one: its menu and the Show in pane
   *  picker offer *Start a new grid*. With no grid yet, ⌘D starts the first
   *  one, as it always did, and the menus stay as they were. */
  const isLoose = (id: string) => grids.length > 0 && !!layout && !inGrid(layout, id);
  const startGrid = (id: string) => useTerminalsStore.getState().startGrid(workspaceId, id);

  const counter = (text: string | null, name: string, title: string) => (
    <button
      type="button"
      data-line-stop
      tabIndex={stopsOnCounter ? 0 : -1}
      data-testid="session-more"
      aria-label={uncelledMarked ? `${name} — a session needs you` : name}
      title={title}
      onClick={onOpenSwitcher}
      className={COUNTER}
    >
      {text === null ? (
        <List size={13} strokeWidth={1.75} aria-hidden />
      ) : (
        <span className="octo-tabular">{text}</span>
      )}
      {uncelledMarked && (
        <span
          aria-hidden
          data-testid="session-more-bell"
          data-tour={waitingTourOnCounter ? tourId("run-session-waiting") : undefined}
          className="octo-pop-in pointer-events-none absolute right-0 top-0.5 h-[5px] w-[5px] rounded-full bg-octo-brass"
        />
      )}
    </button>
  );

  return (
    <div
      ref={rootRef}
      role="toolbar"
      aria-label="Sessions and layout"
      data-tour={tourId("run-session-line")}
      data-testid="session-line"
      data-folded={folded ? "true" : "false"}
      onKeyDown={onKeyDown}
      // Clipped to its row; the padding (and the margin that takes it back)
      // keeps focus rings inside the clip.
      className="-m-1 flex min-w-0 flex-1 items-center gap-[2px] overflow-hidden p-1"
    >
      {(plan.counter === "sessions" || plan.counter === "list") &&
        counter(
          plan.counter === "sessions" ? `${terminals.length} sessions` : null,
          `All ${terminals.length} sessions`,
          `All ${terminals.length} sessions · ⌘⌥K`,
        )}

      <DndContext
        sensors={sensors}
        onDragStart={() => {
          pressed.current = false;
          label.dismiss();
        }}
        onDragEnd={onDragEnd}
      >
      <SortableContext items={cells.map((t) => t.id)} strategy={horizontalListSortingStrategy}>
      <div
        role="tablist"
        aria-label="Terminal sessions"
        aria-orientation="horizontal"
        className="flex shrink-0 items-center gap-[2px]"
      >
        {cells.map((t, k) => {
          const i = ids.indexOf(t.id);
          const focused = t.id === focusedId;
          const shown = shownIds.includes(t.id);
          const renaming = rename?.id === t.id;
          const named = isNamed(t.id) || renaming;
          const menuOpen = menu?.id === t.id;
          const Icon = iconForSessionRole(t.role);
          const jump = i < 9 ? `⌘⌥${i + 1}` : null;
          const setup = setupByTerminal[t.id];
          const tone = toneOf(t);
          const doing = doingOf(t);
          const restored = t.restored ? " · reattached from the previous run" : "";
          const place = placeOf(t.id);
          const where = whereOf(t.id);
          const words = `${doing}${restored}${where ? ` · ${where}` : ""}${jump ? ` · ${jump}` : ""}`;
          const ink = shown ? "text-octo-ivory" : "text-octo-mute group-hover/tab:text-octo-ivory";
          // The icon's 13px slot holds the number while ⌥ is held, so a
          // name beside it never shifts.
          const glyph =
            peek && i < 9 ? (
              <span className="octo-tabular w-[13px] shrink-0 text-center font-mono text-[10.5px]">{i + 1}</span>
            ) : (
              <Icon size={13} strokeWidth={1.75} aria-hidden className="shrink-0" />
            );
          const dot = (
            <span
              aria-hidden
              data-testid={`session-dot-${t.id}`}
              data-tone={tone}
              data-tour={t.id === firstWaitingId ? tourId("run-session-waiting") : undefined}
              className={
                named
                  ? `h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-[var(--dur-quick)] ${DOT[tone]}`
                  : // An icon tab has no room beside its icon: the dot sits in
                    // its corner, and only when there is something to say.
                    `octo-pop-in pointer-events-none absolute right-0.5 top-0.5 h-[5px] w-[5px] rounded-full ${DOT[tone]}`
              }
            />
          );

          return (
            <SortableTab
              key={t.id}
              id={t.id}
              disabled={folded || renaming}
              tour={setup ? tourId("run-setup-session") : undefined}
              // On screen, the tab takes the card's ground and the soft lift
              // (a light theme's only; none on a dark one): the session in a
              // pane reads as part of the card under the head (the surface
              // ladder's next step up from `card-head`, in every theme). Under
              // the pointer, an off-screen tab takes half that step, the
              // card's ground at 50% over the head: always a visible step,
              // always quieter than a shown tab, in every theme
              // (`TAB_HOVER_MIX`; SessionTabs.test.tsx holds the order). A
              // small gap sets one grid's tabs apart from the next group's
              // (`GROUP_GAP_PX`).
              className={`${named ? "" : "w-[26px]"} ${startsGroup(cellIds, k) ? "ml-1.5" : ""} ${
                shown ? "bg-octo-card shadow-[var(--lift-soft)]" : "hover:bg-octo-card/50"
              }`}
              groupStart={startsGroup(cellIds, k)}
              onMouseEnter={(el) => {
                if (!named) label.show(t.id, el);
              }}
              onMouseLeave={() => {
                if (keyboardId.current !== t.id) label.hide(t.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (renaming) return;
                label.dismiss();
                setMenu({ id: t.id, x: e.clientX, y: e.clientY });
              }}
              onMiddleClick={() => {
                if (!renaming) requestClose(t);
              }}
            >
              {renaming ? (
                <span className={`flex h-full items-center gap-1.5 pl-2 pr-1 ${ink}`}>
                  {glyph}
                  <input
                    autoFocus
                    aria-label="Session name"
                    data-testid={`session-rename-${t.id}`}
                    value={rename.draft}
                    spellCheck={false}
                    onChange={(e) => setRename({ id: t.id, draft: e.target.value })}
                    onFocus={(e) => e.currentTarget.select()}
                    // A press in the input places the caret: it is no drag.
                    onPointerDown={(e) => e.stopPropagation()}
                    onBlur={(e) => {
                      if (performance.now() - renameOpenedAt.current < RENAME_SETTLE_MS) {
                        const input = e.currentTarget;
                        requestAnimationFrame(() => input.isConnected && input.focus());
                        return;
                      }
                      commitRename();
                    }}
                    onKeyDown={(e) => {
                      // The name is being typed: no Run shortcut, and no
                      // arrow key of the strip, should hear it.
                      e.stopPropagation();
                      if (e.key === "Enter") {
                        e.preventDefault();
                        refocusAfterRename.current = t.id;
                        commitRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        refocusAfterRename.current = t.id;
                        setRename(null);
                      }
                    }}
                    className="h-[20px] w-[16ch] min-w-0 rounded-control border border-octo-border-strong bg-octo-bg px-1 font-mono text-[11.5px] leading-none text-octo-ivory outline-none"
                  />
                  {dot}
                </span>
              ) : (
                <button
                  ref={(el) => {
                    if (el) tabRefs.current.set(t.id, el);
                    else tabRefs.current.delete(t.id);
                  }}
                  type="button"
                  role="tab"
                  data-line-stop
                  aria-selected={focused}
                  aria-current={shown ? "true" : undefined}
                  // The menu opens from ⇧F10 or the context-menu key (and the
                  // chevron, a pointer's way to the same menu).
                  aria-haspopup="menu"
                  aria-keyshortcuts="Shift+F10"
                  tabIndex={t.id === stopId ? 0 : -1}
                  data-testid={`session-tab-${t.id}`}
                  data-shown={shown ? "true" : "false"}
                  data-named={named ? "true" : "false"}
                  // The demo points at the focused session's tab, and at the
                  // first one off the grid, which a click shows on its own.
                  data-tour={
                    focused
                      ? tourId("run-session-cell")
                      : t.id === firstOffGridId
                        ? tourId("run-session-off-grid")
                        : undefined
                  }
                  aria-label={`${t.label} — ${words}`}
                  // A named tab says the rest in its title. An icon tab has
                  // the instant label instead, with the same words and no
                  // second's wait (its name isn't on screen to read).
                  title={named ? `${t.label} · ${words}` : undefined}
                  onPointerDown={() => {
                    pressed.current = true;
                  }}
                  onClick={(e) => {
                    pressed.current = false;
                    activate(t.id, e.altKey);
                  }}
                  onDoubleClick={() => startRename(t.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      activate(t.id, e.altKey);
                    } else if (e.key === "F2") {
                      e.preventDefault();
                      startRename(t.id);
                    } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                      e.preventDefault();
                      e.stopPropagation();
                      openMenuAtTab(t.id);
                    }
                  }}
                  onFocus={(e) => {
                    if (pressed.current || quietFocus.current || named) {
                      pressed.current = false;
                      return;
                    }
                    keyboardId.current = t.id;
                    label.show(t.id, e.currentTarget);
                  }}
                  onBlur={() => {
                    if (keyboardId.current === t.id) keyboardId.current = null;
                    label.hide(t.id);
                  }}
                  className={`flex h-full min-w-0 items-center rounded-control transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] focus-visible:outline-none ${
                    named ? "gap-1.5 pl-2 pr-1" : "w-[26px] justify-center"
                  } ${ink}`}
                >
                  {glyph}
                  {named && (
                    <span
                      data-testid={`session-name-${t.id}`}
                      className="max-w-[16ch] truncate font-mono text-[11.5px] leading-none"
                    >
                      {t.label}
                    </span>
                  )}
                  {(named || tone !== "rest") && dot}
                  {/* The slot glyph: where the session sits in the grid, a
                      mini-map of the layout with its slot filled. Its place
                      is kept on every named tab while the grid has two or
                      more panes, so a session entering or leaving the grid
                      never moves a tab. An icon tab has no room: its
                      instant label and accessible name say it. */}
                  {named && slotted && (
                    <span
                      aria-hidden
                      data-testid={`session-slot-${t.id}`}
                      data-slot={place?.where ?? undefined}
                      data-tour={t.id === firstSlottedId ? tourId("run-session-slot") : undefined}
                      className="flex w-[11px] shrink-0 items-center justify-center"
                    >
                      <SlotGlyph
                        layout={place?.shape ?? current}
                        orientation={place?.orientation ?? orientation}
                        slot={place ? place.slot : null}
                      />
                    </span>
                  )}
                </button>
              )}

              {/* The chevron: the pointer's way into the session's menu, shown
                  on the focused session's tab, and on any named tab under the
                  pointer or with the keyboard in it. Its slot is always kept
                  and it fades in by opacity alone (no fade under reduced
                  motion), so revealing it never moves a tab. Not a tab stop
                  (a tablist holds tabs): the keyboard opens the same menu
                  from the tab with ⇧F10 or the context-menu key, and focusing
                  the tab reveals the chevron as the pointer does. */}
              {named && !renaming && (
                <span
                  aria-hidden
                  data-testid={`session-chevron-${t.id}`}
                  data-open={menuOpen ? "true" : undefined}
                  // Released tours that point at `run-open-beside` land on the
                  // focused session's way into its menu, which holds Open beside.
                  data-tour={focused ? tourId("run-open-beside") : undefined}
                  title="Session actions · right-click or ⇧F10"
                  onPointerDown={(e) => e.stopPropagation()}
                  onMouseDown={(e) => {
                    closedByThisPress.current = closedBy.current !== undefined && e.nativeEvent === closedBy.current;
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    const swallow = closedByThisPress.current;
                    closedByThisPress.current = false;
                    if (swallow) return;
                    if (menuOpen) closeMenu();
                    else openMenuAtTab(t.id);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  data-shown={focused || menuOpen ? "always" : undefined}
                  className={`mr-1 flex h-[18px] w-4 shrink-0 cursor-pointer items-center justify-center rounded-control text-octo-mute transition-[opacity,color,background-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory motion-reduce:transition-none ${
                    focused || menuOpen
                      ? "opacity-100"
                      : "opacity-0 group-focus-within/tab:opacity-100 group-hover/tab:opacity-100"
                  }`}
                >
                  <ChevronDown size={12} strokeWidth={1.75} />
                </span>
              )}

              {/* The underline — a reserved 2px slot, so no state shifts the
                  tab. Its colour is focus and nothing else: the dot says
                  whether the session works, so a busy session never turns
                  its tab brass. */}
              <span
                aria-hidden
                data-testid={`session-underline-${t.id}`}
                data-focus={focused ? "true" : "false"}
                className={`pointer-events-none absolute bottom-px h-0.5 rounded-[1px] transition-colors duration-[var(--dur-quick)] ${
                  named ? "left-2 right-2" : "left-[6px] right-[6px]"
                } ${focused ? "bg-octo-brass" : "bg-transparent"}`}
              />
            </SortableTab>
          );
        })}
      </div>
      </SortableContext>
      </DndContext>

      {plan.counter === "more" &&
        counter(`+${all.more}`, `${all.more} more sessions`, `${all.more} more sessions · ⌘⌥K`)}

      {!bare && (
        <>
          {/* The one way to open a session from Run's chrome (the window bar's
              "New session" went, owner feedback on v0.4.169). No key is bound
              to it; ⌘⌥K and the palette open one too. */}
          <button
            type="button"
            data-line-stop
            tabIndex={stopsOnNew ? 0 : -1}
            data-testid="session-new"
            data-tour={tourId("run-new-session")}
            aria-label="New session"
            title="New session"
            onClick={() => createTerminal(workspaceId).catch(console.error)}
            className={`octo-fade-in ${CONTROL}`}
          >
            <Plus size={15} strokeWidth={1.75} aria-hidden />
          </button>

          {/* The view's controls sit at the head's right end, apart from the
              sessions they lay out. */}
          <GroundToggle ground={ground} dark={groundIsDark(ground, theme)} onToggle={toggleGround} />

          <button
            type="button"
            data-line-stop
            tabIndex={-1}
            data-testid="session-layout"
            data-tour={tourId("run-layout")}
            aria-label="Layout"
            title={`Layout · ${count} ${count === 1 ? "pane" : "panes"}`}
            {...layoutMenu.buttonProps}
            className={`octo-fade-in ${CONTROL}`}
          >
            <PaneLayoutIcon layout={current} orientation={orientation} />
          </button>
        </>
      )}

      {layoutMenu.menu && !bare && (
        <MenuSurface x={layoutMenu.menu.x} y={layoutMenu.menu.y} ariaLabel="Layout" onDismiss={layoutMenu.close}>
          <div className={MENU_HEADER}>Layout</div>
          {LAYOUTS.map((l) => {
            const checked = l.value === current;
            const short = PANE_LAYOUT_COUNT[l.value] > reachable;
            return (
              <button
                key={l.value}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                disabled={short}
                title={short ? "Open another session to fill this layout" : undefined}
                data-testid={`session-layout-${l.value}`}
                data-tour={l.value === "two-side" ? tourId("run-layout-two") : undefined}
                className={`${MENU_ITEM} disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-octo-sage`}
                onClick={layoutMenu.pick(() =>
                  updateLayout(workspaceId, (prev) => choosePaneLayout(prev, l.value, ids, RUN_PANES)),
                )}
              >
                {/* The checked item's Check, in a fixed 14px icon column. */}
                <span aria-hidden className="flex w-3.5 shrink-0 justify-center">
                  {checked && <Check size={13} strokeWidth={1.75} />}
                </span>
                <PaneLayoutIcon layout={l.value} orientation={orientation} className="shrink-0" />
                {l.label}
                {l.hint && <span className="ml-auto font-mono text-[10.5px] text-octo-mute">{l.hint}</span>}
              </button>
            );
          })}
          {(count === 2 || count === 3) && (
            <>
              <div className={MENU_SEP} />
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={automatic}
                data-testid="session-layout-auto"
                title="Side by side while every pane keeps 72 columns, stacked below that"
                className={MENU_ITEM}
                // Unchecking pins the orientation on screen.
                onClick={layoutMenu.pick(() =>
                  updateLayout(workspaceId, (prev) => setOrientation(prev, automatic ? orientation : "auto")),
                )}
              >
                <span aria-hidden className="flex w-3.5 shrink-0 justify-center">
                  {automatic && <Check size={13} strokeWidth={1.75} />}
                </span>
                Automatic orientation
              </button>
            </>
          )}
          <div className={MENU_SEP} />
          <p className="px-3 pb-1 pt-2 text-[11.5px] leading-[1.5] text-octo-mute">
            Fills new panes with the next sessions not on screen.
          </p>
        </MenuSurface>
      )}

      {menu && menuSession && (
        <SessionMenu
          at={menu}
          session={menuSession}
          workspaceId={workspaceId}
          slots={grid}
          onScreen={shownIds.includes(menuSession.id)}
          onShowInPane={() => setPlacing({ ...menu })}
          onStartGrid={isLoose(menuSession.id) ? () => startGrid(menuSession.id) : undefined}
          labelOf={(id) => terminals.find((t) => t.id === id)?.label ?? ""}
          asksFirst={closeAsksFirst(menuSession, waitOf(menuSession.id))}
          waits={waitOf(menuSession.id) !== null}
          onDismiss={closeMenu}
          pick={pick}
          onRename={() => startRename(menuSession.id)}
          onOpenBeside={onOpenBeside}
          onClose={() => {
            requestClose(menuSession);
            // Closed at once, the tab went with the focus: give it to the
            // strip's tab stop once the tabs have settled.
            requestAnimationFrame(() => focusTab(null));
          }}
        />
      )}

      {placing && placingSession && (
        <PanePicker
          at={placing}
          session={placingSession}
          slots={grid}
          layout={current}
          orientation={orientation}
          labelOf={(id) => terminals.find((t) => t.id === id)?.label ?? ""}
          onDismiss={closePicker}
          onPick={(slot) => {
            closePicker();
            useTerminalsStore.getState().showInPane(workspaceId, placingSession.id, slot);
          }}
          onStartGrid={
            isLoose(placingSession.id)
              ? () => {
                  closePicker();
                  startGrid(placingSession.id);
                }
              : undefined
          }
        />
      )}

      {label.tip &&
        tipSession &&
        createPortal(
          <div
            aria-hidden
            data-testid="session-label"
            className={`${label.leaving ? "octo-fade-out" : "octo-fade-in"} pointer-events-none fixed z-[60] flex max-w-[min(420px,calc(100vw-16px))] items-baseline gap-2 whitespace-nowrap rounded-control border border-octo-border bg-octo-panel px-2 py-1 shadow-[var(--lift-float)]`}
            style={{ left: label.tip.left, top: label.tip.top }}
          >
            <span className="max-w-[16rem] shrink-0 truncate text-[12px] text-octo-ivory">
              {tipSession.label}
            </span>
            <span className="min-w-0 truncate font-mono text-[10px] text-octo-mute">{doingOf(tipSession)}</span>
            {whereOf(tipSession.id) && (
              <span data-testid="session-label-slot" className="shrink-0 font-mono text-[10px] text-octo-mute">
                · {whereOf(tipSession.id)}
              </span>
            )}
            {tipIndex < 9 && (
              <span className="shrink-0 font-mono text-[10px] text-octo-mute">· ⌘⌥{tipIndex + 1}</span>
            )}
          </div>,
          document.body,
        )}
      {closeConfirm}
    </div>
  );
}

// ─── The session menu ─────────────────────────────────────────────

interface SessionMenuProps {
  at: MenuAt;
  session: TerminalState;
  workspaceId: string;
  /** The grid's panes, in slot order (empty seats are null), also while a
   *  session is shown on its own over it. */
  slots: readonly (string | null)[];
  /** The session is on screen now (in a pane, or shown on its own). */
  onScreen: boolean;
  /** Show in pane…: the picker that asks which pane the session takes. */
  onShowInPane: () => void;
  /** *Start a new grid* with the session: only for one in no grid. */
  onStartGrid?: () => void;
  labelOf: (id: string) => string;
  /** Closing asks first (`closeAsksFirst`): the row carries an ellipsis. */
  asksFirst: boolean;
  /** Claude Code waits on the user there (the Close row's title says so). */
  waits: boolean;
  onDismiss: () => void;
  pick: (run: () => void) => () => void;
  onRename: () => void;
  /** The pairing switcher (⌘D). */
  onOpenBeside: () => void;
  onClose: () => void;
}

/**
 * A session's menu — the "…" menu the line under the tabs carried, now opened
 * from its tab (the chevron, a right-click, ⇧F10 or the context-menu key). It
 * reads the session's place: off the grid it offers Open beside (what ⌥-click
 * does, while there is room) and, with two or more panes, Show in pane…,
 * which asks which pane it takes; on screen in a pane, Open beside… asks for
 * a session to sit beside it (⌘D's pairing switcher); in the grid of a split
 * view it offers Swap with… and Leave the view. Close is by name, at the
 * foot, sage until pointed at.
 */
function SessionMenu({
  at,
  session,
  workspaceId,
  slots,
  onScreen,
  onShowInPane,
  onStartGrid,
  labelOf,
  asksFirst,
  waits,
  onDismiss,
  pick,
  onRename,
  onOpenBeside,
  onClose,
}: SessionMenuProps) {
  const openBeside = useTerminalsStore((s) => s.openBeside);
  const updateLayout = useTerminalsStore((s) => s.updateLayout);
  // Read when the menu opens: the layout and the session list, which decide
  // these answers, can't change under an open menu without closing it.
  const beside = useTerminalsStore.getState().besideAction(workspaceId);
  const replaces = useTerminalsStore.getState().besideReplaces(workspaceId);
  const slot = slots.indexOf(session.id);
  const split = slots.length > 1;
  const others = split && slot !== -1 ? slots.map((id, j) => ({ slot: j, id })).filter((o) => o.slot !== slot && o.id !== null) : [];

  return (
    <MenuSurface x={at.x} y={at.y} ariaLabel="Session actions" onDismiss={onDismiss}>
      <div className={MENU_HEADER} data-testid="session-menu">
        {session.label}
      </div>
      <button type="button" role="menuitem" data-testid="session-menu-rename" className={MENU_ITEM} onClick={pick(onRename)}>
        Rename
        <span className={MENU_HINT}>double-click</span>
      </button>
      {slot === -1 && !replaces && (
        <button
          type="button"
          role="menuitem"
          data-testid="session-menu-beside"
          title="Show this session in a pane beside the ones on screen"
          className={MENU_ITEM}
          onClick={pick(() => openBeside(workspaceId, session.id))}
        >
          Open beside
          <span className={MENU_HINT}>⌥-click</span>
        </button>
      )}
      {slot === -1 && split && (
        // Replacing a pane's session is chosen here, pane by pane: it is no
        // longer what a pick does to whichever pane had the focus.
        <button
          type="button"
          role="menuitem"
          data-testid="session-menu-show-in-pane"
          title="Choose the pane this session takes; the session there keeps running"
          className={MENU_ITEM}
          onClick={pick(onShowInPane)}
        >
          Show in pane…
          {replaces && <span className={MENU_HINT}>⌥-click</span>}
        </button>
      )}
      {onStartGrid && (
        // A second grid beside the one composed: that grid keeps every
        // session, and a click on any of its tabs shows it again (#1576).
        <button
          type="button"
          role="menuitem"
          data-testid="session-menu-start-grid"
          data-tour={tourId("run-start-grid")}
          title="A grid of its own, starting with this session; the grid on screen stays as it is"
          className={MENU_ITEM}
          onClick={pick(onStartGrid)}
        >
          Start a new grid
        </button>
      )}
      {slot !== -1 && onScreen && beside !== null && !replaces && (
        <button
          type="button"
          role="menuitem"
          data-testid="session-menu-beside"
          title="Choose a session to sit beside this one · ⌘D"
          className={MENU_ITEM}
          onClick={pick(onOpenBeside)}
        >
          Open beside…
          <span className={MENU_HINT}>⌘D</span>
        </button>
      )}
      {others.length > 0 && (
        <>
          <div className={MENU_SEP} />
          <div className={MENU_HEADER}>Swap with…</div>
          {others.map((o) => (
            <button
              key={o.slot}
              type="button"
              role="menuitem"
              data-testid={`session-menu-swap-${o.slot}`}
              className={MENU_ITEM}
              onClick={pick(() => updateLayout(workspaceId, (l) => swap(l, slot, o.slot)))}
            >
              <span className="min-w-0 truncate">{labelOf(o.id as string)}</span>
            </button>
          ))}
        </>
      )}
      {split && slot !== -1 && (
        <>
          <div className={MENU_SEP} />
          <button
            type="button"
            role="menuitem"
            data-testid="session-menu-leave"
            className={MENU_ITEM}
            onClick={pick(() => updateLayout(workspaceId, (l) => leaveView(l, slot)))}
          >
            Leave the view
            <span className={MENU_HINT}>keeps running</span>
          </button>
        </>
      )}
      <div className={MENU_SEP} />
      <button
        type="button"
        role="menuitem"
        data-testid="session-menu-close"
        title={
          session.busy
            ? "Something is running in it: you are asked before it ends"
            : waits
              ? "Claude Code is waiting on you in it: you are asked before it ends"
              : "Ends the session; it can't be reopened"
        }
        className={MENU_ITEM_ROUGE}
        onClick={pick(onClose)}
      >
        {/* The ellipsis is a promise of a second step, so it shows only when
            there is one. */}
        {asksFirst ? "Close session…" : "Close session"}
        <span className={MENU_HINT}>middle-click</span>
      </button>
    </MenuSurface>
  );
}

// ─── The slot glyph ───────────────────────────────────────────────

/** `.octo-fade-out`'s duration. */
const GLYPH_EXIT_MS = 120;

/**
 * The slot glyph's ink inside its reserved place: where the session sits in
 * the grid. It pops in (`.octo-pop-in`) when the session enters the grid, the
 * grid reaches two panes, or its slot changes, and fades out
 * (`.octo-fade-out`) when it leaves; under reduced motion it comes and goes
 * at once (the CSS primitives are still, and the exit skips its wait).
 */
function SlotGlyph({
  layout,
  orientation,
  slot,
}: {
  layout: PaneLayout;
  orientation: "side" | "stacked";
  slot: number | null;
}) {
  const [leaving, setLeaving] = useState<{ layout: PaneLayout; orientation: "side" | "stacked"; slot: number } | null>(
    null,
  );
  const last = useRef<{ layout: PaneLayout; orientation: "side" | "stacked"; slot: number } | null>(null);
  // Before paint: a leave that no click brought on (a delete landing after
  // its IPC) must not draw one frame with no glyph before the fade.
  useLayoutEffect(() => {
    if (slot !== null) {
      last.current = { layout, orientation, slot };
      setLeaving(null);
      return;
    }
    const was = last.current;
    last.current = null;
    if (!was || prefersReducedMotion()) return;
    setLeaving(was);
    const id = setTimeout(() => setLeaving(null), GLYPH_EXIT_MS);
    return () => clearTimeout(id);
  }, [layout, orientation, slot]);

  if (slot !== null) {
    return (
      <PaneLayoutIcon
        key={`${layout}-${orientation}-${slot}`}
        layout={layout}
        orientation={orientation}
        slot={slot}
        size={11}
        className="octo-pop-in"
      />
    );
  }
  if (!leaving) return null;
  return (
    <PaneLayoutIcon
      layout={leaving.layout}
      orientation={leaving.orientation}
      slot={leaving.slot}
      size={11}
      className="octo-fade-out"
    />
  );
}

// ─── Show in pane… ────────────────────────────────────────────────

interface PanePickerProps {
  at: MenuAt;
  session: TerminalState;
  /** The grid's panes, in slot order (empty seats are null). */
  slots: readonly (string | null)[];
  layout: PaneLayout;
  orientation: "side" | "stacked";
  labelOf: (id: string) => string;
  onDismiss: () => void;
  onPick: (slot: number) => void;
  /** The last row, *Start a new grid*: only for a session in no grid. */
  onStartGrid?: () => void;
}

/**
 * Show in pane…: which pane of the grid a session takes, one `PaneRows` row
 * per slot (the pairing switcher's second step lists the same). The pick puts
 * the session there; the one it replaces keeps running, off the grid. It is
 * what ⌥-click opens when four panes are full, so a pane's session is never
 * replaced without the user naming the pane.
 */
function PanePicker({
  at,
  session,
  slots,
  layout,
  orientation,
  labelOf,
  onDismiss,
  onPick,
  onStartGrid,
}: PanePickerProps) {
  return (
    <MenuSurface x={at.x} y={at.y} ariaLabel="Show in pane" onDismiss={onDismiss} widthClass="w-[248px]">
      <div className={MENU_HEADER} data-testid="pane-picker" data-tour={tourId("run-pane-picker")}>
        Show in pane
      </div>
      <PaneRows
        sessionLabel={session.label}
        slots={slots}
        layout={layout}
        orientation={orientation}
        labelOf={labelOf}
        onPick={onPick}
      />
      {onStartGrid && (
        <>
          <div className={MENU_SEP} />
          <button
            type="button"
            role="menuitem"
            data-testid="pane-picker-start-grid"
            title="A grid of its own, starting with this session; the grid on screen stays as it is"
            className={MENU_ITEM}
            onClick={onStartGrid}
          >
            Start a new grid
          </button>
        </>
      )}
      <div className={MENU_SEP} />
      <p className="px-3 pb-1 pt-2 text-[11.5px] leading-[1.5] text-octo-mute">{paneNote(session.label)}</p>
    </MenuSurface>
  );
}

// ─── The terminal ground ──────────────────────────────────────────

/** Whether the terminals sit on a dark ground now: the theme's `terminal_bg`,
 *  or on the other ground its text. Atelier's answer before the theme loads. */
export function groundIsDark(
  ground: TerminalGround,
  theme: { terminalBg: string; text: string } | null,
): boolean {
  if (!theme) return ground === "theme";
  return isDarkBackground(ground === "theme" ? theme.terminalBg : theme.text);
}

/**
 * The terminal ground toggle (spec §3.11): an icon button at the head's right
 * end that puts every session's terminal on the theme's other ground, or back.
 * The icon is the ground the terminals are on now (a moon on a dark one, a sun
 * on a light one), so it reads the same in every theme; pressed means the
 * other ground. The same choice is in Settings › Appearance.
 */
function GroundToggle({ ground, dark, onToggle }: { ground: TerminalGround; dark: boolean; onToggle: () => void }) {
  const Icon = dark ? Moon : Sun;
  return (
    <button
      type="button"
      data-line-stop
      tabIndex={-1}
      data-testid="session-ground"
      data-tour={tourId("run-terminal-ground")}
      aria-label="Terminal ground: switch to the other one"
      title="Terminal ground: switch to the other one"
      aria-pressed={ground === "other"}
      onClick={onToggle}
      className={`octo-fade-in ml-auto ${CONTROL}`}
    >
      <Icon size={15} strokeWidth={1.75} aria-hidden />
    </button>
  );
}
