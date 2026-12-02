import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { History, NotebookPen, PanelLeft, PanelRight, type LucideIcon } from "lucide-react";
import { ModeSwitcher } from "./ModeSwitcher";
import { RunsTray } from "./RunsTray";
import { FadeSwap } from "./primitives/FadeSwap";
import { Button, IconAction } from "./controls/Button";
import { useHistoryStore } from "../stores/historyStore";
import { useUpgradeStore } from "../stores/upgradeStore";
import { useScratchpadStore } from "../stores/scratchpadStore";
import { useEntitlement } from "../hooks/useEntitlement";
import type { WorkspaceMode } from "../lib/modes";
import { tourId } from "../lib/tour/ids";
import { measureBar } from "../lib/barFloor";
import { WINDOW_CONTROLS_ROOM } from "../lib/windowControls";

/** The mode's one action on the bar (spec §4.1): Talk `New chat`, Direct
 *  `Import crew`. Review has none: Accept all stays in its own toolbar, next
 *  to the diff (owner, 2026-11-30). Run has none since the owner's feedback
 *  on v0.4.169: the session tabs' `+` is its one "New session". */
export interface ModeAction {
  label: string;
  /** What it does, and its key when it has one. */
  title: string;
  icon: LucideIcon;
  onClick: () => void;
  tour: string;
}

/** The status tail's mono reading, or a node (Review's own ladder). */
export type BarTail = ReactNode;

interface Props {
  railCollapsed: boolean;
  onToggleRail: () => void;
  /** The identity cluster (`ContextHeader`); null when no workspace is open. */
  identity?: ReactNode;
  /** The active mode; null when no workspace is open (no switcher then). */
  mode: WorkspaceMode | null;
  onModeChange: (next: WorkspaceMode) => void;
  /** Lets the switcher mark the mode an attention flag of this workspace
   *  points at. */
  workspaceId?: string;
  /** The mode's status tail; a string renders as the mono reading. */
  tail?: BarTail;
  /** The full reading of the tail, its title, when the tail is a node. */
  tailTitle?: string | null;
  action?: ModeAction | null;
  onOpenMissionControl: () => void;
  onToggleScratchpad: () => void;
  companionOpen: boolean;
  /** Folded because Run shows more than one pane (or Talk's seat is open),
   *  not by the user's choice: the toggle's title says so, since the
   *  Companion folds to nothing and leaves no strip to say it. */
  companionFoldedForPanes?: boolean;
  onToggleCompanion: () => void;
}

/**
 * Keeps the bar's left floor and its optional atoms in step with what the
 * cluster really holds (`measureBar`): on every size change of the track or
 * of an atom in it, whenever an atom mounts or its text changes, and when a
 * font finishes loading. Runs before paint; one pass a frame at most.
 * Without ResizeObserver (tests) the CSS fallbacks stand.
 */
