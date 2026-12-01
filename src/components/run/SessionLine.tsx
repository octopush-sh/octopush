import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, List, Moon, Plus, Sun } from "lucide-react";
import { DndContext, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, horizontalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { RUN_PANES, moveSession, useTerminalsStore } from "../../stores/terminalsStore";
import {
  PANE_LAYOUT_COUNT,
  choosePaneLayout,
  maxPaneCount,
  paneLayoutOf,
  setOrientation,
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
import { sessionDoing } from "../../lib/sessionDoing";
import { describeSetup } from "../../lib/setupRun";
import { MENU_HEADER, MENU_ITEM, MENU_SEP } from "../../lib/menuStyles";
import { tourId } from "../../lib/tour/ids";
import { dur, ease } from "../../lib/tokens";
import { MenuSurface } from "../MenuSurface";
import { PaneLayoutIcon } from "../icons/PaneLayoutIcon";
import { FOCUS_RING, ICON_BUTTON_CLASS } from "../controls/Button";

interface Props {
  workspaceId: string;
  /** Opens the ⌘⌥K switcher: the `+N` cell and the narrow line's one button. */
  onOpenSwitcher: () => void;
}

// ─── What fits ────────────────────────────────────────────────────

/** Most session cells the line shows; past it the last one reads `+N`. */
export const MAX_CELLS = 8;

/** A session cell without its name: 26px (spec §3.11). */
const CELL_PX = 26;
/** A control of the line that is not a session (`+`, the layout button, the
 *  folded line's list button): the 28px icon button of spec §3.8. */
const CONTROL_PX = 28;
const GAP_PX = 2;
/** The `+N` cell (mono 11px, two digits). */
const MORE_PX = 34;
/** The folded line's `N sessions` button (mono 11px, two digits). */
const SESSIONS_PX = 88;
/** The controls after the cells, at the line's right end: the terminal ground
 *  toggle and the layout button. */
const TAIL_PX = [CONTROL_PX, CONTROL_PX];

/** The root's padding each side: room inside its clip for the one focus ring
 *  (1.5px, 2px off the control). Not room for cells. */
export const LINE_PAD_PX = 4;

/** Most cells that carry their session's name (spec §4.2: "cells gain the
 *  session name while four or fewer fit, then shed to icons"). */
export const NAMED_MAX = 4;
/** A name longer than this many characters truncates in its cell. */
const NAME_MAX_CH = 16;
/** One character of a name in mono 11.5px: JetBrains Mono's advance is 0.6em. */
const NAME_CH_PX = 6.9;
/** A named cell around its name: 9px each side, the 13px icon and a 6px gap. */
const NAMED_FRAME_PX = 9 + 13 + 6 + 9;

/**
 * The sessions that get a cell, in session order. Up to `capacity` all do;
 * past it the last place is the `+N` cell, so one fewer do, and the focused
 * session keeps a cell even when it sits beyond them (the line must always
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

/** What the line shows at a given width. `+` and the layout button always do. */
export interface LinePlan {
  /** Every session's cell, only the focused session's, or none: the last
   *  rung, where the list button is the whole line. */
  cells: "all" | "focused" | "none";
  /** The button that opens ⌘⌥K: `+N` after the cells, or the folded line's
   *  `N sessions`, which becomes a list icon when that is all that fits. */
  counter: "none" | "more" | "sessions" | "list";
  /** Every cell carries its session's name beside the icon: the first rung,
   *  for four sessions or fewer. Left out on the rungs below it. */
  named?: true;
}

/** Atoms laid in a row with the line's gap between them. */
const row = (...atoms: number[]) => atoms.reduce((sum, w) => sum + w, 0) + Math.max(0, atoms.length - 1) * GAP_PX;

/** A cell's width with its session's name: the name truncates past
 *  `NAME_MAX_CH` characters, so a long one costs no more than that. */
export function namedCellWidth(label: string): number {
  return Math.ceil(NAMED_FRAME_PX + Math.min([...label].length, NAME_MAX_CH) * NAME_CH_PX);
}

/** The line's width with `cells` icon cells (and the `+N` cell), beside its
 *  fixed parts: `+` after the cells and the layout button at the right end. */
export function lineWidth(cells: number, hasMore: boolean): number {
  return row(...Array<number>(cells).fill(CELL_PX), ...(hasMore ? [MORE_PX] : []), CONTROL_PX, ...TAIL_PX);
}

/** The line's width with a named cell for each of `labels`. */
export function namedLineWidth(labels: readonly string[]): number {
  return row(...labels.map(namedCellWidth), CONTROL_PX, ...TAIL_PX);
}

/**
 * The line's floor: the fold button as an icon, the focused session's cell,
 * `+`, the ground toggle and the layout button, plus the root's padding each
 * side. The line is
 * the head of the Run card (#1352), so this is its own floor rather than a
 * track reserved beside the mode switcher.
 */
export const LINE_FLOOR_PX = row(CONTROL_PX, CELL_PX, CONTROL_PX, ...TAIL_PX) + 2 * LINE_PAD_PX;

/**
 * The line's last rung: the list button alone, plus the root's padding. On a
 * row too narrow for the floor the line keeps this much, so switching is
 * never lost to a narrow canvas: ⌘⌥K lists every session and opens a new one.
 */
export const LINE_LAST_PX = CONTROL_PX + 2 * LINE_PAD_PX;

/**
 * The line on its demotion ladder: it sheds whole atoms, never half of one.
 * Four sessions or fewer carry their names while every named cell fits; then
 * the cells shed their names to icons. Too narrow for every icon, they fold
 * from the left into one `N sessions` button that opens ⌘⌥K; narrower still
 * that button is a list icon beside the focused session's cell, `+` and the
 * layout button. Narrower than those, the list button is all that is left,
 * and it never goes. An unmeasured track (jsdom, a hidden canvas) decides
 * nothing, and the cells stay, named where they may be.
 */
export function planLine(
  available: number,
  cells: number,
  hasMore: boolean,
  labels: readonly string[] = [],
): LinePlan {
  const nameable = !hasMore && labels.length > 0 && labels.length === cells && cells <= NAMED_MAX;
  if (nameable && (available <= 0 || namedLineWidth(labels) <= available)) {
    return { cells: "all", counter: "none", named: true };
  }
  if (available <= 0 || lineWidth(cells, hasMore) <= available) {
    return { cells: "all", counter: hasMore ? "more" : "none" };
  }
  if (row(SESSIONS_PX, CELL_PX, CONTROL_PX, ...TAIL_PX) <= available) {
    return { cells: "focused", counter: "sessions" };
  }
  if (LINE_FLOOR_PX - 2 * LINE_PAD_PX <= available) {
    return { cells: "focused", counter: "list" };
  }
  return { cells: "none", counter: "list" };
}

// ─── The instant label ────────────────────────────────────────────

interface Tip {
  id: string;
  /** Viewport coordinates of the label's top-left corner. */
  left: number;
  top: number;
}

/** A pointer crossing the 2px between two cells must not blink the label. */
const TIP_GRACE_MS = 80;
/** `.octo-fade-out`'s duration. */
const TIP_EXIT_MS = 120;

/** The one label under the line: where it is and whether it is fading out. */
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
    // Under the cell, from its left edge: the line starts at the card's left,
    // so a label hung from the cell's right would run off toward the rail.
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
  // a click on the cell itself, whose pane is about to answer.
  const open = tip !== null;
  useEffect(() => {
    if (!open) return;
    window.addEventListener("click", dismiss, true);
    return () => window.removeEventListener("click", dismiss, true);
  }, [open, dismiss]);

  return { tip, leaving, show, hide, dismiss };
}

// ─── Drag to reorder ──────────────────────────────────────────────

interface SortableCellProps {
  id: string;
  /** A folded line shows one cell, which has nowhere to go. */
  disabled: boolean;
  /** The cell carries its session's name, so its width is its content's. */
  named: boolean;
  tour?: string;
  onMouseEnter: (el: HTMLElement) => void;
  onMouseLeave: () => void;
  children: ReactNode;
}

/**
 * A cell's 26px box, draggable along the line. It moves by a horizontal
 * translation only, on the house curve; the cell it is dragged over makes
 * room. A press that travels under 5px is still a click.
 */
function SortableCell({ id, disabled, named, tour, onMouseEnter, onMouseLeave, children }: SortableCellProps) {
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
      data-testid={`session-cell-box-${id}`}
      data-dragging={isDragging ? "true" : undefined}
      style={{ transform: CSS.Translate.toString(transform && { ...transform, y: 0 }), transition }}
      className={`octo-fade-in relative h-[26px] shrink-0 ${named ? "" : "w-[26px]"} ${
        isDragging ? "z-[1] cursor-grabbing rounded-control bg-octo-panel-2" : ""
      }`}
      {...listeners}
      onMouseEnter={(e) => onMouseEnter(e.currentTarget)}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>
  );
}

