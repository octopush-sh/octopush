import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { useTerminalsStore } from "../../stores/terminalsStore";
import { useAttentionStore } from "../../stores/attentionStore";
import {
  EMPTY_RUN_LAYOUT,
  evenRatios,
  focus,
  leaveView,
  paneGrid,
  paneLayoutOf,
  resolveOrientation,
  setRatios,
  splitOrientation,
  useTerminalLayoutStore,
  type GridArea,
  type RunLayout,
} from "../../stores/terminalLayoutStore";
import { PaneLayoutIcon } from "../icons/PaneLayoutIcon";
import { iconForSessionRole } from "../../lib/roleIcons";
import { ROLE_WORD } from "../../lib/sessionRole";
import { sessionDoing } from "../../lib/sessionDoing";
import { terminalCellWidth } from "../../lib/xtermTheme";
import { tourId } from "../../lib/tour/ids";
import { TerminalSlot } from "../TerminalSlot";
import { FadeSwap } from "../primitives/FadeSwap";
import { Button, FOCUS_RING, ICON_BUTTON_CLASS } from "../controls/Button";
import { PaneWaiting } from "./PaneWaiting";
import { selectListeners, sessionPort, useWorkspaceListenersStore } from "../../stores/workspaceListenersStore";
import { openServed, portUrl } from "../../lib/served";

interface Props {
  workspaceId: string;
  /** Open beside: the pairing switcher, here for the empty seat. */
  onOpenBeside: () => void;
}

const STEP = 0.05;
const FINE_STEP = 0.01;

/**
 * Run's panes (docs/superpowers/specs/2026-11-03-run-session-pair-design.md),
 * the body of the Run card (#1352, spec §3.11). One to four sit in fixed
 * positions in one 2×2 grid (`paneGrid`). A lone pane is the terminal and
 * nothing else: its session's name, state and actions are its tab's (owner
 * feedback on v0.4.169, which retired the line that repeated them). Two to
 * four are split by 1px `hairline-soft` dividers, each under a label that
 * says which session it shows; two and three side by side or stacked
 * (`resolveOrientation`), four a 2×2 grid around one shared cross. Each pane
 * is only a `TerminalSlot`: `TerminalHost` draws the session's terminal over
 * it, with the card's corner where the pane sits in one. An empty seat (at
 * most one) invites a session instead.
 *
 * While a session is shown on its own (`RunLayout.solo`: a click on a session
 * off the grid), the body is that one pane under a strip that says so and
 * leads back to the grid (`SoloStrip`). The grid is kept, not drawn: its
 * slots unmount (their terminals keep running, hidden), its tracks stay where
 * they were, so coming back is the panes fading in where they were.
 */
