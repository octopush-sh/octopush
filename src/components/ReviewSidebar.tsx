/**
 * ReviewSidebar — the left navigator for Review mode.
 *
 * Unifies the two "what's in this workspace" surfaces that used to live apart
 * (Changes on the left, Files in the right companion) behind one Changes|Files
 * toggle, and — like the workspace rail — folds to a slim icon strip when the
 * user wants the canvas to themselves. Atelier, refined (#1352, spec §4.5):
 * it sits on the canvas's ground, with no frame; its head is the small
 * segmented control (`Changes · N` / `Files`) and the fold button, and the
 * panel under it carries its own list, then (Changes) the commit card.
 *
 * On a narrow Review area (below AUTO_COLLAPSE_BELOW) it starts collapsed
 * whatever the stored preference, so the diff keeps its width; expanding it
 * there lasts until the area changes width class and never overwrites the
 * stored preference. On an area too narrow to hold the navigator beside the
 * canvas at their least widths (below OVERLAY_BELOW: a 960px window with the
 * rail and the Companion open leaves Review about 368px), it opens **over**
 * the canvas instead: a lifted panel beside the strip and under the canvas's
 * toolbar, which both stay in reach. It takes the focus as it opens, and
 * folds on Escape, a click outside it or a file picked from it, giving the
 * focus back to what opened it (#1352 sweep: it used to open a few px wide
 * and show nothing).
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { PanelLeft, FileDiff, FolderTree } from "lucide-react";
import { ChangesPanel } from "./ChangesPanel";
import { CompanionFileTree } from "./CompanionFileTree";
import { NO_LOCATE } from "../lib/locate";
import { FadeSwap } from "./primitives/FadeSwap";
import { FOCUS_RING, IconAction } from "./controls/Button";
import { LIFTED_GROUND } from "../lib/menuStyles";
import { SegmentedControl } from "./controls/SegmentedControl";

type Tab = "changes" | "files";

const COLLAPSE_KEY = "reviewSidebarCollapsed";
const TAB_KEY = "reviewSidebarTab";
const WIDTH_KEY = "reviewSidebarWidth";

/** Drag-resize bounds for the expanded sidebar. 232px by default (spec
 *  §4.5); deep trees (Java packages, monorepos) need room, so it widens to
 *  640px, and the canvas still keeps the majority of the window. */
export const SIDEBAR_DEFAULT_WIDTH = 232;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 640;
/** The canvas always keeps at least this much room, whatever the stored
 *  width — a wide sidebar on a narrow window must not crush the diff. */
const MIN_CANVAS_WIDTH = 360;
/** Below this Review-area width (sidebar + canvas) the sidebar collapses to
 *  its icon strip by default: an expanded 280px tree would leave the diff and
 *  its toolbar too little room to show their controls whole. */
export const AUTO_COLLAPSE_BELOW = 760;
/** Below this Review-area width the open navigator can't sit beside the
 *  canvas (its least width, the canvas's and the 12px gap between them), so
 *  it opens over the canvas. */
export const OVERLAY_BELOW = SIDEBAR_MIN_WIDTH + MIN_CANVAS_WIDTH + 12;
/** The folded strip's width (`w-[44px]`). */
const STRIP_WIDTH = 44;
/** The Review canvas's toolbar row and the gap under it (ReviewCanvas's
 *  header: `h-8 mb-2.5`). The overlay starts below it, so the toolbar,
 *  Accept all included, is never covered, whatever the stored width. */
export const CANVAS_TOOLBAR_CLEARANCE = 32 + 10;
/** What can take the focus inside the overlay, first one first. */
const TABBABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function clampWidth(w: number): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, w));
}

