/**
 * ReviewCanvas — diff-first canvas for the Review mode.
 *
 * Hosts the toolbar (Atelier, refined, #1352, spec §4.5: Diff / Editor and
 * the diff's source as small segmented controls; the Side by side, Ignore
 * whitespace, Tests and Commit history icons; the review pass; Accept all, the
 * surface's ink primary, at the end, next to the diff, #1924), the DiffView with one card per file, the
 * "Why?" agent-origin drawer under the hunk that asked, the reject-undo
 * card and the test output.
 */

import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import {
  Play,
  Loader2,
  Columns2,
  FlaskConical,
  ScanSearch,
  X,
  Code,
  BookOpen,
  MoreHorizontal,
  Check,
  Lock,
  Space,
  History,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { ipc } from "../lib/ipc";
import { tourId } from "../lib/tour/ids";
import { isModalOpen } from "./ModalShell";
import { pushToast } from "./Toasts";
import { parseFullDiff, hunkFingerprint, type DiffFile } from "../lib/diffParser";
import { revealDiffTarget } from "../lib/diffJump";
import type { ChatMessage, FileEdit, GitStatus, TestRunResult } from "../lib/types";
import { useReviewPrefs } from "../stores/reviewPrefsStore";
import type { MdView } from "../stores/reviewPrefsStore";
import { useEditorStore } from "../stores/editorStore";
import { useAiReview } from "../stores/aiReviewStore";
import { isMarkdownFile } from "../lib/isMarkdownFile";
import { DiffView } from "./review/DiffView";
import { AiReviewPanel } from "./review/AiReviewPanel";
import { TestDrawer } from "./review/TestDrawer";
import { HistoryModal } from "./HistoryModal";
import { Button, IconAction, ICON_BUTTON_CLASS } from "./controls/Button";
import { SegmentedControl, type SegmentedOption } from "./controls/SegmentedControl";
import { LIFTED_GROUND } from "../lib/menuStyles";
import { baseName, commitCount, isDiffTruncated, sinceBaseLabel, type ReviewSource } from "../lib/reviewSource";
import { baseLabel } from "../lib/stack";
import { useStackStore } from "../stores/stackStore";
import { unshownChanges } from "../lib/unshownChanges";
import { useSettledUnshown } from "../hooks/useSettledUnshown";
import { useChangedByView } from "../hooks/useChangedByView";
import { changedByKey } from "../lib/changedBy";
import { isStaleHunkError, type TurnReadState, type TurnScope } from "../lib/turnChanges";

// ─── Types ─────────────────────────────────────────────────────────

export type ReviewViewMode = "diff" | "editor";

/** The toolbar content width at or below which "More" replaces the secondary
 *  toggles. Mirrors `@container octo-reviewbar (max-width: 600px)` in styles.css. */
export const REVIEWBAR_MORE_BELOW = 600;

/** The More menu's focusable items (plain, radio and checkbox). */
const MORE_ITEM = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

/** The three Markdown layouts, in the order the toolbar shows them and ⌥⌘M
 *  cycles them. Icon-only with tooltips, in a small segmented control. */
const MD_VIEWS: { value: MdView; Icon: LucideIcon; label: string; title: string }[] = [
  { value: "source", Icon: Code, label: "Markdown source only", title: "Source only · ⌥⌘M cycles" },
  { value: "split", Icon: Columns2, label: "Markdown split view", title: "Source and rendered document · ⌥⌘M cycles" },
  { value: "reading", Icon: BookOpen, label: "Markdown reading view", title: "Rendered document only · ⌥⌘M cycles" },
];

interface Props {
  /** True while REVIEW is the mode on screen. `ModeOverlay` keeps its children
   *  mounted, so window-level shortcuts bound here would otherwise keep firing
   *  from TALK, RUN and DIRECT. Defaults to true for standalone renders. */
  active?: boolean;
  workspaceId: string;
  workspacePath: string;
  gitStatus: GitStatus | null;
  /** The diff on screen: the working tree's, or the committed one when
   *  `source` is "committed". */
  gitDiff: string;
  /** The workspace the working diff was fetched for (null while none is),
   *  so an open comment draft is not read against another workspace's diff. */
  diffWorkspaceId?: string | null;
  /** The Ignore whitespace option the working diff was read with. Until it
   *  matches the pref (a toggle whose read is in flight), the cards for files
   *  with no lines wait. Defaults to the pref for standalone renders. */
  diffIgnoreWhitespace?: boolean;
  /** Which change the diff shows (#851). "committed" is read-only. */
  source?: ReviewSource;
  /** Commits since the base; the source toggle shows only when > 0. */
  commitsAhead?: number;
  /** The base branch and merge base (short SHA) the committed view diffs from. */
  base?: string | null;
  mergeBase?: string | null;
  /** The Talk turn of the This turn scope (#1152); its segment shows only
   *  while one is set. In that view `x` reverts a hunk in the working tree. */
  turn?: TurnScope | null;
  /** The turn's diff is still being read, or couldn't be: the empty state
   *  says that instead of "this turn left the files as they were". */
  turnRead?: TurnReadState;
  onSourceChange?: (source: ReviewSource) => void;
  /** Callback to request parent to re-fetch diff (after Accept/Reject). */
  onDiffChange?: () => void;
  /** Default test command (pre-fill before the user saves one). */
  initialTestCommand?: string | null;
  /** Render children (Editor mode) when not in diff view. */
  children?: React.ReactNode;
  /** Controlled view mode — when provided, the canvas is fully driven by
   *  the parent. Used so other surfaces (FILES rail, terminal links, chat
   *  message links) can deep-link straight into Diff or Editor view. */
  viewMode?: ReviewViewMode;
  onViewModeChange?: (next: ReviewViewMode) => void;
  /** Open a file in the editor at a given line (line is best-effort). */
  onOpenFileAtLine?: (filePath: string, line: number) => void;
  /** A file's "viewed" state toggled in the diff. */
  onViewedChange?: (filePath: string, viewed: boolean) => void;
  /** Keyboard request to focus the filter / commit affordances. */
  onFocusFilter?: () => void;
  onFocusCommit?: () => void;
  /** Git couldn't read the working diff (the canvas says so, with a way to
   *  read it again through `onRetryDiff`). */
  diffError?: string | null;
  onRetryDiff?: () => void;
}

// ─── ReviewCanvas ──────────────────────────────────────────────────

export function ReviewCanvas({
  active = true,
  workspaceId,
  workspacePath,
  gitStatus,
  gitDiff,
  diffWorkspaceId,
  diffIgnoreWhitespace,
  source = "working",
  commitsAhead = 0,
  base = null,
  mergeBase = null,
  turn = null,
  turnRead = null,
  onSourceChange,
  onDiffChange,
  initialTestCommand,
  children,
  viewMode: viewModeProp,
  onViewModeChange,
  onOpenFileAtLine,
  onViewedChange,
  onFocusFilter,
  onFocusCommit,
  diffError = null,
  onRetryDiff,
}: Props) {
  const [viewModeState, setViewModeState] = useState<ReviewViewMode>("diff");
  const viewMode = viewModeProp ?? viewModeState;
  const setViewMode = (next: ReviewViewMode) => {
    if (onViewModeChange) onViewModeChange(next);
    else setViewModeState(next);
  };
  const [fileEdits, setFileEdits] = useState<FileEdit[]>([]);

  const readingMode = useReviewPrefs((s) => s.readingMode);
  const ignoreWhitespace = useReviewPrefs((s) => s.ignoreWhitespace);
  const setReadingMode = useReviewPrefs((s) => s.setReadingMode);
  const setIgnoreWhitespace = useReviewPrefs((s) => s.setIgnoreWhitespace);
  const mdView = useReviewPrefs((s) => s.mdView);
  const setMdView = useReviewPrefs((s) => s.setMdView);
  const cycleMdView = useReviewPrefs((s) => s.cycleMdView);
  const activePath = useEditorStore((s) => s.getActivePath(workspaceId));
  const editorFiles = useEditorStore((s) => s.getFiles(workspaceId));
  const stack = useStackStore((s) => s.byWs[workspaceId]);
  const activeEditorFile = activePath
    ? editorFiles.find((f) => f.path === activePath) ?? null
    : null;
  const showMdViewControl = viewMode === "editor" && isMarkdownFile(activeEditorFile);

  // ⌥⌘M cycles source → split → reading, and only while the control it drives
  // is actually on screen — REVIEW is the visible mode AND the active tab is a
  // markdown file in editor view. Bound here rather than in App.tsx because
  // ReviewCanvas is the only surface it applies to. macOS turns ⌥M into "µ",
  // so the physical key wins over `e.key`.
  useEffect(() => {
    if (!active || !showMdViewControl) return;
    const onKey = (e: KeyboardEvent) => {
      // House rule (see App.tsx): CodeMirror preventDefaults without stopping
      // propagation, so an already-handled key must not be handled twice.
      if (e.defaultPrevented || e.repeat) return;
      if (!e.altKey || !(e.metaKey || e.ctrlKey)) return;
      if (e.code !== "KeyM" && e.key.toLowerCase() !== "m") return;
      e.preventDefault();
      cycleMdView();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, showMdViewControl, cycleMdView]);

  // Reject-undo inline bar (error=true when applyHunk couldn't restore the change)
  const [undo, setUndo] = useState<{ rawText: string; error?: boolean } | null>(null);

  // Why? drawer: opens under the header of the hunk that asked (spec §3.10).
  // It remembers which diff it was asked in and the hunk's content, not just
  // its index, so it can follow the hunk or close with it (`liveWhy` below).
  const [why, setWhy] = useState<WhyTarget | null>(null);
  // Commit history (the toolbar's history icon; it left the navigator).
  const [showHistory, setShowHistory] = useState(false);

  // Test runner state — the command lives behind a compact popover so the
  // toolbar stays a single tidy row (it used to host an always-on input).
  const [testCommand, setTestCommand] = useState<string>("");
  const [testsOpen, setTestsOpen] = useState(false);
  const [testRunning, setTestRunning] = useState(false);
  const [testResult, setTestResult] = useState<TestRunResult | null>(null);
  const testsPopoverRef = useRef<HTMLDivElement>(null);
  // The narrow toolbar's overflow menu ("More") — holds the secondary toggles
  // the toolbar's ladder sheds below 600px (`.octo-reviewbar` in styles.css).
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const toolbarRef = useRef<HTMLElement>(null);
  // Closing More from inside it (a pick, Escape) hands focus back to its
  // trigger, like the other menus. An outside click or a resize doesn't.
  const closeMore = useCallback(() => {
    setMoreOpen(false);
    moreTriggerRef.current?.focus();
  }, []);
  // Last value persisted to the backend — guards against the Enter handler and
  // the input's blur-on-unmount both firing setWorkspaceTestCommand.
  const savedCmdRef = useRef<string | null>(null);

  // AI review drawer (lives in the diff, not the companion). Subtle brass
  // access in the toolbar; the panel slides in over the right of the diff.
  const [aiOpen, setAiOpen] = useState(false);
  const aiReview = useAiReview((s) => s.reviewFor(workspaceId));
  const aiFindingCount =
    aiReview.status === "done" ? aiReview.result?.findings.length ?? 0 : null;

  // Parse diff — memoized so the per-hunk word-diff LCS only runs when the
  // diff string actually changes, not on every unrelated re-render.
  const diffFiles = useMemo(() => parseFullDiff(gitDiff), [gitDiff]);

  // Which diff is on screen: a source switch or another turn is a different
  // diff (DiffView remounts on it), and so is another workspace. This turn
  // (#1152) is `turnView`.
  const turnView = source === "turn" && turn !== null;
  const diffKey = turnView && turn ? `turn-${turn.threadId}-${turn.messageId}` : source;
  const whyScope = `${workspaceId}\u0000${diffKey}`;
  // The drawer as it stands in the diff on screen. Its hunk can leave (Accept,
  // Reject, an agent edit), its file can leave, the view can turn to the
  // editor or another diff: the drawer goes with it, and Escape is free again.
  // A hunk that only moved (one above it was accepted) keeps its drawer.
  const liveWhy = useMemo(
    () => (viewMode === "diff" ? resolveWhy(why, whyScope, diffFiles) : null),
    [why, whyScope, diffFiles, viewMode],
  );
  // Drop a drawer that no longer resolves, so it never comes back unasked
  // (the same hunk returning, or another taking its index). Follow a move.
  useEffect(() => {
    if (why && liveWhy !== why) setWhy(liveWhy);
  }, [why, liveWhy]);

  // Load file edits for this workspace
  useEffect(() => {
    if (!workspaceId) return;
    ipc.listFileEdits(workspaceId).then(setFileEdits).catch(() => {});
  }, [workspaceId]);

  // Detect/load test command
  useEffect(() => {
    if (initialTestCommand) {
      setTestCommand(initialTestCommand);
      return;
    }
    ipc.detectDefaultTestCommand(workspacePath).then((cmd) => {
      if (cmd) setTestCommand(cmd);
    }).catch(() => {});
  }, [workspacePath, initialTestCommand]);

  // Dismiss test drawer on Esc — but let the Why? drawer take precedence when
  // it's open, so a single Esc closes only the topmost surface.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Escape peels back one surface at a time, topmost first. The Why?
      // drawer owns Escape while open, so leave it alone here. `active` gates
      // it for the same reason as ⌥⌘M — this canvas stays mounted under
      // ModeOverlay, and Escape from TALK must not reach invisible drawers.
      // A surface over the canvas that took the key first (the narrow
      // navigator's drawer, a dialog) has had it: one Escape, one surface.
      // So has a dialog over the canvas, whose own listener comes after this.
      if (!active || e.key !== "Escape" || e.defaultPrevented || liveWhy || isModalOpen()) return;
      if (moreOpen) { closeMore(); return; }
      if (testsOpen) { setTestsOpen(false); return; }
      if (aiOpen) { setAiOpen(false); return; }
      setTestResult(null);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, liveWhy, moreOpen, testsOpen, aiOpen, closeMore]);

  // Auto-clear the reject-undo bar after 6s — but keep the error message
  // visible until the user dismisses it (don't let a failed undo vanish).
  useEffect(() => {
    if (!undo || undo.error) return;
    const id = setTimeout(() => setUndo(null), 6_000);
    return () => clearTimeout(id);
  }, [undo]);

  // When the last change is accepted/committed the toolbar's AI toggle hides
  // (it only shows with files to review); close the drawer so its state can't
  // disagree with a missing toggle.
  const readOnly = source === "committed";
  // This turn (#1152): a record of what the turn did. Nothing to stage; `x`
  // reverts a hunk in the working tree, only while it still applies
  // (`turnView`, above).
  const fileCount = readOnly || turnView ? diffFiles.length : gitStatus?.changedFiles.length ?? 0;
  useEffect(() => {
    if (fileCount === 0) setAiOpen(false);
  }, [fileCount]);

  // Dismiss the test-command popover and the overflow menu on an outside
  // click. Their triggers count as inside: each toggles on its own click, and
  // closing here first would make that click reopen it.
  useEffect(() => {
    if (!testsOpen && !moreOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      if (testsOpen && !testsPopoverRef.current?.contains(target) && !target.closest?.("[data-tests-trigger]")) {
        setTestsOpen(false);
      }
      if (moreOpen && !moreMenuRef.current?.contains(target) && !target.closest?.("[data-more-trigger]")) {
        setMoreOpen(false);
      }
    };
    // Capture, so a press that starts a window drag closes them too: Tauri's
    // `document` listener stops a press on the window bar before it bubbles.
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, [testsOpen, moreOpen]);

  // More's trigger only exists on a narrow toolbar, and its items depend on
  // the view mode: close the menu when either changes, so it never outlives
  // a trigger the ladder has hidden or shows controls for the other view.
  useEffect(() => setMoreOpen(false), [viewMode]);
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!moreOpen || !bar || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > REVIEWBAR_MORE_BELOW) setMoreOpen(false);
    });
    ro.observe(bar);
    return () => ro.disconnect();
  }, [moreOpen]);
  // Opening More focuses its first item, as `useMenuChrome` does for the rail
  // menus, so ↑/↓ (`onMoreKeyDown`) work straight away from the keyboard.
  useLayoutEffect(() => {
    if (moreOpen) moreMenuRef.current?.querySelector<HTMLElement>(MORE_ITEM)?.focus();
  }, [moreOpen]);
  const onMoreKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") { setMoreOpen(false); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(MORE_ITEM));
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? items.length - 1
      : e.key === "ArrowDown" ? (idx + 1) % items.length
      : (idx - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const saveTestCommand = useCallback(async () => {
    const cmd = testCommand.trim();
    if (!cmd || savedCmdRef.current === cmd) return;
    savedCmdRef.current = cmd;
    try {
      await ipc.setWorkspaceTestCommand(workspaceId, cmd);
    } catch (e) {
      console.error("save test command failed:", e);
      savedCmdRef.current = null; // let a later attempt retry the failed save
    }
  }, [workspaceId, testCommand]);

  // Scroll the diff to a finding's location and flash it, so an AI-review
  // finding's target reads unambiguously instead of just jumping into view.
  // Shares the anchor protocol with App's navigateToFile via revealDiffTarget.
  const jumpToDiff = useCallback((file: string, line: number | null) => {
    if (!revealDiffTarget(file, line, { flash: true })) {
      pushToast({ level: "info", title: "Not in the current diff", body: file });
    }
  }, []);

  async function handleRunTests() {
    if (!testCommand.trim()) return;
    setTestRunning(true);
    setTestResult(null);
    try {
      const result = await ipc.runTestCommand(workspacePath, testCommand.trim());
      setTestResult(result);
    } catch (e) {
      setTestResult({ stdout: "", stderr: String(e), exitCode: -1 });
    } finally {
      setTestRunning(false);
    }
  }

  async function handleAcceptAll() {
    try {
      await ipc.stageAllChanges(workspacePath);
      onDiffChange?.();
    } catch (e) {
      console.error("stage all failed:", e);
    }
  }

  // ── Hunk actions (wired into DiffView) ──
  const accept = async (filePath: string, hunkIdx: number) => {
    const hunk = diffFiles.find((f) => f.filePath === filePath)?.hunks[hunkIdx];
    if (!hunk) return;
    try {
      await ipc.stageHunk(workspacePath, hunk.rawText);
      onDiffChange?.();
    } catch (e) {
      console.error("stage hunk failed:", e);
      pushToast({ level: "error", title: "Couldn't accept hunk", body: String(e) });
    }
  };

  const reject = async (filePath: string, hunkIdx: number) => {
    const hunk = diffFiles.find((f) => f.filePath === filePath)?.hunks[hunkIdx];
    if (!hunk) return;
    try {
      // Working tree only: `git apply --reverse` writes nothing unless the
      // whole hunk still applies, and never touches the index.
      await ipc.revertHunk(workspacePath, hunk.rawText);
      setUndo({ rawText: hunk.rawText });
      onDiffChange?.();
    } catch (e) {
      console.error("revert hunk failed:", e);
      // Only a reverse that no longer applies means the hunk changed, and
      // with whitespace ignored the hunk itself may not reverse: say which.
      if (turnView && isStaleHunkError(e) && !ignoreWhitespace) {
        pushToast({ level: "info", title: "This hunk changed since the turn.", body: "The files were left as they are." });
      } else if (turnView && isStaleHunkError(e)) {
        pushToast({
          level: "info",
          title: "This hunk can't be reverted with whitespace ignored.",
          body: "Turn off Ignore whitespace and try again. The files were left as they are.",
        });
      } else {
        pushToast({ level: "error", title: "Couldn't reject hunk", body: String(e) });
      }
    }
  };

  const workingCount = gitStatus?.changedFiles.length ?? 0;
  // A stacked mission (#1767) names its base as the mission it is stacked on.
  const sinceName = base ? baseLabel(stack, base) : baseName(base);
  const sinceTitle = `Commits since ${sinceName}${mergeBase ? ` (merge base ${mergeBase})` : ""} · read-only`;
  const turnTitle = turn
    ? `What the turn “${turn.label}” changed · x reverts a hunk in the working tree`
    : "";

  // The diff's source (#851, #1152): Working tree, Since base once there are
  // commits ahead, This turn once a Talk turn was opened here.
  const sourceOptions: SegmentedOption<ReviewSource>[] = [
    {
      value: "working",
      label: "Working tree",
      title:
        workingCount > 0
          ? `Uncommitted changes · ${workingCount} file${workingCount === 1 ? "" : "s"}`
          : "Uncommitted changes · the working tree is clean",
    },
  ];
  if (commitsAhead > 0) {
    sourceOptions.push({
      value: "committed",
      // The toolbar's first rung (≤ 600px, `.octo-reviewbar`): the commit
      // count sheds, "Since base" is the floor; the count stays in the
      // accessible name and the lock's tooltip.
      label: (
        <>
          Since base
          <span className="octo-demote octo-demote-source-count" data-testid="review-source-count">
            {`\u00a0· ${commitCount(commitsAhead)}`}
          </span>
        </>
      ),
      ariaLabel: sinceBaseLabel(commitsAhead),
      title: sinceTitle,
    });
  }
  if (turn !== null) {
    sourceOptions.push({ value: "turn", label: "This turn", title: turnTitle, tour: tourId("review-diff-turn") });
  }
  const shownSource: ReviewSource = readOnly ? "committed" : turnView ? "turn" : "working";

  // While the working diff is still on its way for this workspace (a switch,
  // the first read on entering Review), or git couldn't read it.
  const diffStatus: "loading" | "error" | undefined =
    source !== "working"
      ? undefined
      : diffError
        ? "error"
        : diffWorkspaceId !== undefined && diffWorkspaceId !== workspaceId
          ? "loading"
          : undefined;

  // Changed files the working diff has no lines for (#1407): each gets its
  // own card, so the canvas holds every file the Companion counts. Only once
  // this workspace's diff is read, so a switch never lists the last one's,
  // and once it was read with the Ignore whitespace option on screen, so a
  // toggle never pairs the new option with the old diff.
  const diffReadIgnoreWs = diffIgnoreWhitespace ?? ignoreWhitespace;
  const unshownRaw = useMemo(
    () =>
      source !== "working" || diffStatus || !gitStatus || diffReadIgnoreWs !== ignoreWhitespace
        ? []
        : unshownChanges(gitStatus.changedFiles, diffFiles, {
            truncated: isDiffTruncated(gitDiff),
            ignoreWhitespace: diffReadIgnoreWs,
          }),
    [source, diffStatus, gitStatus, diffFiles, gitDiff, diffReadIgnoreWs, ignoreWhitespace],
  );
  // A file with no known cause reads as still on its way for a few git
  // reads, then says plainly it has no lines; the Companion's count leaves
  // such files out (#1470).
  const unshown = useSettledUnshown(workspaceId, unshownRaw);

  // Changed by (#1477): the crew stage that last changed each file, and the
  // Companion's filter to one stage's files. Not in the This turn view.
  const changedPaths = useMemo(
    () => [...diffFiles.map((f) => f.filePath), ...unshown.map((u) => u.path)],
    [diffFiles, unshown],
  );
  const changedBy = useChangedByView(workspaceId, workspacePath, commitsAhead, changedPaths, turnView ? null : readOnly ? "committed" : "working");
  const inFilter = (path: string) =>
    changedBy.filter === null || changedByKey(changedBy.byPath?.get(path) ?? null) === changedBy.filter;
  const shownFiles = changedBy.filter === null ? diffFiles : diffFiles.filter((f) => inFilter(f.filePath));
  const shownUnshown = changedBy.filter === null ? unshown : unshown.filter((u) => inFilter(u.path));

  const sbs = readingMode === "sbs";

  return (
    // `isolate` keeps the toolbar's z-index local to this canvas, so it never
    // competes with the window bar (`.octo-bar`) and its popovers.
    <div className="isolate flex h-full min-h-0 flex-col overflow-hidden">
      {/* ── Toolbar ───────────────────────────────────────────────
          One row on the canvas's ground that never wraps: every control is
          shrink-0 + whitespace-nowrap, and seldom-needed bits (the test
          command) live behind a compact popover. On a narrow canvas the
          secondary icons shed into "More" (`.octo-reviewbar` ladder) so the
          review pass and Accept all stay whole. */}
      <header ref={toolbarRef} className="octo-reviewbar mb-2.5 flex h-8 shrink-0 items-center gap-2">
        {/* View — Diff / Editor */}
        <SegmentedControl<ReviewViewMode>
          size="sm"
          ariaLabel="View"
          value={viewMode}
          onChange={setViewMode}
          options={[
            { value: "diff", label: "Diff", ariaLabel: "Diff view", title: "The diff, hunk by hunk" },
            { value: "editor", label: "Editor", ariaLabel: "Editor view", title: "The files, in the editor" },
          ]}
        />

        {/* Source — Working tree / Since base (#851) / This turn (#1152). */}
        {viewMode === "diff" && (commitsAhead > 0 || turn !== null) && (
          <div className="octo-fade-in flex min-w-0 items-center gap-1.5">
            <SegmentedControl<ReviewSource>
              size="sm"
              ariaLabel="Diff source"
              tour={tourId("review-diff-source")}
              value={shownSource}
              onChange={(next) => onSourceChange?.(next)}
              options={sourceOptions}
            />
            {readOnly && (
              <span
                role="img"
                aria-label="Read-only"
                data-tour="review-diff-readonly"
                title={`Read-only: ${commitCount(commitsAhead)} since ${sinceName}, already committed. Accept and Reject act on the working tree.`}
                className="octo-pop-in flex shrink-0 items-center text-octo-mute"
              >
                <Lock size={13} aria-hidden />
              </span>
            )}
          </div>
        )}

        {/* Markdown layout — editor view, .md files only */}
        {showMdViewControl && (
          <SegmentedControl<MdView>
            size="sm"
            ariaLabel="Markdown view"
            value={mdView}
            onChange={setMdView}
            options={MD_VIEWS.map(({ value, Icon, label, title }) => ({ value, label: "", icon: Icon, ariaLabel: label, title }))}
          />
        )}

        <div className="ml-auto flex items-center gap-1">
          {/* Secondary icons — the rung the narrow toolbar sheds. */}
          <div className="octo-demote octo-demote-secondary" data-testid="review-toolbar-secondary">
            <span className="flex items-center gap-0.5">
              {/* Reading layout + whitespace — only meaningful in Diff view. */}
              {viewMode === "diff" && (
                <>
                  <IconAction
                    icon={Columns2}
                    label="Side by side"
                    pressed={sbs}
                    onClick={() => setReadingMode(sbs ? "inline" : "sbs")}
                  />
                  <IconAction
                    icon={Space}
                    label="Ignore whitespace"
                    pressed={ignoreWhitespace}
                    onClick={() => setIgnoreWhitespace(!ignoreWhitespace)}
                  />
                </>
              )}
              {/* Test runner — icon button + popover */}
              <button
                type="button"
                onClick={() => setTestsOpen((v) => !v)}
                data-tests-trigger
                aria-label="Tests"
                aria-expanded={testsOpen}
                title={testCommand ? `Run tests · ${testCommand}` : "Set a test command"}
                className={ICON_BUTTON_CLASS}
              >
                {testRunning ? <Loader2 size={15} aria-hidden className="animate-spin" /> : <FlaskConical size={15} aria-hidden />}
              </button>
              <IconAction icon={History} label="Commit history" onClick={() => setShowHistory(true)} />
            </span>
          </div>

          {/* More — grows in only once the rung above has shed. */}
          <div className="octo-demote octo-reviewbar-more">
            <button
              ref={moreTriggerRef}
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              data-more-trigger
              data-tour="review-toolbar-more"
              aria-label="More view options"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              title="Layout, whitespace, tests and history"
              className={ICON_BUTTON_CLASS}
            >
              {testRunning ? <Loader2 size={15} aria-hidden className="animate-spin" /> : <MoreHorizontal size={15} aria-hidden />}
            </button>
          </div>

          {moreOpen && (
            <div
              ref={moreMenuRef}
              role="menu"
              aria-label="More view options"
              onKeyDown={onMoreKeyDown}
              className={`octo-menu-enter absolute right-0 top-[calc(100%+6px)] z-30 w-56 rounded-pop border border-octo-hairline p-1 ${LIFTED_GROUND}`}
              style={{ transformOrigin: "top right" }}
            >
              {viewMode === "diff" && (
                <>
                  <MoreItem
                    role="menuitemcheckbox"
                    checked={sbs}
                    label="Side by side"
                    onSelect={() => { setReadingMode(sbs ? "inline" : "sbs"); closeMore(); }}
                  />
                  <MoreItem
                    role="menuitemcheckbox"
                    checked={ignoreWhitespace}
                    label="Ignore whitespace"
                    onSelect={() => { setIgnoreWhitespace(!ignoreWhitespace); closeMore(); }}
                  />
                  <div className="my-1 h-px bg-octo-hairline-soft" aria-hidden />
                </>
              )}
              <MoreItem
                role="menuitem"
                Icon={FlaskConical}
                label={testCommand ? `Tests · ${testCommand}` : "Set a test command"}
                onSelect={() => { setMoreOpen(false); setTestsOpen(true); }}
              />
              <MoreItem
                role="menuitem"
                Icon={History}
                label="Commit history"
                onSelect={() => { setMoreOpen(false); setShowHistory(true); }}
              />
            </div>
          )}

          {testsOpen && (
            <div
              ref={testsPopoverRef}
              role="dialog"
              aria-label="Test command"
              className={`octo-menu-enter absolute right-0 top-[calc(100%+6px)] z-30 w-72 rounded-pop border border-octo-hairline p-3 ${LIFTED_GROUND}`}
              style={{ transformOrigin: "top right" }}
            >
              <p className="octo-label m-0 mb-2 leading-none">Test command</p>
              <div className="flex items-center gap-1.5">
                <input
                  value={testCommand}
                  onChange={(e) => setTestCommand(e.target.value)}
                  onBlur={() => void saveTestCommand()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { void saveTestCommand(); handleRunTests(); setTestsOpen(false); }
                    if (e.key === "Escape") { e.stopPropagation(); setTestsOpen(false); }
                  }}
                  aria-label="Test command"
                  className="h-7 min-w-0 flex-1 rounded-control border border-octo-border-strong bg-octo-onyx px-2 font-mono text-[12px] text-octo-ivory outline-none transition-colors focus:border-octo-brass placeholder:font-sans placeholder:text-octo-mute"
                  placeholder="npm test"
                  autoFocus
                />
                <Button
                  variant="ghost"
                  icon={Play}
                  onClick={() => { void saveTestCommand(); handleRunTests(); }}
                  disabledReason={testRunning ? "The tests are running" : !testCommand.trim() ? "Type a test command first" : null}
                  aria-label="Run tests"
                  title="Run tests"
                >
                  Run
                </Button>
              </div>
            </div>
          )}

          {/* The review pass + Accept all — diff view, with changes to act on */}
          {viewMode === "diff" && fileCount > 0 && (
            <>
              <button
                type="button"
                onClick={() => setAiOpen((v) => !v)}
                data-tour="review-ai-pass"
                aria-label="Review this change with a model"
                aria-pressed={aiOpen}
                title={
                  aiFindingCount != null && aiFindingCount > 0
                    ? `Review this change with a model · ${aiFindingCount} finding${aiFindingCount === 1 ? "" : "s"}`
                    : "Review this change with a model"
                }
                className={`${ICON_BUTTON_CLASS} ${aiFindingCount != null && aiFindingCount > 0 ? "w-auto gap-1 px-1.5" : ""}`}
              >
                <ScanSearch size={15} aria-hidden />
                {aiFindingCount != null && aiFindingCount > 0 && (
                  <span className="font-mono text-[11px] octo-tabular">{aiFindingCount}</span>
                )}
              </button>

              {!readOnly && !turnView && (
                <Button
                  variant="ink"
                  icon={Check}
                  onClick={handleAcceptAll}
                  tour={tourId("review-accept-all")}
                  aria-label="Accept all changes"
                  title="Stage every change. Commit from the navigator."
                  className="ml-1"
                >
                  Accept all
                </Button>
              )}
            </>
          )}
        </div>
      </header>

      {/* ── Content area ────────────────────────────────────────── */}
      <div className="relative min-h-0 flex-1">
        {/* Diff view */}
        {viewMode === "diff" && (
          <DiffView
            // A source switch is a different diff: its viewed/collapsed marks
            // and focus start fresh rather than reading as "changed since viewed".
            key={diffKey}
            active={active}
            files={shownFiles}
            changedBy={changedBy.byPath}
            workspacePath={workspacePath}
            workspaceId={workspaceId}
            diffWorkspaceId={diffWorkspaceId}
            readOnly={readOnly}
            revertOnly={turnView}
            // The committed side matches the disk only while the tree is
            // clean; a turn's side, only until something changes after it.
            diskContext={turnView ? false : !readOnly || workingCount === 0}
            empty={{ source, commitsAhead, base, workingCount, ignoreWhitespace, turnRead: turnView ? turnRead : null }}
            status={diffStatus}
            unshown={shownUnshown}
            onRetry={onRetryDiff}
            onShowCommitted={() => onSourceChange?.("committed")}
            stagedCount={
              gitStatus?.changedFiles.filter((f) => f.staged).length ?? 0
            }
            onAccept={accept}
            onReject={reject}
            onWhy={(filePath, hunkIdx) => {
              // A second Why? on the same hunk folds the drawer away.
              if (liveWhy && liveWhy.filePath === filePath && liveWhy.hunkIdx === hunkIdx) {
                setWhy(null);
                return;
              }
              const hunk = diffFiles.find((f) => f.filePath === filePath)?.hunks[hunkIdx];
              if (!hunk) return;
              // Refresh the edit→message links each time so the drawer reflects
              // edits the agent made after this canvas mounted (not a stale snapshot).
              ipc.listFileEdits(workspaceId).then(setFileEdits).catch(() => {});
              setWhy({ filePath, hunkIdx, fingerprint: hunkFingerprint(hunk), scope: whyScope });
            }}
            why={
              liveWhy && {
                filePath: liveWhy.filePath,
                hunkIdx: liveWhy.hunkIdx,
                drawer: <WhyDrawer filePath={liveWhy.filePath} fileEdits={fileEdits} onClose={() => setWhy(null)} />,
              }
            }
            onOpen={(filePath, line) => onOpenFileAtLine?.(filePath, line)}
            onViewedChange={onViewedChange}
            onFocusCommit={onFocusCommit}
            onFocusFilter={onFocusFilter}
          />
        )}

        {/* Editor mode — render children (EditorTabs + EditorPane) */}
        {viewMode === "editor" && (
          <div className="absolute inset-0 flex flex-col">{children}</div>
        )}

        {/* The review pass — a card that slides over the right of the diff.
            Clicking a finding scrolls + flashes its line in the diff behind
            it; Edit opens the file in the editor at the line. */}
        {viewMode === "diff" && aiOpen && (
          <aside
            className={`octo-fade-in absolute inset-y-0 right-0 z-20 flex w-[340px] max-w-full flex-col overflow-hidden rounded-card border border-octo-hairline ${LIFTED_GROUND}`}
            aria-label="Review pass"
          >
            <AiReviewPanel
              embedded
              workspaceId={workspaceId}
              gitDiff={gitDiff}
              onJump={jumpToDiff}
              onEdit={(file, line) => onOpenFileAtLine?.(file, line ?? 1)}
              onClose={() => setAiOpen(false)}
            />
          </aside>
        )}
      </div>

      {/* ── Reject-undo card ─────────────────────────────────────── */}
      {undo && (
        <div
          role="status"
          className="octo-rise-in mt-2 flex shrink-0 items-center gap-3 rounded-card border border-octo-hairline-soft bg-octo-panel py-1.5 pl-3.5 pr-1.5 text-[12.5px] text-octo-sage shadow-[var(--lift-soft)]"
        >
          {undo.error ? (
            <span className="text-octo-rouge">Couldn&apos;t undo automatically: the file changed since the hunk was rejected.</span>
          ) : (
            <>
              <span>{turnView ? "Hunk reverted in the working tree." : "Hunk rejected."}</span>
              <Button
                variant="ghost"
                onClick={async () => {
                  try {
                    await ipc.applyHunk(workspacePath, undo.rawText);
                    onDiffChange?.();
                    setUndo(null);
                  } catch (e) {
                    console.error("undo (apply_hunk) failed:", e);
                    setUndo((u) => (u ? { ...u, error: true } : null));
                  }
                }}
              >
                Undo
              </Button>
            </>
          )}
          <IconAction icon={X} label="Dismiss" onClick={() => setUndo(null)} className="ml-auto" />
        </div>
      )}

      {/* ── Test result card ─────────────────────────────────────── */}
      {testResult && (
        <div className="mt-2 shrink-0">
          <TestDrawer result={testResult} onClose={() => setTestResult(null)} />
        </div>
      )}

      {showHistory && (
        <HistoryModal
          projectPath={workspacePath}
          onClose={() => setShowHistory(false)}
          onRepoChanged={() => onDiffChange?.()}
        />
      )}
    </div>
  );
}