export function RunPanes({ workspaceId, onOpenBeside }: Props) {
  const activeId = useTerminalsStore((s) => s.getActiveId(workspaceId));
  const stored = useTerminalLayoutStore((s) => s.runByWs[workspaceId]);
  const resizing = useTerminalLayoutStore((s) => s.resizing);
  const updateLayout = useTerminalsStore((s) => s.updateLayout);
  const createBeside = useTerminalsStore((s) => s.createBeside);
  const areaRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  // A workspace seen for the first time is one pane holding whatever is active.
  const layout: RunLayout = stored ?? { ...EMPTY_RUN_LAYOUT, slots: [activeId] };
  const slots = layout.slots;
  const paired = slots.length > 1;
  const solo = layout.solo ?? null;

  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const measure = () => setWidth(el.getBoundingClientRect().width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // How two or three panes sit at this width, for the layout button: it shows
  // the layout on screen, and only this component measures the canvas.
  const split = splitOrientation(layout, width, terminalCellWidth());
  useEffect(() => {
    useTerminalLayoutStore.getState().setSplit(workspaceId, split);
  }, [workspaceId, split]);

  // A drag that never sees its release (the view drops to one pane, or Run
  // unmounts mid-drag) must not leave every PTY waiting for its size.
  useEffect(() => {
    if (!paired) return;
    return () => {
      if (!useTerminalLayoutStore.getState().resizing) return;
      useTerminalLayoutStore.getState().setResizing(false);
      document.body.style.cursor = "";
    };
  }, [paired]);

  const count = slots.length;
  // From the width and the count alone: a divider drag never flips it.
  const orientation = resolveOrientation(layout, width, terminalCellWidth());
  const grid = paneGrid(count, orientation, layout.ratios);

  const setRatio = (index: number, r: number) =>
    updateLayout(workspaceId, (l) => {
      const even = evenRatios(l.slots.length);
      const base = l.ratios.length === even.length ? l.ratios : even;
      return setRatios(l, base.map((x, i) => (i === index ? r : x)));
    });

  // A divider captures the pointer for the drag; `resizing` makes the panes
  // refit on frames and tell their PTYs the size only on release.
  const drag = (on: boolean, axis: "x" | "y" = "x") => {
    useTerminalLayoutStore.getState().setResizing(on);
    document.body.style.cursor = on ? (axis === "x" ? "col-resize" : "row-resize") : "";
  };

  // Sizes glide on the standard clock, except while a divider is dragged: the
  // panes through their grid tracks, the dividers along with them.
  const glide = (props: string[]) =>
    resizing ? undefined : props.map((p) => `${p} var(--dur-standard) var(--ease-octo)`).join(", ");
  const fr = (t: [number, number]) => `${t[0]}fr ${t[1]}fr`;

  return (
    <div
      ref={areaRef}
      data-orientation={orientation}
      className="relative grid h-full w-full min-w-0"
      style={{
        gridTemplateColumns: fr(grid.columns),
        gridTemplateRows: fr(grid.rows),
        transition: glide(["grid-template-columns", "grid-template-rows"]),
      }}
    >
      {!solo && grid.dividers.map((d) => {
        const at = layout.ratios[d.ratio] ?? 0.5;
        const x = d.axis === "x";
        const onKey = (e: React.KeyboardEvent) => {
          const step = e.shiftKey ? FINE_STEP : STEP;
          const back = x ? "ArrowLeft" : "ArrowUp";
          const fwd = x ? "ArrowRight" : "ArrowDown";
          if (e.key === back) setRatio(d.ratio, at - step);
          else if (e.key === fwd) setRatio(d.ratio, at + step);
          else return;
          e.preventDefault();
        };
        return (
          <div
            key={d.ratio}
            role="separator"
            tabIndex={0}
            aria-orientation={x ? "vertical" : "horizontal"}
            aria-label="Resize the panes"
            aria-valuenow={Math.round(at * 100)}
            aria-valuemin={20}
            aria-valuemax={80}
            title="Drag to resize · Double-click to even"
            data-tour={d.ratio === 0 ? tourId("run-pane-divider") : undefined}
            data-testid={`run-pane-divider-${d.ratio}`}
            data-axis={d.axis}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture?.(e.pointerId);
              drag(true, d.axis);
            }}
            onPointerMove={(e) => {
              const r = areaRef.current?.getBoundingClientRect();
              if (!resizing || !r) return;
              if (x && r.width > 0) setRatio(d.ratio, (e.clientX - r.left) / r.width);
              if (!x && r.height > 0) setRatio(d.ratio, (e.clientY - r.top) / r.height);
            }}
            onPointerUp={() => drag(false)}
            onPointerCancel={() => drag(false)}
            onKeyDown={onKey}
            onDoubleClick={() => setRatio(d.ratio, 0.5)}
            // A 1px hairline with a wider, invisible grip around it. The
            // TerminalHost frames paint over the Run canvas, so the divider
            // lifts itself (and its grip) above them.
            className={`group absolute z-10 bg-octo-hairline-soft focus-visible:outline-none ${
              x ? "cursor-col-resize" : "cursor-row-resize"
            }`}
            style={
              x
                ? { left: `calc(${d.at * 100}% - 0.5px)`, top: pct(d.from), width: 1, height: pct(d.to - d.from), transition: glide(["left", "top", "height"]) }
                : { top: `calc(${d.at * 100}% - 0.5px)`, left: pct(d.from), height: 1, width: pct(d.to - d.from), transition: glide(["left", "top", "width"]) }
            }
          >
            <span
              aria-hidden
              className={`absolute transition-colors duration-[180ms] group-hover:bg-[var(--brass-faint)] group-focus-visible:bg-[var(--brass-ghost)] ${
                x ? "inset-y-0 -left-[3px] -right-[3px]" : "inset-x-0 -top-[3px] -bottom-[3px]"
              }`}
            />
          </div>
        );
      })}
      {solo !== null ? (
        <div
          key="solo"
          data-testid="run-pane-solo"
          className="flex min-h-0 min-w-0 flex-col overflow-hidden"
          style={{ gridColumn: "1 / 3", gridRow: "1 / 3" }}
        >
          <SoloStrip
            count={count}
            layout={paneLayoutOf(count, orientation)}
            orientation={orientation}
            onBack={() => useTerminalsStore.getState().backToGrid(workspaceId)}
          />
          <div className="relative min-h-0 flex-1">
            <TerminalSlot mode="run" terminalId={solo} radius={paneCorners(WHOLE)} />
          </div>
        </div>
      ) : slots.map((id, i) => (
        <div
          key={i}
          data-testid={`run-pane-${i}`}
          className="flex min-h-0 min-w-0 flex-col overflow-hidden"
          style={{
            gridColumn: grid.areas[i].column.join(" / "),
            gridRow: grid.areas[i].row.join(" / "),
            ...paneInset(grid.areas[i]),
          }}
        >
          {/* A lone pane needs no label: its tab names it. */}
          {paired && (
            <PaneLabel
              workspaceId={workspaceId}
              slot={i}
              terminalId={id}
              focused={i === layout.focused}
              onFocus={() => updateLayout(workspaceId, (l) => focus(l, i))}
              onLeave={() => updateLayout(workspaceId, (l) => leaveView(l, i))}
            />
          )}
          <div className="relative min-h-0 flex-1">
            {id === null && !paired ? null : id === null ? (
              <EmptySeat
                onOpen={() => {
                  updateLayout(workspaceId, (l) => focus(l, i));
                  onOpenBeside();
                }}
                onCreate={() => createBeside(workspaceId).catch(console.error)}
              />
            ) : (
              <TerminalSlot mode="run" terminalId={id} radius={paneCorners(grid.areas[i])} />
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

const pct = (f: number) => `${f * 100}%`;

/** The whole body: where a session shown on its own sits. */
const WHOLE: GridArea = { column: [1, 3], row: [1, 3] };

/**
 * The strip over a session shown on its own (a click on a session that is not
 * in the grid, while the grid has two or more panes): it says the view is
 * outside the grid and leads back to it. A 28px line on the terminal ground,
 * like a split view's pane label, so it reads as the top of the pane. The
 * way back is a ghost button with the grid's own glyph (`⌘[`, the Mac's
 * Back, which also goes back from the keyboard).
 */
export function SoloStrip({
  count,
  layout,
  orientation,
  onBack,
}: {
  count: number;
  layout: ReturnType<typeof paneLayoutOf>;
  orientation: "side" | "stacked";
  onBack: () => void;
}) {
  const kept = count === 1 ? "your pane waits in the grid" : `your ${count} panes wait in the grid`;
  return (
    <div
      data-testid="run-solo-strip"
      data-tour={tourId("run-solo-strip")}
      className="octo-rise-in flex h-7 shrink-0 items-center gap-2 border-b border-octo-hairline-soft bg-octo-terminal-bg pl-3 pr-1"
    >
      {/* The words are the status; the button beside them is not part of it. */}
      <span role="status" className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0 text-[12.5px] font-medium text-octo-ivory">Shown on its own</span>
        <span data-testid="run-solo-kept" className="min-w-0 truncate text-[12.5px] text-octo-mute">
          · {kept}
        </span>
      </span>
      <Button
        variant="ghost"
        size="sm"
        kbd="⌘["
        title="Back to the grid · ⌘["
        aria-keyshortcuts="Meta+["
        data-testid="run-solo-back"
        tour={tourId("run-solo-back")}
        onClick={onBack}
      >
        <PaneLayoutIcon layout={layout} orientation={orientation} />
        Back to the grid
      </Button>
    </div>
  );
}

/** A pane's margins in its grid area: half a pixel to each divider it touches
 *  (any grid line but the outer ones, 1 and 3). */
function paneInset({ column, row }: GridArea): React.CSSProperties {
  const px = (line: number) => (line === 2 ? "0.5px" : 0);
  return { marginLeft: px(column[0]), marginRight: px(column[1]), marginTop: px(row[0]), marginBottom: px(row[1]) };
}

/** The card's inner corner: its 12px radius inside its 1px border. */
const CARD_INNER_RADIUS = "calc(var(--radius-card) - 1px)";

/**
 * The corners a pane's terminal rounds: the card's bottom corners, where the
 * pane reaches them (its area ends on the last grid line, 3). The head holds
 * the card's top corners, so no pane ever reaches those. Undefined for a pane
 * that touches no corner.
 */
export function paneCorners({ column, row }: GridArea): string | undefined {
  if (row[1] !== 3) return undefined;
  const left = column[0] === 1;
  const right = column[1] === 3;
  if (!left && !right) return undefined;
  return `0 0 ${right ? CARD_INNER_RADIUS : "0"} ${left ? CARD_INNER_RADIUS : "0"}`;
}

/**
 * The empty seat Open beside leaves when every session is already on screen
 * (also Talk's seat before it holds a session). A click anywhere opens the
 * pairing switcher for it; the CTA opens a new session straight into it.
 */
export function EmptySeat({
  onOpen,
  onCreate,
  mode = "run",
}: {
  onOpen: () => void;
  onCreate: () => void;
  mode?: "run" | "talk";
}) {
  return (
    <div
      data-testid={`${mode}-empty-seat`}
      data-tour={mode === "run" ? tourId("run-empty-seat") : undefined}
      // In Talk, ⌘D closes the seat rather than filling it.
      title={mode === "run" ? "Choose a session for this seat · ⌘D" : "Choose a session for this seat"}
      onClick={onOpen}
      className="octo-fade-in flex h-full w-full cursor-pointer flex-col items-center justify-center gap-2.5 px-6 text-center"
    >
      <span className="octo-label">Beside</span>
      <p className="m-0 font-serif text-[17px] leading-[1.3] text-octo-ivory">Bring a session alongside.</p>
      <Button
        variant="ghost"
        icon={Plus}
        data-testid={`${mode}-empty-seat-new`}
        className="mt-1"
        onClick={(e) => {
          e.stopPropagation();
          onCreate();
        }}
      >
        Open a new session here
      </Button>
    </div>
  );
}

interface LabelProps {
  workspaceId: string;
  slot: number;
  terminalId: string | null;
  focused: boolean;
  onFocus: () => void;
  onLeave: () => void;
}

/**
 * A pane's label in a split view: which session the pane shows, the one thing
 * the tabs can't say (a tab is a session, not a place on screen). A 28px line
 * on the theme's terminal ground, between the card's head and the terminal
 * (the terminal ground toggle changes only xterm, never this line). Left to
 * right: the role icon, the name (ivory on the focused pane, sage on the
 * others), "· waiting on permission" while Claude Code's hooks say the
 * session waits on the user there, and the minus that takes the pane off
 * screen. A press anywhere on it focuses its pane. Everything else a session
 * has (its state in words, its ⌘⌥N, rename, its menu, Close) lives on its
 * tab, once.
 *
 * A pane has no `×`. Leaving the view keeps the session running, and `×`
 * reads as "close" everywhere else: closing lives in the tab's menu, by name.
 */
function PaneLabel({ workspaceId, slot, terminalId, focused, onFocus, onLeave }: LabelProps) {
  const terminals = useTerminalsStore((s) => s.getTerminals(workspaceId));
  const setup = useTerminalsStore((s) => (terminalId ? s.setupByTerminal[terminalId] : undefined));
  const stopped = useAttentionStore((s) => (terminalId ? terminalId in s.stoppedByTerminal : false));
  const session = terminals.find((t) => t.id === terminalId) ?? null;
  const Icon = iconForSessionRole(session?.role ?? "shell");
  const doing = session ? sessionDoing(session, { setup, stopped }).text : null;
  const listeners = useWorkspaceListenersStore(selectListeners(workspaceId));
  const served = session?.role === "dev" ? sessionPort(listeners, session.id) : null;

  return (
    <div
      data-testid={`run-pane-caption-${slot}`}
      data-tour={slot === 0 ? tourId("run-pane-caption") : undefined}
      data-focused={focused ? "true" : "false"}
      // A press anywhere on the label focuses its pane, as a press in the
      // terminal does; the minus is the one control on it.
      onClick={onFocus}
      className={`octo-rise-in flex h-7 shrink-0 cursor-default items-center gap-2 border-b border-octo-hairline-soft bg-octo-terminal-bg pl-3 pr-1 transition-shadow duration-[var(--dur-standard)] ${
        // The line under the focused pane's label says which pane has the
        // focus: there is more than one to tell apart here.
        focused ? "shadow-[inset_0_-1px_0_var(--color-octo-border-strong)]" : ""
      }`}
    >
      {session ? (
        <>
          <span title={ROLE_WORD[session.role]} data-testid={`run-pane-role-${slot}`} className="flex shrink-0">
            <Icon
              size={13}
              strokeWidth={1.75}
              aria-hidden
              className={`transition-colors duration-[var(--dur-standard)] ${
                focused ? "text-octo-ivory" : "text-octo-mute"
              }`}
            />
          </span>
          <FadeSwap swapKey={session.id} className="flex min-w-0 shrink items-center">
            <span
              data-testid={`run-pane-name-${slot}`}
              title={doing ? `${session.label} · ${doing}` : session.label}
              className={`min-w-0 truncate text-[12.5px] font-medium transition-colors duration-[var(--dur-standard)] ${
                focused ? "text-octo-ivory" : "text-octo-sage"
              }`}
            >
              {session.label}
            </span>
          </FadeSwap>
          {served !== null && (
            <button
              type="button"
              data-testid={`run-pane-port-${slot}`}
              title={`Open ${portUrl(served)} in your browser`}
              aria-label={`Open ${portUrl(served)} in your browser`}
              onClick={(e) => {
                e.stopPropagation();
                void openServed(served);
              }}
              className={`octo-fade-in octo-tabular shrink-0 rounded px-0.5 font-mono text-[11px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
            >
              :{served}
            </button>
          )}
          <PaneWaiting
            compact
            terminalId={terminalId}
            tour={slot === 0 ? tourId("run-pane-waiting") : undefined}
          />
          <span className="flex-1" />
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-octo-mute">Empty seat</span>
      )}
      <button
        type="button"
        aria-label="Leave the view"
        title="Leave the view · the session keeps running"
        data-testid={`run-pane-leave-${slot}`}
        onClick={(e) => {
          e.stopPropagation();
          onLeave();
        }}
        className={ICON_BUTTON_CLASS}
      >
        <Minus size={15} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}
