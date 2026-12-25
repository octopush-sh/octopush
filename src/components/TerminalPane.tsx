import { useEffect, useLayoutEffect, useRef, useCallback, useState } from "react";
import { ChevronRight, RotateCcw } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { ipc } from "../lib/ipc";
import { copyToClipboard } from "../lib/clipboard";
import { attachOsc52Clipboard } from "../lib/osc52";
import { registerTerminalBuffer } from "../lib/terminalBuffers";
import { joinWrappedRows } from "../lib/talkContext";
import { activatePathLink, activateWebLink, pathLinksAt } from "../lib/terminalPathLinks";
import type {
  PtyAttentionEvent,
  PtyBarrierEvent,
  PtyBarrierProofEvent,
  PtyDataEvent,
  PtyExitEvent,
  PtyForegroundEvent,
  PtyReattachedEvent,
  PtyRestartedEvent,
  PtySettledEvent,
} from "../lib/types";
import { useAttentionStore } from "../stores/attentionStore";
import { clearsWait, nextShownWaiting, nextStopped, type ShownWaitingEvent } from "../lib/attentionFocus";
import { claudeWaitReason, notifyClaudeWaiting } from "../lib/claudeWaiting";
import { sessionAgent, useTerminalsStore } from "../stores/terminalsStore";
import { useTerminalPrefs, type TerminalGround, type TerminalPrefs } from "../stores/terminalPrefsStore";
import { ptySizeHeld, useTerminalLayoutStore } from "../stores/terminalLayoutStore";
import { getXtermTheme, xtermMinimumContrast } from "../lib/xtermTheme";
import { xtermPrefOptions } from "../lib/terminalOptions";
import { sessionHeaderFits } from "../lib/sessionHeader";
import { terminalPad } from "../lib/tokens";
import { prefersReducedMotion } from "../lib/motion";
import { legacyAltArrowSequence } from "../lib/xtermAltArrow";
import { isTypedInput } from "../lib/xtermReports";
import { isMac } from "../lib/platform";
import { describeSpawnFailure, spawnErrorDetail } from "../lib/spawnFailure";
import { SETUP_EXIT_OSC, parseSetupExit } from "../lib/setupRun";
import { remeasureOnFontLoad } from "../lib/xtermFontLoad";
import { Reveal } from "./primitives/Reveal";
import { OctoMark } from "./icons/OctoMark";
import { Button, FOCUS_RING } from "./controls/Button";
import { pushToast } from "./Toasts";
import { SessionHeader } from "./run/SessionHeader";

// Terminal zoom bounds. The zoom is session-local (not persisted): each pane
// opens at the font size Settings › Appearance › Terminal sets, ⌘0 returns
// to it, and a new size there resets every pane's zoom to it.
const ZOOM_MIN = 8;
const ZOOM_MAX = 28;

/** The xterm options the terminal prefs decide, at `fontSize`. */
function prefOptions(prefs: TerminalPrefs, fontSize = prefs.fontSize) {
  return xtermPrefOptions(prefs, { reducedMotion: prefersReducedMotion(), fontSize });
}

/** How long a folding session header stays mounted: past the standard clock
 *  (280ms), so its line leaves with the fold. */
const HEADER_LEAVE_MS = 400;

/** When the pane first checks that the session header's glide is over, if
 *  its `transitionend` hasn't said so: the standard clock the Reveal runs on
 *  (280ms) and two frames. At once under Reduce motion, where the glide is
 *  instant. A glide still running then (it started late) is checked again
 *  every `HEADER_GLIDE_RECHECK_MS`, at most `HEADER_GLIDE_RECHECKS` times. */
export const HEADER_GLIDE_MS = 320;
const HEADER_GLIDE_RECHECK_MS = 80;
const HEADER_GLIDE_RECHECKS = 8;

/** Whether `el`'s own height glide (its `grid-template-rows` transition) is
 *  still running. False where the platform can't say. */
function glideRunning(el: HTMLElement | null): boolean {
  const animations = el?.getAnimations?.() ?? [];
  return animations.some(
    (a) => (a as { transitionProperty?: string }).transitionProperty === "grid-template-rows" && a.playState === "running",
  );
}

/** The prefs fields that change xterm's own options (the ground and the
 *  density change the theme and the stylesheet instead). */
const XTERM_PREF_KEYS = ["font", "fontSize", "lineHeight", "cursorStyle", "cursorBlink"] as const;

/** The height of one of xterm's rows in CSS pixels, as it laid them out: the
 *  render service's cell, the figure the FitAddon divides by. Null before
 *  xterm has measured. Private API, read the way the FitAddon reads it. */
export function cellHeightOf(term: Terminal): number | null {
  type Core = { _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } } };
  const h = (term as unknown as Core)._core?._renderService?.dimensions?.css?.cell?.height;
  return typeof h === "number" && h > 0 ? h : null;
}

// How long a foreground "idle" lingers before the rail bar stops marching, so a
// brief mid-task quiet gap doesn't flicker it off. A re-busy within the window
// cancels the pending idle.
const BUSY_OFF_LINGER_MS = 1500;

/** The line a pane shows when its shell was restarted behind the process
 *  barrier (`pty://restarted`, #1275). */
export const RESTARTED_NOTE =
  "[restarted behind the process barrier: this workspace's mission now ships nothing]";

/** What still holds in a ship-nothing terminal the barrier isn't proven in. */
const STILL_REFUSED = "git push is still refused; gh and the publish and deploy tools may run unchecked here.";

/** The line a pane shows for its shell's barrier proof (`pty://barrier`,
 *  #1787), or null for none: a proven shell is quiet, unless it proves itself
 *  after the pane said it wasn't. A sign-in setting its startup files kept
 *  (#1790) is said beside any verdict: the barrier holds without it. */
export function barrierLine(ev: PtyBarrierProofEvent): string | null {
  const lines = [proofLine(ev), blindsLine(ev.blinds ?? 0)].filter((line) => line !== null);
  return lines.length > 0 ? lines.join(" ") : null;
}

function blindsLine(blinds: number): string | null {
  if (blinds < 1) return null;
  const [settings, them] = blinds === 1 ? ["1 sign-in setting isn't", "it"] : [`${blinds} sign-in settings aren't`, "them"];
  return (
    `[${settings} held: this shell's startup files mark ${them} readonly, so cargo, glab or podman may use your sign-in ` +
    `when they run outside Octopush's check. Take the readonly off ${them} there.]`
  );
}

function proofLine(ev: PtyBarrierProofEvent): string | null {
  switch (ev.state) {
    case "proven":
      return ev.late ? "[process barrier proven.]" : null;
    case "fell": {
      const still = ev.pushHeld ? STILL_REFUSED : "git push, gh and the publish and deploy tools may run unchecked here.";
      return `[process barrier not held: after this shell's startup files, ${ev.missing ?? "something is missing"}. ${still}]`;
    }
    case "unproven":
      return `[process barrier not proven: this shell hasn't reported after its startup files. ${STILL_REFUSED}]`;
    case "replaced":
      return "[process barrier not proven: this terminal's shell was replaced by another program.]";
    default:
      return null;
  }
}