function readStoredWidth(): number {
  try {
    const parsed = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(parsed) && parsed > 0 ? clampWidth(parsed) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

interface FileTreeProps {
  rootPath: string;
  rootLabel: string;
  changedPaths: Set<string>;
  onFileClick?: (absPath: string) => void;
  /** The file open in the editor — marked in the tree wherever it's visible. */
  activePath?: string | null;
  /** Receives the tree's `locate(absPath)` so the editor breadcrumb can point
   *  the tree at the open file on demand. */
  registerLocate?: (fn: (absPath: string) => void) => void;
}

interface Props {
  /** Drives the default tab and the collapsed-strip badge. */
  changedCount: number;
  // ── Changes panel ──
  projectPath: string;
  workspaceId?: string;
  diff?: string;
  onChangesFileClick?: (filePath: string) => void;
  onChangesChange?: () => void;
  registerFocusCommit?: (fn: () => void) => void;
  // ── File tree ──
  fileTree: FileTreeProps;
}

function readStoredTab(): Tab | null {
  try {
    const v = localStorage.getItem(TAB_KEY);
    return v === "changes" || v === "files" ? v : null;
  } catch {
    return null;
  }
}

export function ReviewSidebar({
  changedCount,
  projectPath,
  workspaceId,
  diff,
  onChangesFileClick,
  onChangesChange,
  registerFocusCommit,
  fileTree,
}: Props) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });
  // Stored preference wins; otherwise open on Changes when there's work to
  // review, else Files (a fresh workspace with nothing changed yet).
  const [tab, setTabState] = useState<Tab>(
    () => readStoredTab() ?? (changedCount > 0 ? "changes" : "files"),
  );

  const setTab = useCallback((next: Tab) => {
    setTabState(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      /* storage unavailable — keep the in-memory value */
    }
  }, []);

  const setCollapsedPersist = useCallback((next: boolean) => {
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
    } catch {
      /* storage unavailable — keep the in-memory value */
    }
  }, []);

  // ── Narrow Review area → collapsed by default ───────────────────
  // Measured on the parent row (sidebar + canvas), which is sized by the
  // layout around it, so expanding the sidebar can't feed back into the
  // measurement. A 0 width means "not laid out" (ModeOverlay hides Review
  // outside its mode; jsdom) and keeps the last known answer.
  const rootRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [areaWidth, setAreaWidth] = useState(0);
  const [openWhileNarrow, setOpenWhileNarrow] = useState(false);
  useLayoutEffect(() => {
    const parent = rootRef.current?.parentElement;
    if (!parent) return;
    const measure = () => {
      const w = parent.clientWidth;
      if (w > 0) {
        setNarrow(w < AUTO_COLLAPSE_BELOW);
        setAreaWidth(w);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    return () => ro.disconnect();
  }, []);
  // Crossing the threshold either way ends a "keep it open while narrow".
  useEffect(() => setOpenWhileNarrow(false), [narrow]);

  const effectiveCollapsed = narrow ? !openWhileNarrow : collapsed;
  // Too narrow to sit beside the canvas: the open navigator floats over it.
  const overlay = narrow && areaWidth > 0 && areaWidth < OVERLAY_BELOW;
  // While narrow, the user's choice is transient: it never overwrites the
  // stored preference that applies once there is room again.
  const setOpen = useCallback(
    (open: boolean) => {
      if (narrow) setOpenWhileNarrow(open);
      else setCollapsedPersist(!open);
    },
    [narrow, setCollapsedPersist],
  );

  // ── Width (drag the right edge; double-click resets) ────────────
  const [width, setWidth] = useState<number>(readStoredWidth);
  const [resizing, setResizing] = useState(false);
  // Tears down an in-flight drag. Held in a ref so an unmount mid-drag (a
  // mode switch via shortcut, a workspace change) can't leak window
  // listeners or leave the body stuck in col-resize / no-select.
  const endDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endDragRef.current?.(), []);

  const persistWidth = useCallback((next: number) => {
    try {
      localStorage.setItem(WIDTH_KEY, String(next));
    } catch {
      /* storage unavailable — keep the in-memory value */
    }
  }, []);

  const startResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = width;
      let latest = startWidth;
      setResizing(true);
      const onMove = (ev: MouseEvent) => {
        // The sidebar sits on the left; moving the cursor RIGHT widens it.
        latest = clampWidth(startWidth + ev.clientX - startX);
        setWidth(latest);
      };
      const teardown = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        endDragRef.current = null;
      };
      const onUp = () => {
        teardown();
        setResizing(false);
        persistWidth(latest);
      };
      endDragRef.current = teardown;
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [width, persistWidth],
  );

  const resetWidth = useCallback(() => {
    setWidth(SIDEBAR_DEFAULT_WIDTH);
    persistWidth(SIDEBAR_DEFAULT_WIDTH);
  }, [persistWidth]);

  const onResizeKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const step = e.shiftKey ? 64 : 16;
      let next: number | null = null;
      if (e.key === "ArrowLeft") next = clampWidth(width - step);
      else if (e.key === "ArrowRight") next = clampWidth(width + step);
      else if (e.key === "Home") next = SIDEBAR_MIN_WIDTH;
      else if (e.key === "End") next = SIDEBAR_MAX_WIDTH;
      if (next === null) return;
      e.preventDefault();
      setWidth(next);
      persistWidth(next);
    },
    [width, persistWidth],
  );

  // ── Focus-commit orchestration (the `c` shortcut) ───────────────
  // ChangesPanel is now only mounted on the Changes tab, so the shortcut must
  // first reveal it (switch tab + expand), then focus the commit box once the
  // panel has (re)mounted and handed us its focuser.
  const childFocusRef = useRef<(() => void) | null>(null);
  const pendingFocusRef = useRef(false);

  const handleChildFocusRegister = useCallback((fn: () => void) => {
    childFocusRef.current = fn;
    if (pendingFocusRef.current) {
      pendingFocusRef.current = false;
      fn();
    }
  }, []);

  useEffect(() => {
    registerFocusCommit?.(() => {
      // ChangesPanel mounted & visible → focus immediately; childFocusRef is
      // only read in this branch, so it's always the live (non-stale) focuser.
      if (tab === "changes" && !effectiveCollapsed && childFocusRef.current) {
        childFocusRef.current();
      } else {
        pendingFocusRef.current = true;
        setTab("changes");
        setOpen(true);
      }
    });
  }, [registerFocusCommit, tab, effectiveCollapsed, setTab, setOpen]);

  // ── Locate orchestration (the ⌖ Reveal / ⌘⇧E path) ──────────────
  // Same problem as the commit shortcut above, same shape: the tree is only
  // mounted on the Files tab, and Review defaults to Changes whenever the
  // workspace has changes — i.e. exactly when a reviewer asks "where is this
  // file". So reveal has to open the tab (and expand the sidebar) first, then
  // replay the request once the tree mounts and hands us its `locate`.
  const treeLocateRef = useRef<((absPath: string) => void) | null>(null);
  const pendingLocateRef = useRef<string | null>(null);

  const handleTreeLocateRegister = useCallback((fn: (absPath: string) => void) => {
    // An unmounting tree registers the NO_LOCATE sentinel; it must neither
    // become the live locate nor consume a pending reveal, which belongs to
    // the tree that mounts next.
    if (fn === NO_LOCATE) {
      treeLocateRef.current = null;
      return;
    }
    treeLocateRef.current = fn;
    const pending = pendingLocateRef.current;
    if (pending) {
      pendingLocateRef.current = null;
      fn(pending);
    }
  }, []);

  useEffect(() => {
    fileTree.registerLocate?.((absPath: string) => {
      if (tab === "files" && !effectiveCollapsed && treeLocateRef.current) {
        treeLocateRef.current(absPath);
      } else {
        pendingLocateRef.current = absPath;
        setTab("files");
        setOpen(true);
      }
    });
    // `fileTree` is rebuilt each render by the parent's useMemo; only its
    // registrar identity matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileTree.registerLocate, tab, effectiveCollapsed, setTab, setOpen]);

  // ── Over the canvas (a cramped area): a drawer. It takes the focus as it
  // opens; Escape, a click outside it or a picked file folds it and gives
  // the focus back to what opened it. The strip stays in flow beside it, so
  // the canvas never moves.
  const overlayOpen = overlay && !effectiveCollapsed;
  const overlayRef = useRef<HTMLDivElement>(null);
  const overlayId = useId();
  const showRef = useRef<HTMLButtonElement>(null);
  // The strip button that opened it, and whether that press should move the
  // focus in (a shortcut that opens it focuses its own target).
  const openerRef = useRef<HTMLElement | null>(null);
  const focusInRef = useRef(false);
  // The mousedown that started inside the panel's React tree. A menu or a
  // confirm the panel opens is portaled out of its DOM, but React fires the
  // panel's capture handler for it first, before the document's listener.
  const pressInsideRef = useRef<Event | null>(null);

  const openFromStrip = (e: React.MouseEvent<HTMLElement>) => {
    if (overlay && !overlayOpen) {
      openerRef.current = e.currentTarget;
      focusInRef.current = true;
    }
    setOpen(true);
  };

  const foldOverlay = useCallback(
    (after: "now" | "click") => {
      const opener = openerRef.current?.isConnected ? openerRef.current : showRef.current;
      openerRef.current = null;
      // Before the panel unmounts, or the focus inside it falls to the body.
      if (after === "now") opener?.focus();
      setOpen(false);
      // A click elsewhere moves the focus itself; only when it took it
      // nowhere does the opener get it back.
      if (after === "click")
        setTimeout(() => {
          const a = document.activeElement;
          if (!a || a === document.body) opener?.focus();
        }, 0);
    },
    [setOpen],
  );

  useEffect(() => {
    if (!overlayOpen || !focusInRef.current) return;
    focusInRef.current = false;
    const panel = overlayRef.current;
    if (!panel || panel.contains(document.activeElement)) return;
    (panel.querySelector<HTMLElement>(TABBABLE) ?? panel).focus();
  }, [overlayOpen]);

  useEffect(() => {
    if (!overlayOpen) return;
    const onDown = (e: MouseEvent) => {
      if (pressInsideRef.current === e) return;
      const t = e.target as Node | null;
      if (t && rootRef.current?.contains(t)) return;
      foldOverlay("click");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // The panel or the strip beside it (its opener) holds the focus.
      if (!rootRef.current?.contains(document.activeElement)) return;
      e.preventDefault();
      foldOverlay("now");
    };
    // On the body, bubbling, so a press that starts a window drag folds it
    // too: Tauri's own `document` listener stops a press on the window bar
    // before any listener after it on the document or the window. Not the
    // capture phase: that runs before React's root, so `pressInsideRef`
    // wouldn't be set yet for a press in a menu the panel portaled out.
    const body = document.body;
    body.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      body.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [overlayOpen, foldOverlay]);
  const pickThenFold = <A extends unknown[]>(fn?: (...args: A) => void) =>
    fn && overlayOpen
      ? (...args: A) => {
          fn(...args);
          foldOverlay("now");
        }
      : fn;

  // ── Folded strip — slim icons, mirrors the workspace rail ───────
  if (effectiveCollapsed || overlay) {
    return (
      <div
        ref={rootRef}
        data-tour="review-sidebar"
        data-testid="review-sidebar-strip"
        className="relative flex w-[44px] shrink-0 flex-col items-center gap-1 transition-all duration-[var(--dur-quick)]"
      >
        <IconAction
          ref={showRef}
          icon={PanelLeft}
          label="Show the navigator"
          aria-expanded={overlayOpen}
          aria-controls={overlayOpen ? overlayId : undefined}
          onClick={openFromStrip}
        />
        <StripButton
          active={tab === "changes"}
          onClick={(e) => { setTab("changes"); openFromStrip(e); }}
          label={changedCount > 0 ? `Changes · ${changedCount}` : "Changes"}
          badge={changedCount > 0 ? changedCount : undefined}
        >
          <FileDiff size={15} aria-hidden />
        </StripButton>
        <StripButton
          active={tab === "files"}
          onClick={(e) => { setTab("files"); openFromStrip(e); }}
          label="Files"
        >
          <FolderTree size={15} aria-hidden />
        </StripButton>
        {overlayOpen && (
          <div
            ref={overlayRef}
            id={overlayId}
            data-testid="review-sidebar"
            data-overlay=""
            role="dialog"
            aria-label="Navigator"
            tabIndex={-1}
            onMouseDownCapture={(e) => {
              pressInsideRef.current = e.nativeEvent;
            }}
            // Beside the strip and under the canvas's toolbar: both stay in
            // reach, and the panel never covers what opened it.
            className={`octo-menu-enter absolute bottom-0 left-full z-30 flex flex-col rounded-card border border-octo-hairline px-2 pb-2 outline-none ${LIFTED_GROUND}`}
            style={{ top: CANVAS_TOOLBAR_CLEARANCE, width: Math.min(width, areaWidth - STRIP_WIDTH - 12) }}
          >
            {renderPanel(pickThenFold(onChangesFileClick), pickThenFold(fileTree.onFileClick), () => foldOverlay("now"))}
          </div>
        )}
      </div>
    );
  }

  // ── Open — the head (Changes | Files, fold) over the active panel ──
  // A narrow sidebar (the canvas keeps MIN_CANVAS_WIDTH, so the stored width
  // can be squeezed well below SIDEBAR_MIN_WIDTH) must never push the switcher
  // past its own edge into the canvas toolbar: the head is min-w-0 and clips.
  return (
    <div
      ref={rootRef}
      data-tour="review-sidebar"
      className={`relative flex shrink-0 flex-col ${
        // Animate fold/unfold, never the live drag — a transition on
        // width would make the edge lag behind the cursor.
        resizing ? "" : "transition-all duration-[var(--dur-quick)]"
      }`}
      style={{ width, maxWidth: `calc(100% - ${MIN_CANVAS_WIDTH}px)` }}
      data-testid="review-sidebar"
    >
      {/* Resize handle on the right edge, in the gap to the canvas — the
          mirror of the Companion's. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize changes & files"
        aria-valuenow={width}
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuemax={SIDEBAR_MAX_WIDTH}
        tabIndex={0}
        title="Drag to resize · Double-click to reset"
        onMouseDown={startResize}
        onDoubleClick={resetWidth}
        onKeyDown={onResizeKeyDown}
        className={`absolute -right-[8px] top-0 bottom-0 z-10 w-[4px] cursor-col-resize rounded-[2px] transition-colors duration-[var(--dur-quick)] hover:bg-octo-border-strong focus-visible:bg-octo-brass focus-visible:outline-none ${
          resizing ? "bg-octo-brass" : "bg-transparent"
        }`}
      />
      {renderPanel(onChangesFileClick, fileTree.onFileClick, () => setOpen(false))}
    </div>
  );

  function renderPanel(
    onChangesPick: ((filePath: string) => void) | undefined,
    onTreePick: ((absPath: string) => void) | undefined,
    onFold: () => void,
  ) {
    return (
      <>
      <div className="flex h-8 min-w-0 shrink-0 items-center gap-1.5 overflow-hidden" data-testid="review-sidebar-head">
        <div className="min-w-0 flex-1 overflow-hidden">
          <SegmentedControl<Tab>
            size="sm"
            fill
            ariaLabel="Navigator"
            value={tab}
            onChange={setTab}
            options={[
              {
                value: "changes",
                label: changedCount > 0 ? `Changes · ${changedCount}` : "Changes",
                title: changedCount > 0 ? `Changes · ${changedCount} file${changedCount === 1 ? "" : "s"}` : "Changes",
                icon: FileDiff,
              },
              { value: "files", label: "Files", title: "Files", icon: FolderTree },
            ]}
          />
        </div>
        <IconAction icon={PanelLeft} label="Fold the navigator" onClick={onFold} />
      </div>
      <FadeSwap swapKey={tab} className="flex min-h-0 flex-1 flex-col">
        {tab === "changes" ? (
          <ChangesPanel
            projectPath={projectPath}
            workspaceId={workspaceId}
            diff={diff}
            onFileClick={onChangesPick}
            onChange={onChangesChange}
            registerFocusCommit={handleChildFocusRegister}
          />
        ) : (
          <CompanionFileTree
            rootPath={fileTree.rootPath}
            rootLabel={fileTree.rootLabel}
            changedPaths={fileTree.changedPaths}
            onFileClick={onTreePick}
            activePath={fileTree.activePath}
            registerLocate={handleTreeLocateRegister}
          />
        )}
      </FadeSwap>
      </>
    );
  }
}

// ─── Controls ─────────────────────────────────────────────────────

/** A folded strip's icon: the icon button, raised on `panel` (no brass) while
 *  its panel is the open one; Changes carries its count. */
function StripButton({
  children,
  active,
  onClick,
  label,
  badge,
}: {
  children: React.ReactNode;
  active: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  label: string;
  badge?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={label}
      title={label}
      className={`relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control transition-[color,background-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING} ${
        active
          ? "bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)]"
          : "text-octo-mute hover:bg-octo-panel-2 hover:text-octo-ivory"
      }`}
    >
      {children}
      {badge != null && (
        <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-[4px] bg-octo-panel-2 px-0.5 font-mono text-[9px] leading-none text-octo-ivory octo-tabular">
          {badge}
        </span>
      )}
    </button>
  );
}