function useMeasuredFloor(gridRef: RefObject<HTMLDivElement | null>, leftRef: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const left = leftRef.current;
    if (!grid || !left || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const run = () => {
      frame = 0;
      measureBar(grid, left);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    const sizes = new ResizeObserver(schedule);
    const watch = () => {
      sizes.disconnect();
      sizes.observe(left);
      for (const el of Array.from(left.querySelectorAll(":scope > *, .octo-header > *, .octo-bar-project > span"))) {
        sizes.observe(el);
      }
    };
    const tree = new MutationObserver(() => {
      watch();
      schedule();
    });
    watch();
    run();
    tree.observe(left, { childList: true, subtree: true, characterData: true });
    // A face that loads late changes what `ch` and the chips measure without
    // always resizing an observed box (the name keeps its width while its
    // 12ch floor moves), so a finished font load measures again.
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    fonts?.addEventListener?.("loadingdone", schedule);
    void fonts?.ready?.then(schedule);
    return () => {
      sizes.disconnect();
      tree.disconnect();
      fonts?.removeEventListener?.("loadingdone", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [gridRef, leftRef]);
}

/**
 * The window bar (Atelier, refined, #1352, spec §4.1): one 44px bar that holds
 * what the old top bar, the floating ContextHeader card and the mode band held.
 * Three tracks, `minmax(floor, 1fr) auto minmax(0, 1fr)`, so the mode switcher
 * sits at the window's centre whenever the centred share holds the left
 * track's floor, which the bar measures (`useMeasuredFloor`), and moves off
 * centre only as far as that floor needs:
 *
 * - **left**, the identity cluster: room for the traffic lights, the rail
 *   toggle, then the ContextHeader (intent, `project / name`, the sandbox,
 *   the branch fact and its mission popover, the working tree, the PR);
 * - **centre**, the segmented mode switcher;
 * - **right**, the mode's status tail, the fleet chip (Mission Control), the
 *   mode's one action, Scratchpad, History and the Companion toggle.
 *
 * The whole bar is the window's drag region: `data-tauri-drag-region="deep"`
 * makes every descendant drag the window, except an interactive element
 * (Tauri skips buttons, links, tabs and focusable elements on its own) and
 * anything marked `data-tauri-drag-region="false"` (the mission popover).
 * Nothing inside carries a bare attribute, which would stop the deep region
 * for its subtree. It is its own query container: its ladder (styles.css,
 * `.octo-bar`) sheds the project, the ticket key, the tail, the branch value,
 * the mode labels and the action's label as the window narrows, and the
 * measured room sheds earlier still, in the order `lib/barFloor.ts` keeps
 * (`OPTIONAL_ORDER`, last kept first shed): the project, the ticket key,
 * "unstaged" with the PR number, then the branch value. A shed tail takes no
 * room in the right track (styles.css, `.octo-bar-tail`).
 */
export function WindowBar({
  railCollapsed,
  onToggleRail,
  identity = null,
  mode,
  onModeChange,
  workspaceId,
  tail = null,
  tailTitle = null,
  action = null,
  onOpenMissionControl,
  onToggleScratchpad,
  companionOpen,
  companionFoldedForPanes = false,
  onToggleCompanion,
}: Props) {
  const openHistory = useHistoryStore((s) => s.openSheet);
  const showUpgrade = useUpgradeStore((s) => s.show);
  const scratchpadOpen = useScratchpadStore((s) => s.isOpen);
  const { hasFeature } = useEntitlement();

  const onHistoryClick = () => {
    if (hasFeature("history.sync")) {
      void openHistory();
    } else {
      showUpgrade({ feature: "history.sync", used: 0, limit: 0 });
    }
  };

  const tailText = typeof tail === "string" ? tail : null;
  const gridRef = useRef<HTMLDivElement>(null);
  const leftRef = useRef<HTMLDivElement>(null);
  useMeasuredFloor(gridRef, leftRef);

  return (
    <header
      data-tauri-drag-region="deep"
      data-tour="window-bar"
      className="octo-bar h-[var(--bar-h)] w-full flex-shrink-0 border-b border-octo-hairline-soft bg-octo-chrome"
    >
      {/* The grid is a child of the container, not the container itself: a
          container query styles only what is inside it, and the ladder's
          rungs reach into the grid's tracks. The measured floor and the
          shed flags are set on the grid (`.octo-bar-grid`, `measureBar`). */}
      <div ref={gridRef} className="octo-bar-grid">
      {/* Left: the traffic lights' room (the window places them; see
          `trafficLightPosition` in tauri.conf.json), the rail toggle, then
          the identity cluster. The room is the track's left padding, the
          same class every room header takes (`WINDOW_CONTROLS_ROOM`, #1402). */}
      {/* The tracks carry the bar's side padding, not the bar: a container
          query reads its container's content box, and the ladder's rungs are
          the window's widths. */}
      <div ref={leftRef} className={`flex h-full min-w-0 items-center gap-1 ${WINDOW_CONTROLS_ROOM}`}>
        <IconAction
          icon={PanelLeft}
          label={railCollapsed ? "Unfold the rail" : "Fold the rail"}
          tour={tourId("bar-rail-toggle")}
          onClick={onToggleRail}
        />
        {identity}
      </div>

      {mode ? (
        <ModeSwitcher mode={mode} onChange={onModeChange} workspaceId={workspaceId} />
      ) : (
        <span aria-hidden />
      )}

      <div className="flex h-full min-w-0 items-center justify-end gap-1 pr-2.5">
        {/* The tail crossfades with the mode (motion rule S3), truncates in
            its own slot and sheds whole at the bar's first rung. */}
        {tail !== null && tail !== undefined && mode && (
          <span
            data-tour="bar-tail"
            title={tailText ?? tailTitle ?? undefined}
            className="octo-bar-tail mr-1.5"
          >
            <FadeSwap swapKey={mode} className="flex min-w-0 justify-end">
              {tailText !== null ? (
                <span className="block min-w-0 truncate font-mono text-[10.5px] text-octo-mute">{tailText}</span>
              ) : (
                tail
              )}
            </FadeSwap>
          </span>
        )}
        <RunsTray onOpen={onOpenMissionControl} />
        {action && (
          <FadeSwap swapKey={action.tour} className="flex flex-none">
            {/* Named outright: at ≤ 1180px the label is a shed rung and the
                action is its icon, so the label can't be its name. */}
            <Button
              variant="raised"
              icon={action.icon}
              title={action.title}
              aria-label={action.label}
              tour={action.tour}
              onClick={action.onClick}
              className="octo-bar-action ml-1"
            >
              <span className="octo-bar-rung octo-bar-action-label">{action.label}</span>
            </Button>
          </FadeSwap>
        )}
        <IconAction
          icon={NotebookPen}
          label={scratchpadOpen ? "Close the scratchpad" : "Open the scratchpad"}
          pressed={scratchpadOpen}
          tour={tourId("bar-scratchpad")}
          onClick={onToggleScratchpad}
          className="ml-1"
        />
        <IconAction icon={History} label="Run history across your Macs (Pro)" tour={tourId("bar-history")} onClick={onHistoryClick} />
        <IconAction
          icon={PanelRight}
          label={
            companionOpen
              ? "Hide the Companion ⌘\\"
              : companionFoldedForPanes
                ? "Show the Companion ⌘\\ · folded to make room for the panes"
                : "Show the Companion ⌘\\"
          }
          pressed={companionOpen}
          tour={tourId("bar-companion-toggle")}
          onClick={onToggleCompanion}
        />
      </div>
      </div>
    </header>
  );
}