/** The line a pane shows as a ship-nothing terminal's shell starts, when this
 *  Mac has a tool that finds no sign-in there (`pty://barrier`, `blinded`,
 *  #1790): which, and what to do. */
export function blindedNote(tools: string[]): string {
  const one = tools.length === 1;
  const names = one ? tools[0] : `${tools.slice(0, -1).join(", ")} and ${tools[tools.length - 1]}`;
  return (
    `[${names} ${one ? "finds" : "find"} no sign-in here outside Octopush's check, such as by full path: this mission ships nothing. ` +
    `Run ${one ? "it" : "them"} by name, and a call the check allows uses your own.]`
  );
}

/** The line a pane shows when its terminal's shell is one the process
 *  barrier has no wrapper for (`pty://barrier`, `unwrapped`, #1786): what
 *  still holds there, and what its startup files can undo. */
export function barrierNote(shell: string): string {
  return (
    `[process barrier: this terminal runs ${shell}. git push is refused here. ` +
    "gh and the publish and deploy tools are checked only while the barrier's folder stays first on PATH, " +
    `and ${shell}'s startup files can move it. A zsh, bash, sh or dash terminal puts it back first after its startup files.]`
  );
}

interface Props {
  /** Stable terminal record id — used as React key; never changes for this tab. */
  terminalId: string;
  /** The owning workspace id — used to surface attention pings on the rail
   *  when a BEL fires in a hidden terminal. */
  workspaceId: string;
  /** Filesystem path of the workspace root, used when spawning the PTY. */
  workspacePath: string;
  /** Workspace name for the "Starting shell in …" line; falls back to the
   *  last segment of `workspacePath`. */
  workspaceName?: string;
  /** Human label shown in the session name. */
  label: string;
  /** On screen in the active mode. A shown pane never pings for attention. */
  shown: boolean;
  /** The pane the user works in: takes keyboard focus and OSC 52 copies.
   *  Only meaningful while shown. */
  focused: boolean;
  /** Incremented by parent when layout changes (sidebar/tokens/split toggle). */
  layoutVersion?: number;
  /** Called once the PTY session has been successfully spawned. */
  onSpawn?: () => void;
  /** Called when spawn-or-attach is rejected (no shell, sandbox denial,
   *  daemon down). The pane shows its own error state with a retry. */
  onSpawnError?: () => void;
  /** Called once, when the PTY's first output reaches xterm and the
   *  "Starting shell in …" line gives way to the prompt. */
  onFirstOutput?: () => void;
  /** Called when the PTY process exits. */
  onExit?: () => void;
  /**
   * Called when this terminal is successfully reattached to a surviving daemon
   * session (i.e. after an Octopush restart).  The parent uses this to mark
   * the terminal as `restored` in the store, for whatever surface shows the
   * Restored badge (the Companion no longer does).
   */
  onReattach?: () => void;
  /**
   * Called when the user ⌘/Ctrl-clicks a file-path link in the terminal
   * output. Receives the path as printed, relative to the workspace or
   * absolute (a `~/` path arrives with the home folder put in), and the
   * 1-based `line` and `col` of a `:line[:col]` suffix. The parent routes it
   * through Review → Editor.
   */
  onOpenFile?: (path: string, line?: number, col?: number) => void;
}