// ─── More menu item ────────────────────────────────────────────────

function MoreItem({
  role,
  checked,
  Icon,
  label,
  onSelect,
}: {
  role: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  checked?: boolean;
  Icon?: LucideIcon;
  label: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={role === "menuitem" ? undefined : !!checked}
      onClick={onSelect}
      title={label}
      className="flex h-7 w-full items-center gap-2 rounded-control px-2 text-left text-[12.5px] text-octo-ivory transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
    >
      <span className="flex w-3.5 shrink-0 justify-center">
        {Icon ? (
          <Icon size={14} aria-hidden className="text-octo-mute" />
        ) : (
          <Check size={14} aria-hidden className={`text-octo-brass ${checked ? "visible" : "invisible"}`} />
        )}
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </button>
  );
}

// ─── Why? drawer (agent origin) ────────────────────────────────────

interface WhyDrawerProps {
  filePath: string;
  fileEdits: FileEdit[];
  onClose: () => void;
}

/** The hunk a Why? was asked on: its file, its index then, its content, and
 *  the diff it was asked in (workspace and source). */
interface WhyTarget {
  filePath: string;
  hunkIdx: number;
  fingerprint: string;
  scope: string;
}

/** Where the Why? drawer stands in the diff on screen: `why` itself while its
 *  hunk is still at its index, the same target at the hunk's new index if it
 *  moved, or null once the hunk, its file or its diff is gone. */