// ─── The line ─────────────────────────────────────────────────────

const LAYOUTS: { value: PaneLayout; label: string; hint?: string }[] = [
  { value: "one", label: "One pane" },
  { value: "two-side", label: "Two, side by side", hint: "⌘D" },
  { value: "two-stacked", label: "Two, stacked" },
  { value: "three", label: "Three" },
  { value: "four", label: "Four" },
];

/** A control of the line that is not a session (`+`, the layout button): the
 *  28px icon button. */
const CONTROL = ICON_BUTTON_CLASS;

/** The buttons that stand for sessions without a cell: `+N`, `N sessions`. */
const COUNTER = `octo-fade-in relative flex h-7 min-w-7 shrink-0 items-center justify-center whitespace-nowrap rounded-control px-1.5 font-mono text-[11px] text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`;

/** A session cell: 26px, 6px corner; ivory on `bg` while in a pane (spec §3.11). */
const CELL = `flex h-[26px] items-center rounded-control transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING}`;

/**
 * Run's session line — the head of the Run card (#1352, spec §3.11; it was
 * the mode band's right track), the navigation for open terminals (it
 * replaced the 44px rail on the canvas's left and the band's one-session
 * anchor).
 *
 * One 26px cell per session, in session order; with four sessions or fewer,
 * while they fit, each cell carries its session's name in mono beside the
 * icon. Each fact has one channel:
 *
 *  - **the icon** is the session's role (`iconForSessionRole`), and flips to
 *    its ⌘⌥N number while ⌥ is held;
 *  - **the cell's ink** is presence: ivory on `bg` in a pane, mute off screen;
 *  - **the underline's colour** is focus (brass: the focused pane's session,
 *    the line's only brass besides attention);
 *  - **the underline's motion** is work: it marches while a command runs —
 *    sage, or brass on the focused session;
 *  - **a static brass dot** is a session that rang or waits on the user while
 *    it isn't the one in focus.
 *
 * Hover or keyboard focus puts an instant label under a cell — name, what it
 * is doing, its jump key — with no actions: a session's actions live on its
 * pane's caption. Dragging a cell along the line reorders the sessions
 * (`reorderTerminals`), and ⌘⌥N follows. After the cells: `+`; at the right
 * end, the view's controls: the terminal ground toggle and the layout button.
 */