export function TerminalPane({
  terminalId,
  workspaceId,
  workspacePath,
  workspaceName,
  label,
  shown,
  focused,
  layoutVersion,
  onSpawn,
  onSpawnError,
  onFirstOutput,
  onExit,
  onReattach,
  onOpenFile,
}: Props) {
  // The raw error of the last rejected spawn, or null while the session is
  // fine. Drives the "Session didn't start" state over the canvas.
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  // False until the PTY's first output (the prompt, or replayed scrollback)
  // reaches xterm. Until then the canvas shows "Starting shell in …" in the
  // prompt's slot instead of a blank pane.
  const [hasOutput, setHasOutput] = useState(false);
  const hasOutputRef = useRef(false);
  // Re-runs the spawn-or-attach of the mounted terminal ("Try the shell again").
  const spawnRef = useRef<() => void>(() => {});
  // Ref so the link provider (registered once on mount) always reads the
  // latest callback without re-registering on every prop change.
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  // Keep the latest `shown`/`focused` flags accessible inside the BEL and
  // OSC 52 handlers, which are registered once and would otherwise capture
  // the mount-time value.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const focusedRef = useRef(shown && focused);
  focusedRef.current = shown && focused;
  // While a divider is dragged, or a mode switch's Companion fold glides,
  // refit on animation frames but hold the PTY's size (no SIGWINCH storm)
  // until pointer-up or the glide's end: one resize per change.
  const resizing = useTerminalLayoutStore(ptySizeHeld);
  // The terminal ground (Settings › Appearance, the Run card's head): xterm
  // alone changes, never the pane's caption or the card around it.
  const ground = useTerminalPrefs((s) => s.ground);
  // The density's padding is the stylesheet's (`data-density` below); the
  // pane refits through its ResizeObserver when the padding moves.
  const density = useTerminalPrefs((s) => s.density);
  // One of xterm's rows as it really laid them out, read after every fit:
  // the zoom, xterm's own rounding and its refusal of rows shorter than the
  // face all show in it. The session header's room rule counts in it.
  const [cellHeight, setCellHeight] = useState<number | null>(null);
  // The agent CLI holding this session, if any (`sessionAgent`): while the
  // PTY's foreground job, as the daemon reports it, is an agent CLI. Not
  // `busy`, which drops whenever the agent waits at its prompt: a header
  // that followed it folded and reopened every few seconds, and each fold
  // resized the PTY, so the agent redrew, read busy again and reopened it.
  // A primitive, so the pane re-renders only when that changes.
  const agentCommand = useTerminalsStore((s) =>
    sessionAgent(s.terminalsByWs[workspaceId]?.find((x) => x.id === terminalId)),
  );
  // The last agent the header named, kept while it folds away so its line
  // leaves with it instead of blanking first, then let go: a folded header
  // for an agent that has left reads nothing more.
  const [leaving, setLeaving] = useState<string | null>(null);
  useEffect(() => {
    if (agentCommand) {
      setLeaving(agentCommand);
      return;
    }
    const t = setTimeout(() => setLeaving(null), HEADER_LEAVE_MS);
    return () => clearTimeout(t);
  }, [agentCommand]);
  // The pane's own height (the wrapper's), which decides whether the header
  // fits. The header lives inside it, so showing or folding the header never
  // changes the answer.
  const [paneHeight, setPaneHeight] = useState(0);
  const resizingRef = useRef(resizing);
  resizingRef.current = resizing;
  // True while the session header glides open or shut (HEADER_GLIDE_MS).
  // The pane neither fits nor resizes the PTY meanwhile: xterm keeps its
  // rows and the box clips them, then one fit and at most one PTY resize land
  // once the glide has settled (see the effect after `headerOpen`).
  const headerGlideRef = useRef(false);
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  // Outer wrapper — the pane's stable box, observed by ResizeObserver.
  const wrapperRef = useRef<HTMLDivElement>(null);
  // The padded box on the terminal's ground (`.xterm-container`).
  const containerRef = useRef<HTMLDivElement>(null);
  // Where xterm attaches its DOM: the padded box's content, unpadded, so the
  // FitAddon's rows and columns are exactly what fits (see `.xterm-host`).
  const hostRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<Terminal | null>(null);
  // Current terminal font size (zoom level). Session-local, not persisted.
  const fontSizeRef = useRef(useTerminalPrefs.getState().fontSize);
  // Track last known size to avoid no-op resize IPC calls.
  const lastSizeRef = useRef<{ rows: number; cols: number }>({ rows: 0, cols: 0 });
  // The PTY session id — for TerminalPane this is always equal to `terminalId`
  // because we use the DB terminal record id as the PTY id end-to-end.
  const ptySessionIdRef = useRef<string | null>(null);
  // Pending "stop marching" timer for the rail processing bar (linger debounce).
  const busyOffTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Stable ref wrappers so effect cleanup sees up-to-date callbacks.
  const onSpawnRef = useRef(onSpawn);
  const onSpawnErrorRef = useRef(onSpawnError);
  const onFirstOutputRef = useRef(onFirstOutput);
  const onExitRef = useRef(onExit);
  const onReattachRef = useRef(onReattach);
  onSpawnRef.current = onSpawn;
  onSpawnErrorRef.current = onSpawnError;
  onFirstOutputRef.current = onFirstOutput;
  onExitRef.current = onExit;
  onReattachRef.current = onReattach;

  // What this session, while on screen, is waiting on (its caption reads it).
  const applyShownWaiting = useCallback(
    (event: ShownWaitingEvent) => {
      const store = useAttentionStore.getState();
      const current = store.waitingByTerminal[terminalId] ?? null;
      const next = nextShownWaiting(current, event);
      if (next !== current) store.setShownWaiting(terminalId, next);
      // The same answers end the wait the session tabs mark while it is off screen.
      if (clearsWait(event)) store.clearWait(terminalId);
      // "stopped by you", after Claude Code's `Interrupt` hook.
      store.setStopped(terminalId, nextStopped(terminalId in store.stoppedByTerminal, event));
    },
    [terminalId],
  );

  const syncSize = useCallback(() => {
    const fit = fitRef.current;
    const term = termRef.current;
    const ptyId = ptySessionIdRef.current;
    if (!fit || !term || !ptyId) return;
    // The session header is gliding: a fit now would step xterm's rows on
    // frames of it and send the agent a resize mid-glide, each one a full
    // redraw. The glide's end fits once, on the settled box.
    if (headerGlideRef.current) return;
    // Don't fit if the container is hidden (0×0).
    const wrapper = wrapperRef.current;
    if (!wrapper || wrapper.clientWidth === 0 || wrapper.clientHeight === 0) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    const cell = cellHeightOf(term);
    if (cell !== null) setCellHeight(cell);
    // Mid-drag: the pane refits, the PTY hears about it on pointer-up.
    if (resizingRef.current) return;
    const { rows, cols } = term;
    const last = lastSizeRef.current;
    // Only send resize to PTY if dimensions actually changed.
    if (rows !== last.rows || cols !== last.cols) {
      lastSizeRef.current = { rows, cols };
      ipc.resizeSession(ptyId, rows, cols).catch(() => {});
    }
  }, []);

  // Create xterm + spawn PTY once on mount (keyed by terminalId).
  useEffect(() => {
    if (!containerRef.current || !hostRef.current) return;

    const prefs = useTerminalPrefs.getState();
    const term = new Terminal({
      // The font, its size, the line height and the cursor: Settings ›
      // Appearance › Terminal (lib/terminalOptions.ts). The blink stops under
      // Reduce motion.
      ...prefOptions(prefs),
      theme: getXtermTheme(prefs.ground),
      // Our own ANSI inks already clear this on their ground; xterm lifts only
      // what a program brings for another ground (lib/xtermTheme.ts).
      minimumContrastRatio: xtermMinimumContrast(prefs.ground),
      // Bold may brighten: in our palette a bright slot equals its colour
      // except white (dim → text) and black (ground → faint ink), so bold only
      // ever moves those two toward more contrast (xtermTheme.test.ts).
      drawBoldTextInBrightColors: true,
      allowProposedApi: true,
      scrollback: 10000,
      // When a program owns the mouse (Claude Code's fullscreen renderer,
      // tmux with mouse on, vim `mouse=a`) a plain drag goes to the program
      // and xterm makes no selection of its own. On macOS xterm offers NO
      // modifier to override that unless this is on — Shift only works on
      // other platforms (xterm's SelectionService.shouldForceSelection) — so
      // Option-drag is the escape hatch back to a native selection and the
      // clipboard bridge below. Cost: Option-click no longer reaches a
      // mouse-mode program. Plain clicks, and mouse-mode-off shells, are
      // untouched.
      macOptionClickForcesSelection: true,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    // Whether the pointer is over a link, a path or a URL (each provider's
    // hover/leave). A macOS Ctrl-click on one is the link's, not a secondary
    // click: see the `contextmenu` guard below.
    let overLink = false;
    const linkHover = {
      hover: () => {
        overLink = true;
      },
      leave: () => {
        overLink = false;
      },
    };
    // URLs open on ⌘/Ctrl-click, like the path links below.
    term.loadAddon(new WebLinksAddon((event, uri) => activateWebLink(event, uri), linkHover));
    term.open(hostRef.current);
    termRef.current = term;
    fitRef.current = fit;
    fontSizeRef.current = prefs.fontSize;
    // Talk's `@session` reads what this session shows (lib/terminalBuffers).
    const unregisterBuffer = registerTerminalBuffer(terminalId, () => {
      const buf = term.buffer.active;
      const rows: { text: string; wrapped: boolean }[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        // Untrimmed: a wrap may fall on a space; joinWrappedRows trims each
        // logical line's end once.
        rows.push({ text: line?.translateToString(false) ?? "", wrapped: !!line?.isWrapped });
      }
      return joinWrappedRows(rows);
    });

    // Follow Octopush theme switches: themeStore.applyThemeToDom fires
    // `octo:theme` after writing the new tokens to :root. xterm can't read
    // `var(--…)` directly, so rebuild its theme from the live tokens (see
    // lib/xtermTheme.ts · getXtermTheme) and assign it in place — no remount.
    const onThemeChange = () => {
      const g = useTerminalPrefs.getState().ground;
      term.options.theme = getXtermTheme(g);
      term.options.minimumContrastRatio = xtermMinimumContrast(g);
    };
    window.addEventListener("octo:theme", onThemeChange);
    // The terminal prefs changed (Settings › Appearance › Terminal, the Run
    // card's ground toggle). Everything applies to the live xterm, in place:
    // no remount, no lost scrollback.
    const unsubscribePrefs = useTerminalPrefs.subscribe((next, prev) => {
      // The ground: the same rebuild as a theme switch, with the pane's
      // entrance replayed so the new ground fades in rather than flips
      // (`.octo-fade-in`; off under reduced motion).
      if (next.ground !== prev.ground) {
        term.options.theme = getXtermTheme(next.ground);
        term.options.minimumContrastRatio = xtermMinimumContrast(next.ground);
        replayEntrance(containerRef.current);
      }
      if (!XTERM_PREF_KEYS.some((k) => next[k] !== prev[k])) return;
      // A new size in Settings is every pane's new zoom origin.
      if (next.fontSize !== prev.fontSize) fontSizeRef.current = next.fontSize;
      Object.assign(term.options, prefOptions(next, fontSizeRef.current));
      // The cells changed size: rows and columns follow, and the PTY hears.
      syncSize();
    });
    // Reduce motion switched on (or off) while the pane is open: the blink
    // follows it at once, like the CSS motion the stylesheet neutralizes.
    const motionQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      term.options.cursorBlink = prefOptions(useTerminalPrefs.getState(), fontSizeRef.current).cursorBlink;
    };
    motionQuery?.addEventListener?.("change", onMotionChange);

    // ── Zoom ──────────────────────────────────────────────────────────
    // xterm has no built-in zoom: changing `fontSize` then refitting is the
    // whole mechanism. `syncSize` recomputes rows/cols and notifies the PTY,
    // so the inner app reflows to the new geometry. Half-pixel steps, as in
    // Settings, so a 12.5 setting zooms 13.5, 14.5, ….
    const applyFontSize = (next: number) => {
      const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(next * 2) / 2));
      if (clamped === term.options.fontSize) return;
      fontSizeRef.current = clamped;
      // The line height is a multiple of the font size: it follows the zoom.
      Object.assign(term.options, prefOptions(useTerminalPrefs.getState(), clamped));
      syncSize();
    };
    const zoomDefault = () => useTerminalPrefs.getState().fontSize;

    // ── Clipboard bridge ──────────────────────────────────────────────
    // xterm paints its OWN selection (not a native DOM range), so the
    // browser's Cmd-C and right-click "copy" never see the selected text —
    // Cmd-C copies nothing and right-click copies only the word under the
    // pointer. Bridge `term.getSelection()` to the system clipboard on
    // Cmd-C / Ctrl-Shift-C and on right-click-with-a-selection.
    if (typeof term.attachCustomKeyEventHandler === "function") {
      term.attachCustomKeyEventHandler((e) => {
        // Option+Left/Right word jumps — xterm 6 no longer rewrites these
        // itself (see lib/xtermAltArrow.ts). `input(…, true)` goes out through
        // onData → PTY exactly like a typed key.
        const altArrow = legacyAltArrowSequence(e, isMac());
        if (altArrow) {
          term.input(altArrow, true);
          e.preventDefault();
          e.stopPropagation();
          return false;
        }
        // Zoom: Cmd/Ctrl with +, -, or 0. `+` is Shift+= on most layouts, so
        // we don't exclude Shift here. Handled keys are not forwarded to the PTY.
        if (e.type === "keydown" && (e.metaKey || e.ctrlKey) && !e.altKey) {
          if (e.key === "=" || e.key === "+") {
            applyFontSize(fontSizeRef.current + 1);
            e.preventDefault();
            return false;
          }
          if (e.key === "-" || e.key === "_") {
            applyFontSize(fontSizeRef.current - 1);
            e.preventDefault();
            return false;
          }
          if (e.key === "0") {
            applyFontSize(zoomDefault());
            e.preventDefault();
            return false;
          }
        }
        if (
          e.type === "keydown" &&
          (e.key === "c" || e.key === "C") &&
          (e.metaKey || (e.ctrlKey && e.shiftKey))
        ) {
          const sel = term.getSelection();
          if (sel) {
            void copyToClipboard(sel); // implicit copy — silent on success
            e.preventDefault();
            return false; // handled — don't forward Cmd-C to the PTY
          }
        }
        return true;
      });
    }
    const copyEl = containerRef.current;
    // On macOS a Ctrl-click is also a secondary click and fires `contextmenu`
    // before the link opens on mouseup. Over a link that click is the link's:
    // no native menu, no copy, and xterm doesn't select the word under it
    // (this runs in the capture phase, ahead of xterm's own listener).
    const onLinkContextMenu = (e: MouseEvent) => {
      if (!overLink || !e.ctrlKey || !isMac()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    copyEl.addEventListener("contextmenu", onLinkContextMenu, true);
    const onContextMenu = (e: MouseEvent) => {
      const sel = term.getSelection?.();
      if (sel) {
        void copyToClipboard(sel); // implicit copy — silent on success
        e.preventDefault(); // suppress the native "copy word under cursor"
      }
    };
    copyEl.addEventListener("contextmenu", onContextMenu);

    // ── OSC 52: a program copies to the clipboard ──────────────────────
    // `ESC ] 52 ; Pc ; Pd ST` lets a program in the PTY set the system
    // clipboard — Claude Code's fullscreen renderer (copy-on-select over SSH,
    // and OSC-52-only in some builds), tmux `set-clipboard`, neovim, helix.
    // xterm drops it unless something registers for it. The mechanics —
    // write-only, UTF-8 decoding, the history gate, the pacing — live in
    // lib/osc52.ts; the backend tags replayed scrollback on `pty://data` so
    // history can never reach the clipboard. This pane only sets the policy.
    const osc52 = attachOsc52Clipboard(term, {
      // Only the pane the user works in, in a focused window: a hidden or
      // unfocused pane, or an Octopush sitting behind another app, must not
      // swap the clipboard under them.
      canCopy: () => focusedRef.current && document.hasFocus(),
      // Announced, unlike the user's own Cmd-C: nothing was pressed in
      // Octopush, so the toast is how they learn their clipboard changed.
      copy: (text) => void copyToClipboard(text, "Copied from the terminal"),
    });

    // The setup runner's exit report (src/lib/setupRun.ts). Honoured from
    // replayed history too: after a restart that is what restores the setup
    // terminal's state. The store ignores it outside setup terminals and
    // decides whether to announce it.
    const setupOsc = term.parser.registerOscHandler(SETUP_EXIT_OSC, (data) => {
      const code = parseSetupExit(data);
      if (code !== null) {
        useTerminalsStore.getState().reportSetupExit(workspaceIdRef.current, terminalId, code);
      }
      return true;
    });

    // Option+click, mouse-mode aware. xterm's alt-click-moves-cursor (on by
    // default) turns a quick Option+click into a burst of arrow-key presses
    // that walk the cursor to the clicked cell — handy at a prompt, but with
    // `macOptionClickForcesSelection` the same mouseup path now also runs
    // while a program tracks the mouse, where those arrows would land in the
    // program (Claude Code's composer, vim) as real keystrokes. xterm reads
    // the option at mouseup, so decide per gesture: on only while no program
    // has mouse tracking on.
    const onMouseDownCapture = () => {
      term.options.altClickMovesCursor = term.modes.mouseTrackingMode === "none";
    };
    copyEl.addEventListener("mousedown", onMouseDownCapture, true);

    // Ctrl + mouse wheel zoom. `passive: false` so we can preventDefault and
    // stop the browser's own pinch-zoom from firing underneath.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      applyFontSize(fontSizeRef.current + (e.deltaY < 0 ? 1 : -1));
    };
    copyEl.addEventListener("wheel", onWheel, { passive: false });

    // File-path links: ⌘/Ctrl-click a path the terminal printed to open it
    // (lib/terminalPathLinks). Absolute paths link from their root, `~/` is
    // the home folder, relative ones resolve against the workspace, a
    // `:line[:col]` lands the cursor there, and a path wrapped across rows is
    // one link. URLs stay the WebLinksAddon's (same modifier). A plain click does nothing:
    // agent output is full of paths, and selecting text in it must not jump
    // to Review.
    //
    // Some test environments stub Terminal without `registerLinkProvider`;
    // skip the link-provider registration there.
    if (typeof term.registerLinkProvider === "function") {
      term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const links = pathLinksAt(term.buffer.active, bufferLineNumber);
          callback(
            links.map((link) => ({
              range: link.range,
              text: link.text,
              ...linkHover,
              activate: (event) =>
                void activatePathLink(link, event, {
                  open: (path, line, col) => onOpenFileRef.current?.(path, line, col),
                  homeDir: ipc.homeDir,
                  fail: (path, e) =>
                    pushToast({
                      level: "error",
                      title: "Could not open file",
                      body: `${path}: ${String(e)}`,
                    }),
                }),
            })),
          );
        },
      });
    }

    // Debounced ResizeObserver — observe the WRAPPER (the pane's stable outer
    // box) and the HOST xterm opens in, whose box changes without the
    // wrapper's when the session header folds or the density's padding moves
    // (both on the standard clock: the debounce refits once they settle; the
    // header's glide refits on its own, once, at its end). Neither box shifts
    // as content flows. While a divider is dragged it refits once per
    // animation frame instead.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let resizeFrame = 0;
    let framePending = false;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries ?? []) {
        // A hidden pane measures 0: keep the height it had, so coming back on
        // screen never replays the header's fold.
        const h = entry.contentRect?.height ?? 0;
        if (entry.target === wrapperRef.current && h > 0) setPaneHeight(h);
      }
      if (resizeTimer) clearTimeout(resizeTimer);
      // The session header is gliding: its end refits.
      if (headerGlideRef.current) return;
      if (resizingRef.current) {
        if (!framePending) {
          framePending = true;
          resizeFrame = requestAnimationFrame(() => {
            framePending = false;
            syncSize();
          });
        }
        return;
      }
      resizeTimer = setTimeout(syncSize, 100); // 100ms debounce
    });
    if (wrapperRef.current) {
      ro.observe(wrapperRef.current);
    }
    ro.observe(hostRef.current);

    // PTY → term (listens on the global event bus; filters by session id).
    let unlistenData: UnlistenFn | undefined;
    let unlistenExit: UnlistenFn | undefined;
    let unlistenRestarted: UnlistenFn | undefined;
    let unlistenReattached: UnlistenFn | undefined;
    let unlistenBarrier: UnlistenFn | undefined;
    // The last barrier state this pane wrote a line for, so each shows once
    // per shell; a restart starts a new shell.
    let barrierShown: string | null = null;

    const markOutput = () => {
      if (hasOutputRef.current) return;
      hasOutputRef.current = true;
      setHasOutput(true);
      // The store reads the same moment: the session is `starting` until now.
      onFirstOutputRef.current?.();
    };

    listen<PtyDataEvent>("pty://data", (ev) => {
      if (ev.payload.sessionId !== ptySessionIdRef.current) return;
      markOutput();
      // `replay` marks scrollback the daemon is showing again after a
      // reattach; the OSC 52 gate must not act on it. `replayEnds` says the
      // daemon marks where that ends, so the tag is exact (see onData below).
      osc52.write(new Uint8Array(ev.payload.bytes), ev.payload.replay === true, ev.payload.replayEnds === true);
    }).then((u) => {
      unlistenData = u;
    });

    // Daemon-driven attention: when the daemon decides the PTY went
    // idle after a meaningful burst, it emits `pty://attention`; so does
    // the Claude Code hook poller, with the reason Claude is waiting.
    // We forward it to the attention store unless this pane is on
    // screen, where the user can already see it — there a hook reason
    // marks the pane's caption instead, so the one blocked pane in a grid
    // still stands out.
    let unlistenAttention: UnlistenFn | undefined;
    listen<PtyAttentionEvent>("pty://attention", (ev) => {
      if (ev.payload.sessionId !== ptySessionIdRef.current) return;
      const reason = ev.payload.reason ?? null;
      // A hook signal also notifies, unless the user is looking at this pane.
      const waiting = claudeWaitReason(reason);
      if (waiting) notifyClaudeWaiting(workspaceIdRef.current, waiting, shownRef.current);
      applyShownWaiting({ type: "attention", reason, shown: shownRef.current });
      if (shownRef.current) return;
      // Carry the terminal id so Run's session tabs can mark the session that rang
      // rather than the whole workspace.
      useAttentionStore
        .getState()
        .ping(workspaceIdRef.current, "terminal", terminalId, reason);
    }).then((u) => {
      unlistenAttention = u;
    });

    // Claude Code's `Stop` hook: the turn ended, so it is no longer waiting.
    // Its `Interrupt` hook ends it too, and the session reads "stopped by you".
    let unlistenSettled: UnlistenFn | undefined;
    listen<PtySettledEvent>("pty://settled", (ev) => {
      if (ev.payload.sessionId !== ptySessionIdRef.current) return;
      applyShownWaiting({ type: "settled", ending: ev.payload.ending === "interrupted" ? "interrupted" : undefined });
    }).then((u) => {
      unlistenSettled = u;
    });

    // Daemon-driven foreground state: a command started or stopped running in
    // this PTY. Feeds the rail's processing bar — updated regardless of whether
    // the pane is visible, so a background workspace's bar reflects its work.
    //
    // Busy=true applies immediately; busy=false lingers briefly so a short
    // quiet gap mid-task (e.g. an agent waiting on its API between output
    // bursts) doesn't flicker the bar off and back on — a re-busy within the
    // window cancels the pending idle.
    let unlistenForeground: UnlistenFn | undefined;
    // An event of this attachment carried the foreground job: the daemon
    // reports it, whatever the attach-time answer was (it can fail).
    let jobSeen = false;
    listen<PtyForegroundEvent>("pty://foreground", (ev) => {
      const ptyId = ptySessionIdRef.current;
      if (!ptyId || ev.payload.sessionId !== ptyId) return;
      if (busyOffTimerRef.current) {
        clearTimeout(busyOffTimerRef.current);
        busyOffTimerRef.current = undefined;
      }
      const wsId = workspaceIdRef.current;
      // The foreground job applies at once, never lingered: a later busy tick
      // cancels the linger below, and a job change lost with it would leave
      // the header naming an agent that has left.
      const job = ev.payload.job;
      if (job) {
        // Only a daemon that reports the job sends one, so this is proof of
        // it even when asking at attach time failed.
        jobSeen = true;
        useTerminalsStore.getState().setJobReported(wsId, ptyId, true);
        useTerminalsStore.getState().setJob(wsId, ptyId, job.shell ? null : (job.command ?? null));
      }
      if (ev.payload.busy) {
        // `command` is the daemon's argv summary; it feeds the session's role
        // icon (lib/sessionRole.ts) and is absent when the platform can't
        // resolve one, which the store treats as "leave the role alone".
        useTerminalsStore
          .getState()
          .setBusy(wsId, ptyId, true, ev.payload.command ?? null);
      } else {
        busyOffTimerRef.current = setTimeout(() => {
          busyOffTimerRef.current = undefined;
          useTerminalsStore.getState().setBusy(wsId, ptyId, false);
        }, BUSY_OFF_LINGER_MS);
      }
    }).then((u) => {
      unlistenForeground = u;
    });

    listen<PtyExitEvent>("pty://exit", (ev) => {
      if (ev.payload.sessionId !== ptySessionIdRef.current) return;
      markOutput();
      term.writeln("\r\n\x1b[2;37m[session exited]\x1b[0m");
      onExitRef.current?.();
    }).then((u) => {
      unlistenExit = u;
    });

    // Whether this pane said what the barrier holds in the shell it started
    // or attached to (`pty://barrier`).
    let barrierTold = false;

    // A terminal of a workspace whose mission ships nothing that ran from
    // before the posture changed: the backend replaced its shell with a fresh
    // one behind the process barrier, where the old one sat (#1275). The
    // output that follows is the new shell's, which may be told what the
    // barrier holds in it again (`pty://barrier`, below).
    listen<PtyRestartedEvent>("pty://restarted", (ev) => {
      if (ev.payload.sessionId !== ptySessionIdRef.current) return;
      markOutput();
      term.writeln(`\r\n\x1b[2;37m${RESTARTED_NOTE}\x1b[0m`);
      barrierShown = null;
      barrierTold = false;
      // A fresh shell holds the terminal: no agent from before holds it.
      useTerminalsStore.getState().setJob(workspaceIdRef.current, ev.payload.sessionId, null);
    }).then((u) => {
      unlistenRestarted = u;
    });

    // What the process barrier holds in this ship-nothing terminal's shell.
    // `unwrapped` (#1786): the shell, as the OS says it runs, is one the
    // barrier has no wrapper for; say what still holds there, once per shell.
    // The backend reads it on the sweep's pass and sends it once per shell
    // and attachment; its name is one of the shells it knows.
    // `blinded` (#1790): the tools on this Mac that find no sign-in in the
    // shell that just started; sent once per start.
    // A proof (#1787): what the shell proved once its startup files ran; one
    // line when it isn't held, isn't proven, or was replaced, and when it
    // proves itself late. The line is all it does: a proof never restarts a
    // terminal.
    listen<PtyBarrierEvent>("pty://barrier", (ev) => {
      const p = ev.payload;
      if (p.sessionId !== ptySessionIdRef.current) return;
      if (p.state === "unwrapped") {
        if (barrierTold || !/^[a-z0-9]+$/.test(p.shell)) return;
        barrierTold = true;
        markOutput();
        term.writeln(`\r\n\x1b[2;37m${barrierNote(p.shell)}\x1b[0m`);
        return;
      }
      if (p.state === "blinded") {
        const tools = p.tools.filter((tool) => /^[a-z-]+$/.test(tool));
        if (tools.length === 0) return;
        markOutput();
        term.writeln(`\r\n\x1b[2;37m${blindedNote(tools)}\x1b[0m`);
        return;
      }
      if (p.state === barrierShown) return;
      const line = barrierLine(p);
      barrierShown = p.state;
      if (!line) return;
      markOutput();
      term.writeln(`\r\n\x1b[2;37m${line}\x1b[0m`);
    }).then((u) => {
      unlistenBarrier = u;
    });

    // Fired by the backend when spawn_or_attach chose the reattach path.
    listen<PtyReattachedEvent>("pty://reattached", (ev) => {
      if (ev.payload.sessionId !== ptySessionIdRef.current) return;
      onReattachRef.current?.();
      // Apps that own the screen via alt-screen + sticky status bars
      // (Claude Code, htop, vim, etc.) don't recover cleanly from a
      // replayed byte stream because xterm starts in a fresh state but
      // the replay includes mid-session cursor positioning. Trigger a
      // SIGWINCH on the PTY a short while after reattach so the inner
      // app redraws its UI from scratch. The wiggle (cols-1 → cols) is
      // necessary because the daemon only forwards a SIGWINCH when the
      // dimensions actually change.
      setTimeout(() => {
        const ptyId = ptySessionIdRef.current;
        const t = termRef.current;
        if (!ptyId || !t) return;
        const { rows, cols } = t;
        if (rows < 1 || cols < 2) return;
        ipc
          .resizeSession(ptyId, rows, Math.max(1, cols - 1))
          .then(() => ipc.resizeSession(ptyId, rows, cols))
          .catch(() => {});
      }, 600);
    }).then((u) => {
      unlistenReattached = u;
    });

    // BEL → attention ping. Only fires when this terminal is hidden,
    // otherwise it'd just nag the user about a terminal they're already
    // looking at. xterm emits onBell for every \x07 it processes.
    const bellDisp = term.onBell(() => {
      if (shownRef.current) return;
      useAttentionStore.getState().ping(workspaceIdRef.current, "terminal", terminalId);
    });

    // Attention detection lives in the Rust daemon (see
    // `Session::check_attention`). The frontend just listens for
    // `pty://attention` events and routes them to the attention
    // store. This was moved out of the WebView in v0.1.11 because
    // five iterations of in-process heuristics couldn't beat the
    // timing drift + xterm.js buffer ambiguity + non-deterministic
    // AI output combination.

    // term → PTY
    const dataDisp = term.onData((data) => {
      const ptyId = ptySessionIdRef.current;
      if (!ptyId) return;
      // Only a key or paste answers a prompt — not xterm's own query replies
      // or mouse reports, which arrive here too.
      const typed = isTypedInput(data);
      // Replayed scrollback holds the queries programs once sent (a prompt's
      // or a CLI's device-attribute, cursor-position and colour queries);
      // xterm answers them again as it parses the history. Nobody asked now,
      // so the shell would take the answers as typed text: stray characters
      // at the prompt (#1739). Keys and pastes always go through. Only while
      // the history is marked as such: a daemon that doesn't mark the end of
      // its replay leaves live output tagged as history, and a live
      // program's queries and mouse reports must reach it.
      if (!typed && osc52.inMarkedHistory()) return;
      if (typed) applyShownWaiting({ type: "input" });
      ipc.writeTextToSession(ptyId, data).catch(() => {});
    });

    // Propagate xterm resize events to PTY (handles manual terminal resize).
    const resizeDisp = term.onResize(({ rows, cols }) => {
      const ptyId = ptySessionIdRef.current;
      if (!ptyId || resizingRef.current) return;
      const last = lastSizeRef.current;
      if (rows !== last.rows || cols !== last.cols) {
        lastSizeRef.current = { rows, cols };
        ipc.resizeSession(ptyId, rows, cols).catch(() => {});
      }
    });

    // Spawn-or-attach the PTY session.  We use the terminal record's stable id
    // as the PTY id so the daemon can find a surviving session on restart.
    let cancelled = false;
    // Register the id immediately so event listeners can match before the
    // IPC round-trip completes (rare race with very fast daemon response).
    ptySessionIdRef.current = terminalId;

    // Success and rejection are handled side by side (not `.then().catch()`)
    // so an exception in the success path can never be reported as a spawn
    // failure. A rejection shows the designed error state over the canvas,
    // never a raw error line inside the terminal.
    const spawn = () => {
      jobSeen = false;
      barrierTold = false;
      barrierShown = null;
      ipc.spawnOrAttachTerminal(terminalId, workspacePath, label).then(
        (result) => {
          if (cancelled) return;
          setSpawnError(null);
          // Whether this daemon reports the foreground job, learned as the
          // pane attaches: one left running from an older build doesn't, and
          // the session header then stays off (`sessionAgent`). A job seen
          // on an event already answered it, and a failed ask (false) never
          // undoes that.
          useTerminalsStore
            .getState()
            .setJobReported(workspaceIdRef.current, terminalId, result?.foregroundJob === true || jobSeen);
          // onReattach is fired by the pty://reattached event listener above,
          // which the backend emits before the first data chunk.
          onSpawnRef.current?.();
          // Fit now that the PTY is alive.
          requestAnimationFrame(() => {
            if (!cancelled) syncSize();
          });
        },
        (err: unknown) => {
          if (cancelled) return;
          setSpawnError(spawnErrorDetail(err));
          onSpawnErrorRef.current?.();
        },
      );
    };
    spawnRef.current = spawn;
    spawn();

    return () => {
      cancelled = true;
      spawnRef.current = () => {};
      if (resizeTimer) clearTimeout(resizeTimer);
      if (framePending) cancelAnimationFrame(resizeFrame);
      dataDisp.dispose();
      resizeDisp.dispose();
      bellDisp.dispose();
      osc52.dispose();
      setupOsc.dispose();
      ro.disconnect();
      unlistenData?.();
      unlistenExit?.();
      unlistenRestarted?.();
      unlistenBarrier?.();
      unlistenReattached?.();
      unlistenAttention?.();
      unlistenSettled?.();
      unlistenForeground?.();
      // The session left (closed, or its pane unmounted): nothing to mark.
      applyShownWaiting({ type: "hidden" });
      if (busyOffTimerRef.current) clearTimeout(busyOffTimerRef.current);
      window.removeEventListener("octo:theme", onThemeChange);
      unsubscribePrefs();
      motionQuery?.removeEventListener?.("change", onMotionChange);
      copyEl.removeEventListener("contextmenu", onContextMenu);
      copyEl.removeEventListener("contextmenu", onLinkContextMenu, true);
      copyEl.removeEventListener("mousedown", onMouseDownCapture, true);
      copyEl.removeEventListener("wheel", onWheel);
      unregisterBuffer();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      // Note: we intentionally do NOT kill the PTY here — the daemon owns it
      // and it should survive this TerminalPane unmounting (e.g. workspace
      // switch, Octopush restart).  The user explicitly kills a terminal via
      // Close session item of its tab's menu (a middle-click, or ⌘⌥K), which calls
      // ipc.deleteTerminal.
      ptySessionIdRef.current = null;
    };
    // terminalId is the React key — changes cause a full remount, not a re-run.
    // workspacePath + label intentionally not in deps: only used at spawn time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);

  // The terminal's face is a bundled web font (JetBrains Mono, styles.css):
  // once it has loaded, the options taken from the face are applied again
  // (the line height is converted with the face's own height, which a pane
  // opened before the face arrived measured on a fallback), xterm measures
  // its cell again and the pane refits (lib/xtermFontLoad.ts). Declared after
  // the effect that creates the terminal, so the terminal exists when this
  // runs.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    return remeasureOnFontLoad(
      term,
      () => {
        if (termRef.current === term) syncSize();
      },
      { apply: () => Object.assign(term.options, prefOptions(useTerminalPrefs.getState(), fontSizeRef.current)) },
    );
  }, [terminalId, syncSize]);

  // Refit when shown; take keyboard focus only as the focused pane.
  const takesFocus = shown && focused;
  useEffect(() => {
    if (shown) {
      const t1 = requestAnimationFrame(() => syncSize());
      const t2 = setTimeout(() => {
        syncSize();
        if (takesFocus) termRef.current?.focus();
      }, 50);
      const t3 = setTimeout(() => syncSize(), 200);
      return () => {
        cancelAnimationFrame(t1);
        clearTimeout(t2);
        clearTimeout(t3);
      };
    }
  }, [shown, takesFocus, syncSize]);

  // Focusing the pane is answering its "waiting on …" (its tab's brass dot, its
  // label's suffix in a split); leaving the screen drops it (the session tabs
  // flag whatever the session asks for next).
  useEffect(() => {
    if (!shown) applyShownWaiting({ type: "hidden" });
    else if (takesFocus) applyShownWaiting({ type: "focus" });
  }, [shown, takesFocus, applyShownWaiting]);

  // The divider was let go (or the fold settled): tell the PTY the size the
  // pane settled on.
  const wasResizingRef = useRef(resizing);
  useEffect(() => {
    const wasResizing = wasResizingRef.current;
    wasResizingRef.current = resizing;
    if (wasResizing && !resizing && shownRef.current) syncSize();
  }, [resizing, syncSize]);

  // Refit when parent layout changes (sidebar/tokens/split toggled).
  useEffect(() => {
    if (!shown || layoutVersion === undefined) return;
    // Give the browser time to recalculate the flex layout.
    const t1 = requestAnimationFrame(() => syncSize());
    const t2 = setTimeout(() => syncSize(), 100);
    const t3 = setTimeout(() => syncSize(), 300);
    return () => {
      cancelAnimationFrame(t1);
      clearTimeout(t2);
      clearTimeout(t3);
    };
  }, [layoutVersion, shown, syncSize]);

  const retrySpawn = useCallback(() => {
    setSpawnError(null);
    setDetailOpen(false);
    spawnRef.current();
  }, []);

  // The session header shows while an agent CLI holds the session, and only
  // while the pane keeps a full screen of rows beneath it.
  const padY = parseFloat(terminalPad[density].y);
  const headerOpen = agentCommand !== null && cellHeight !== null && sessionHeaderFits(paneHeight, cellHeight, padY);
  const headerCommand = agentCommand ?? leaving;

  // The header glides open or shut: hold the rows (see `headerGlideRef`) for
  // the glide, then fit once on the settled box, so a show or a fold is one
  // smooth glide and one resize, never a refit on its frames. The glide's
  // own `transitionend` ends the hold; a timer stands in when none comes (a
  // hidden pane runs no transition), and waits on for a glide that started
  // late rather than fit in the middle of it. A layout effect, so the hold is
  // in place before the browser lays out the glide's first frame and its
  // ResizeObserver reports it.
  const revealRef = useRef<HTMLDivElement>(null);
  const headerShownRef = useRef(headerOpen);
  const glideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const endHeaderGlide = useCallback(() => {
    if (!headerGlideRef.current) return;
    clearTimeout(glideTimerRef.current);
    glideTimerRef.current = undefined;
    headerGlideRef.current = false;
    syncSize();
  }, [syncSize]);
  useLayoutEffect(() => {
    if (headerShownRef.current === headerOpen) return;
    headerShownRef.current = headerOpen;
    headerGlideRef.current = true;
    clearTimeout(glideTimerRef.current);
    const check = (rechecks: number) => {
      if (rechecks > 0 && glideRunning(revealRef.current)) {
        glideTimerRef.current = setTimeout(() => check(rechecks - 1), HEADER_GLIDE_RECHECK_MS);
        return;
      }
      endHeaderGlide();
    };
    glideTimerRef.current = setTimeout(
      () => check(HEADER_GLIDE_RECHECKS),
      prefersReducedMotion() ? 0 : HEADER_GLIDE_MS,
    );
  }, [headerOpen, endHeaderGlide]);
  useEffect(() => () => clearTimeout(glideTimerRef.current), []);

  return (
    <div
      ref={wrapperRef}
      data-density={density}
      className="octo-terminal relative h-full w-full overflow-hidden"
      style={{ display: shown ? "block" : "none" }}
    >
      <div className="flex h-full w-full flex-col">
        <Reveal ref={revealRef} open={headerOpen} onGlideEnd={endHeaderGlide} className="shrink-0">
          {/* The slot is the header's height whatever it holds, so its
              content arriving (the version, the model) or leaving after a
              fold never moves the terminal below it. */}
          <div data-testid="session-header-slot" className="h-[var(--session-header-h)]">
            {headerCommand && (
              <SessionHeader
                command={headerCommand}
                terminalId={terminalId}
                workspacePath={workspacePath}
                ground={ground}
              />
            )}
          </div>
        </Reveal>
        <div
          ref={containerRef}
          data-ground={ground}
          className="xterm-container min-h-0 w-full flex-1"
        >
          <div ref={hostRef} className="xterm-host" />
        </div>
      </div>
      {spawnError === null && (
        <StartingShell
          ground={ground}
          name={workspaceName || workspacePath.split(/[\\/]/).filter(Boolean).pop() || label}
          shown={!hasOutput}
        />
      )}
      {spawnError !== null && (
        <SpawnFailed
          detail={spawnError}
          detailOpen={detailOpen}
          onToggleDetail={() => setDetailOpen((o) => !o)}
          onRetry={retrySpawn}
        />
      )}
    </div>
  );
}