export function resolveWhy(
  why: WhyTarget | null,
  scope: string,
  files: DiffFile[],
): WhyTarget | null {
  if (!why || why.scope !== scope) return null;
  const file = files.find((f) => f.filePath === why.filePath);
  if (!file) return null;
  const at = file.hunks[why.hunkIdx];
  if (at && hunkFingerprint(at) === why.fingerprint) return why;
  const moved = file.hunks.findIndex((h) => hunkFingerprint(h) === why.fingerprint);
  return moved < 0 ? null : { ...why, hunkIdx: moved };
}

function WhyDrawer({ filePath, fileEdits, onClose }: WhyDrawerProps) {
  const [message, setMessage] = useState<ChatMessage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Esc to close
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented && !isModalOpen()) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Look up the agent message that produced this file's edit.
  useEffect(() => {
    let cancelled = false;
    setMessage(null);
    setError(null);
    setLoading(true);
    // Match on either path being a tail of the other (a recorded edit may be
    // absolute or repo-relative; the diff path is repo-relative), then fall
    // back to a basename match so a real agent edit is still attributed.
    const base = (p: string) => p.split("/").pop() ?? p;
    const edit =
      fileEdits.find(
        (e) =>
          e.filePath === filePath ||
          filePath.endsWith("/" + e.filePath) ||
          e.filePath.endsWith("/" + filePath),
      ) ?? fileEdits.find((e) => base(e.filePath) === base(filePath));
    if (edit?.messageId == null) {
      setError(
        "This change isn't attributed to an agent turn — it was hand-written, or made outside an agent run.",
      );
      setLoading(false);
      return;
    }
    ipc
      .getMessage(edit.messageId)
      .then((msg) => {
        if (!cancelled) setMessage(msg);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, fileEdits]);

  return (
    // Under the hunk's header (spec §3.10): the turn that wrote the change,
    // then what it said. Esc or the close button folds it away.
    <div
      role="region"
      aria-label="Agent origin"
      data-testid="review-why-drawer"
      className="octo-fade-in border-b border-octo-hairline-soft bg-octo-panel px-3 py-2.5 text-[12.5px] leading-[1.5] text-octo-sage"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {loading && <p className="m-0 text-octo-mute">Looking up the agent turn…</p>}
          {error && <p className="m-0">{error}</p>}
          {message && (
            <>
              <p className="m-0 font-semibold text-octo-ivory">
                {[
                  message.role === "assistant" ? "Agent turn" : message.role === "user" ? "Your message" : message.role,
                  new Date(message.createdAt).toLocaleTimeString(),
                  message.model,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <p className="octo-selectable m-0 mt-0.5 max-h-32 overflow-y-auto whitespace-pre-wrap text-octo-sage">
                {message.content.length > 800 ? message.content.slice(0, 800) + "…" : message.content}
              </p>
            </>
          )}
        </div>
        <IconAction icon={X} label="Close (Esc)" onClick={onClose} />
      </div>
    </div>
  );
}