export function SessionLine({ workspaceId, onOpenSwitcher }: Props) {
  const terminals = useTerminalsStore((s) => s.getTerminals(workspaceId));
  const focusedId = useTerminalsStore((s) => s.getActiveId(workspaceId));
  const setActive = useTerminalsStore((s) => s.setActive);
  const openBeside = useTerminalsStore((s) => s.openBeside);
  const createTerminal = useTerminalsStore((s) => s.createTerminal);
  const updateLayout = useTerminalsStore((s) => s.updateLayout);
  const reorderTerminals = useTerminalsStore((s) => s.reorderTerminals);
  const setupByTerminal = useTerminalsStore((s) => s.setupByTerminal);
  const layout = useTerminalLayoutStore((s) => s.runByWs[workspaceId]);
  const split = useTerminalLayoutStore((s) => s.splitByWs[workspaceId]);
  const flag = useAttentionStore((s) => s.flagsByWs[workspaceId]);
  // Hook waits are per session, so every blocked cell is marked, not only the
  // one that pinged last.
  const waits = useAttentionStore((s) => s.waitsByTerminal);
  const peek = useModifierPeek();
  const label = useInstantLabel();
  const ground = useTerminalPrefs((s) => s.ground);
  const toggleGround = useTerminalPrefs((s) => s.toggleGround);
  const theme = useThemeStore((s) => s.theme);

  const rootRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  // Right-aligned under the button; the menu clamps to the viewport.
  const layoutMenu = useAnchoredMenu((r) => ({ x: r.right - 224, y: r.bottom + 6 }));
  // A cell focused by a press is being clicked, not read: only keyboard focus
  // opens the label, and a label the keyboard opened outlives the pointer.
  const pressed = useRef(false);
  const keyboardId = useRef<string | null>(null);
  // Past 5px a press is a drag; dnd-kit then swallows the click that ends it.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  // The row's width is set by the Run card, never by this content, so
  // folding the cells can't feed back into the measurement. The root's
  // padding (room for a focus ring inside its clip) is not room for cells.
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

  const shownIds = layout?.slots ?? [focusedId];
  const ringingId = flag?.kind === "terminal" ? (flag.terminalId ?? null) : null;
  /** Rang, or Claude Code waits, in a session that isn't the one in focus. */
  const marked = (id: string) => id !== focusedId && (!!waits[id] || ringingId === id);

  const ids = terminals.map((t) => t.id);
  const all = visibleSessions(ids, focusedId);
  const shownLabels = all.shown.map((id) => terminals.find((t) => t.id === id)?.label ?? "");
  const plan = planLine(available, all.shown.length, all.more > 0, shownLabels);
  const named = plan.named === true;
  const folded = plan.cells !== "all";
  /** The last rung: the list button is the whole line. */
  const bare = plan.cells === "none";
  const cellIds =
    plan.cells === "all" ? all.shown : plan.cells === "focused" ? all.shown.filter((id) => id === focusedId) : [];
  const cells = terminals.filter((t) => cellIds.includes(t.id));
  const uncelled = terminals.filter((t) => !cellIds.includes(t.id));
  const uncelledMarked = uncelled.some((t) => marked(t.id));
  // The tour points at the first marked waiting session, wherever it shows.
  const firstWaitingId = terminals.find((t) => waits[t.id] && t.id !== focusedId)?.id ?? null;
  const waitingTourOnCounter = firstWaitingId !== null && !cellIds.includes(firstWaitingId);
  // One tab stop for the whole line: the focused session's cell, else the
  // first control there is. Arrow keys travel from there.
  const stopId = cells.some((t) => t.id === focusedId) ? focusedId : (cells[0]?.id ?? null);
  const stopsOnCounter = stopId === null && plan.counter !== "none";
  const stopsOnNew = stopId === null && !stopsOnCounter;

  const count = layout?.slots.length ?? 1;
  const orientation = split ?? (layout?.orientation === "stacked" ? "stacked" : "side");
  const current = paneLayoutOf(count, orientation);
  const reachable = maxPaneCount(terminals.length, RUN_PANES);
  const automatic = (layout?.orientation ?? "auto") === "auto";

  /** Click: focus the session's pane, or show it in the focused one.
   *  ⌥-click: open it beside (a new pane up to four, then the focused one). */
  const activate = (id: string, beside: boolean) => {
    if (beside) openBeside(workspaceId, id);
    else setActive(workspaceId, id);
  };

  /** A cell dropped on another takes its place in the session order, among
   *  every session (cells or not), so ⌘⌥N follows what the line shows. */
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    reorderTerminals(workspaceId, moveSession(ids, String(active.id), String(over.id))).catch(console.error);
  };

  /** Roving focus across every control of the line. */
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

  /** What a cell's session is doing: the label's words, and the cell's name.
   *  A session that rang says so, since its dot alone is only a colour. */
  const doingOf = (t: (typeof terminals)[number]) => {
    const wait = waits[t.id];
    const doing = sessionDoing(t, { wait: wait?.reason, setup: setupByTerminal[t.id] }).text;
    return !wait && ringingId === t.id && t.id !== focusedId ? `${doing} · rang` : doing;
  };

  // The label is measured once, against its cell: when the line may have
  // moved under it (the panes changed and the Companion folded, the band
  // resized, another session took the focus, a session opened or closed and
  // the cells shifted), it goes rather than point at where the cell used to be.
  const dismissLabel = label.dismiss;
  const idsKey = ids.join("\n");
  useEffect(() => dismissLabel(), [dismissLabel, count, available, focusedId, idsKey]);

  // The layout button sheds on the last rung: its menu goes with it rather
  // than hang from nothing, and doesn't come back when the button does.
  const layoutOpen = layoutMenu.menu !== null;
  const closeLayout = layoutMenu.close;
  useEffect(() => {
    if (bare && layoutOpen) closeLayout();
  }, [bare, layoutOpen, closeLayout]);

  // A cell that left the line under the pointer never reports the pointer
  // leaving, so the label goes with its cell.
  const tipSession = label.tip ? cells.find((t) => t.id === label.tip?.id) : undefined;
  const tipIndex = tipSession ? ids.indexOf(tipSession.id) : -1;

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
        {cells.map((t) => {
          const i = ids.indexOf(t.id);
          const focused = t.id === focusedId;
          const shown = shownIds.includes(t.id);
          const Icon = iconForSessionRole(t.role);
          const jump = i < 9 ? `⌘⌥${i + 1}` : null;
          const setup = setupByTerminal[t.id];
          const wait = waits[t.id];
          const name = `${t.label} — ${doingOf(t)}${jump ? ` · ${jump}` : ""}`;

          return (
            <SortableCell
              key={t.id}
              id={t.id}
              disabled={folded}
              named={named}
              tour={setup ? tourId("run-setup-session") : undefined}
              onMouseEnter={(el) => label.show(t.id, el)}
              onMouseLeave={() => {
                if (keyboardId.current !== t.id) label.hide(t.id);
              }}
            >
              <button
                type="button"
                role="tab"
                data-line-stop
                aria-selected={focused}
                aria-current={shown ? "true" : undefined}
                tabIndex={t.id === stopId ? 0 : -1}
                data-testid={`session-cell-${t.id}`}
                data-shown={shown ? "true" : "false"}
                // The demo hovers the focused session's cell for its label.
                data-tour={focused ? tourId("run-session-cell") : undefined}
                // No native `title`: the instant label opens on the same hover
                // (and on keyboard focus) with the same text, and it is
                // `aria-hidden` because this name already says it.
                aria-label={name}
                onPointerDown={() => {
                  pressed.current = true;
                }}
                onClick={(e) => {
                  pressed.current = false;
                  activate(t.id, e.altKey);
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  activate(t.id, e.altKey);
                }}
                onFocus={(e) => {
                  if (pressed.current) {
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
                className={`${CELL} ${named ? "gap-1.5 px-[9px]" : "w-[26px] justify-center"} ${
                  shown ? "bg-octo-bg text-octo-ivory" : "text-octo-mute hover:bg-octo-panel-2 hover:text-octo-ivory"
                }`}
              >
                {/* The icon's 13px slot holds the number while ⌥ is held, so
                    a name beside it never shifts. */}
                {peek && i < 9 ? (
                  <span className="octo-tabular w-[13px] shrink-0 text-center font-mono text-[10.5px]">{i + 1}</span>
                ) : (
                  <Icon size={13} strokeWidth={1.75} aria-hidden className="shrink-0" />
                )}
                {named && (
                  <span
                    data-testid={`session-name-${t.id}`}
                    className="max-w-[16ch] truncate font-mono text-[11.5px] leading-none"
                  >
                    {t.label}
                  </span>
                )}
              </button>

              {/* The underline — a reserved 2px slot, so no state shifts the
                  icon. Its colour is focus, its motion is work: the two never
                  compete, and a busy session never turns its icon brass. */}
              <span
                aria-hidden
                data-testid={`session-underline-${t.id}`}
                data-focus={focused ? "true" : "false"}
                data-busy={t.busy ? "true" : "false"}
                // Classes, not inline styles: the colour is a token either way.
                className={`pointer-events-none absolute bottom-px h-0.5 rounded-[1px] ${
                  named ? "left-[9px] right-[9px]" : "left-[6px] right-[6px]"
                } ${
                  t.busy
                    ? `rail-bar-running-x ${
                        focused ? "[--rail-bar:var(--color-octo-brass)]" : "[--rail-bar:var(--color-octo-sage)]"
                      }`
                    : `transition-colors duration-[var(--dur-quick)] ${focused ? "bg-octo-brass" : "bg-transparent"}`
                }`}
              />

              {/* Rang, or waiting, while it isn't in focus. Static, not
                  pulsing: inside Run the mode switcher's pulse has already
                  handed off, and one attention scope gets one pulse. */}
              {marked(t.id) && (
                <span
                  data-testid={`session-bell-${t.id}`}
                  data-tour={t.id === firstWaitingId ? tourId("run-session-waiting") : undefined}
                  className="octo-pop-in pointer-events-none absolute right-0.5 top-0.5 h-[5px] w-[5px] rounded-full bg-octo-brass"
                  title={
                    wait
                      ? "Claude Code is waiting on you in this session"
                      : "This session rang while you were elsewhere"
                  }
                />
              )}

              {/* A failed setup script: static rouge, the workspace still works. */}
              {setup?.status === "failed" && (
                <span
                  data-testid={`session-setup-failed-${t.id}`}
                  className="octo-pop-in pointer-events-none absolute left-0.5 top-0.5 h-[5px] w-[5px] rounded-full bg-octo-rouge"
                  title={describeSetup(setup)}
                />
              )}
            </SortableCell>
          );
        })}
      </div>
      </SortableContext>
      </DndContext>

      {plan.counter === "more" &&
        counter(`+${all.more}`, `${all.more} more sessions`, `${all.more} more sessions · ⌘⌥K`)}

      {!bare && (
        <>
          <button
            type="button"
            data-line-stop
            tabIndex={stopsOnNew ? 0 : -1}
            data-testid="session-new"
            aria-label="Open a new session"
            title="Open a new session"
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
            {tipIndex < 9 && (
              <span className="shrink-0 font-mono text-[10px] text-octo-mute">· ⌘⌥{tipIndex + 1}</span>
            )}
          </div>,
          document.body,
        )}
    </div>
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