/** The prompt's slot before the PTY has drawn anything: a quiet mono line so
 *  the canvas never reads as a terminal that didn't start. It sits on the
 *  terminal's ground where xterm draws its first row, so when output arrives
 *  it fades out over the prompt (a crossfade, never an abrupt swap). The
 *  pane's caption reads `starting` meanwhile (`sessionDoing`). */
function StartingShell({ name, shown, ground }: { name: string; shown: boolean; ground: TerminalGround }) {
  return (
    <div
      role="status"
      aria-hidden={!shown}
      data-testid="terminal-starting"
      data-tour="run-starting"
      data-state={shown ? "shown" : "hidden"}
      data-ground={ground}
      className={`octo-fade-in pointer-events-none absolute left-0 top-0 flex items-center gap-2 px-[var(--terminal-pad-x)] py-[var(--terminal-pad-y)] font-mono text-[12px] ${
        // On the other ground the line takes that ground's ink, not the
        // theme's mute, which fails there.
        ground === "other" ? "bg-octo-terminal-alt-bg text-octo-terminal-alt-fg" : "bg-octo-terminal-bg text-octo-mute"
      }`}
      style={{
        opacity: shown ? 1 : 0,
        transition: "opacity var(--dur-quick) var(--ease-octo)",
      }}
    >
      <OctoMark size={14} state={shown ? "working" : "static"} />
      <span>Starting shell in {name}…</span>
    </div>
  );
}

/** The Run canvas when a session's PTY was rejected (Atelier, refined, spec
 *  §4.2): a rouge label for what happened, one sentence for why, the raw
 *  error behind a **Technical detail** disclosure, and a ghost **Try the
 *  shell again**. */
function SpawnFailed({
  detail,
  detailOpen,
  onToggleDetail,
  onRetry,
}: {
  detail: string;
  detailOpen: boolean;
  onToggleDetail: () => void;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="terminal-spawn-failed"
      className="octo-fade-in absolute inset-0 flex flex-col items-center justify-center gap-3 bg-octo-terminal-bg px-8 text-center"
    >
      <div data-tour="run-spawn-failed" className="octo-label text-octo-rouge">
        Session didn't start
      </div>
      <p className="m-0 max-w-md text-[13px] leading-[1.5] text-octo-sage">
        {describeSpawnFailure(detail)}
      </p>
      <div className="flex w-full max-w-md flex-col items-center gap-2">
        <button
          type="button"
          data-testid="terminal-spawn-detail-toggle"
          aria-expanded={detailOpen}
          onClick={onToggleDetail}
          className={`flex items-center gap-1 rounded-control px-1 text-[12px] text-octo-mute transition-colors duration-[var(--dur-quick)] hover:text-octo-ivory ${FOCUS_RING}`}
        >
          <ChevronRight
            size={11}
            strokeWidth={1.75}
            aria-hidden
            style={{
              transform: detailOpen ? "rotate(90deg)" : "none",
              transition: "transform var(--dur-standard) var(--ease-octo)",
            }}
          />
          Technical detail
        </button>
        <Reveal open={detailOpen} className="w-full">
          <pre
            data-testid="terminal-spawn-detail"
            className="m-0 whitespace-pre-wrap break-words rounded-control border border-octo-hairline-soft bg-octo-panel px-3 py-2 text-left font-mono text-[11px] leading-[1.5] text-octo-mute"
          >
            {detail}
          </pre>
        </Reveal>
      </div>
      <Button variant="ghost" icon={RotateCcw} tour="run-spawn-retry" className="mt-1" onClick={onRetry}>
        Try the shell again
      </Button>
    </div>
  );
}

/** Replay an element's `.octo-fade-in` entrance in place: the class comes
 *  off, a reflow, and it goes back on. For a recolour that would otherwise
 *  flip, on an element that must never remount (a live xterm). */
function replayEntrance(el: HTMLElement | null) {
  if (!el) return;
  el.classList.remove("octo-fade-in");
  void el.offsetWidth;
  el.classList.add("octo-fade-in");
}
