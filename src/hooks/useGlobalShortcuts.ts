import { useEffect } from "react";
import type { WorkspaceMode } from "../lib/modes";

/**
 * Every app-wide keyboard shortcut (FEATURES.md Appendix C), as a table.
 *
 * One `window` keydown listener walks `GLOBAL_SHORTCUTS` in order and the
 * FIRST entry whose chord matches claims the key — later entries never see
 * it, even when the claimer then does nothing. Order therefore matters: ⌘1..9
 * sits before ⌘⌥1..9 only because its `alt: false` keeps them apart.
 */

/** What a shortcut can read and do. Getters are read at key time, so values
 *  that change without re-registering the listener (the mode, the open file,
 *  the terminal list) are always live. */
export interface ShortcutContext {
  mode: () => WorkspaceMode;
  workspaceIds: readonly string[];
  activeWorkspaceId: string | null;
  hasProject: boolean;
  selectWorkspace: (id: string) => void;
  setMode: (mode: WorkspaceMode) => void;
  toggleMissionControl: () => void;
  toggleLogbook: () => void;
  activeEditorPath: () => string | null;
  revealInTree: (path: string) => void;
  openCreator: () => void;
  togglePalette: () => void;
  /** ⌘⇧P: the "Open a pull request" composer for the active workspace. */
  openPrComposer: () => void;
  /** The active workspace's checked-out branch (`"HEAD"` when detached), or null. */
  activeBranch: () => string | null;
  openSearch: (mode: "files" | "text") => void;
  /** ⌘\: collapse or expand the Companion (over the panes while Run is split). */
  toggleCompanion: () => void;
  openSettings: (tab: "general" | "usage") => void;
  toggleSessionSwitcher: () => void;
  /** ⌘⌥K in Talk: open or close the conversation switcher. */
  toggleConversationSwitcher: () => void;
  /** ⌘⌥N: a new Talk conversation in the active workspace, shown in Talk.
   *  Returns false when it can't (no workspace, a dialog is open). */
  newConversation: () => boolean;
  /** ⌘⌥A in Talk: focus the oldest approval card waiting in the conversation
   *  on screen. Returns false when none waits (or a dialog is open). */
  focusApproval: () => boolean;
  /** ⌘D in Run: open beside (the pairing switcher, or an empty seat).
   *  Returns false when there is nothing to open beside. */
  openBeside: () => boolean;
  /** ⌘D in Talk: open or close the terminal seat beside the conversation.
   *  Returns false when it can't (another dialog is open). */
  toggleTalkSeat: () => boolean;
  terminalIds: () => readonly string[];
  /** The sessions in Run's grid, in reading order (empty seats are null),
   *  also while another session is shown on its own over it. */
  shownTerminalIds: () => readonly (string | null)[];
  /** The session on screen with the focus: the one shown on its own, else
   *  the focused pane's. */
  activeTerminalId: () => string | null;
  /** The session in the grid's focused pane, also while another session is
   *  shown on its own over it. */
  paneTerminalId: () => string | null;
  setActiveTerminal: (id: string) => void;
  /** ⌘⌥←/→'s step to a session (`step`): as `setActiveTerminal`, except
   *  that a focused empty seat stays empty and the session shows on its own. */
  stepTerminal: (id: string) => void;
  /** Move focus to the previous (-1) or next (1) Run pane, wrapping. */
  stepPaneFocus: (step: -1 | 1) => void;
  /** End a solo view, back to the grid focused where it was. Returns false
   *  when no session is shown on its own. */
  backToGrid: () => boolean;
}

export interface Shortcut {
  id: string;
  /** Key caps as written in Appendix C (each one is checked against it). */
  chords: readonly string[];
  /** A mode: outside it the chord is still claimed, but nothing runs. */
  scope: "global" | WorkspaceMode;
  /** Required modifier state; omitted = either. ⌘ (or Ctrl) is always required. */
  shift?: boolean;
  alt?: boolean;
  /** Matches when `e.key` is one of `keys` or `e.code` one of `codes`. */
  keys?: readonly string[];
  codes?: readonly string[];
  /** Returns true when the key was used, which calls `preventDefault`. */
  run: (e: KeyboardEvent, ctx: ShortcutContext) => boolean;
}

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

/** The 1–9 a digit chord names. `e.code` first: on macOS Option rewrites the
 *  printed character even with Cmd held (⌥1 → "¡"). */
function digitOf(e: KeyboardEvent): number | null {
  const d = /^Digit([1-9])$/.exec(e.code ?? "")?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null);
  return d ? parseInt(d, 10) : null;
}

/** Whether the key went to a CodeMirror editor or an xterm terminal. */
function inEditorOrTerminal(target: EventTarget | null | undefined): boolean {
  return target instanceof Element && !!target.closest(".cm-editor, .xterm");
}

export const GLOBAL_SHORTCUTS: readonly Shortcut[] = [
  {
    // `alt: false` so ⌘⌥N (jump to the Nth terminal session, below) is never
    // eaten here on a layout where Option leaves `e.key` as the digit.
    id: "workspace-n",
    chords: ["⌘1", "⌘9"],
    scope: "global",
    shift: false,
    alt: false,
    keys: DIGITS,
    run: (e, c) => {
      const id = c.workspaceIds[parseInt(e.key, 10) - 1];
      if (!id) return false;
      c.selectWorkspace(id);
      return true;
    },
  },
  {
    // Numbered in switcher order (`MODES`). Shift turns the digit into its
    // symbol on US layouts.
    id: "mode-run-talk-review",
    chords: ["⌘⇧1", "⌘⇧2", "⌘⇧3"],
    scope: "global",
    shift: true,
    keys: ["1", "2", "3", "!", "@", "#"],
    run: (e, c) => {
      const modes: Record<string, WorkspaceMode> = {
        "1": "run", "!": "run", "2": "talk", "@": "talk", "3": "review", "#": "review",
      };
      c.setMode(modes[e.key]);
      return true;
    },
  },
  {
    id: "mode-direct",
    chords: ["⌘⇧D"],
    scope: "global",
    shift: true,
    keys: ["D", "d"],
    run: (_e, c) => (c.setMode("direct"), true),
  },
  {
    // One entry that branches on the mode: in Run, open beside; in Talk,
    // toggle the seat; elsewhere nothing. The physical key, and a focused
    // editor keeps ⌘D (next occurrence): CodeMirror's preventDefault comes
    // first. `shift: false` keeps ⌘⇧D (Direct) apart.
    id: "open-beside",
    chords: ["⌘D"],
    scope: "global",
    shift: false,
    alt: false,
    codes: ["KeyD"],
    run: (_e, c) => {
      if (!c.activeWorkspaceId) return false;
      const mode = c.mode();
      return mode === "run" ? c.openBeside() : mode === "talk" ? c.toggleTalkSeat() : false;
    },
  },
  {
    id: "mission-control",
    chords: ["⌘⇧M"],
    scope: "global",
    shift: true,
    keys: ["M", "m"],
    run: (_e, c) => (c.toggleMissionControl(), true),
  },
  {
    id: "logbook",
    chords: ["⌘⇧L"],
    scope: "global",
    shift: true,
    keys: ["L", "l"],
    run: (_e, c) => (c.toggleLogbook(), true),
  },
  {
    // Acts in Review only (outside it no tree is listening), but claims the
    // chord everywhere.
    id: "reveal-in-tree",
    chords: ["⌘⇧E"],
    scope: "global",
    shift: true,
    keys: ["E", "e"],
    run: (_e, c) => {
      if (c.mode() === "review" && c.activeWorkspaceId) {
        const path = c.activeEditorPath();
        if (path) c.revealInTree(path);
      }
      return true;
    },
  },
  {
    // Before ⌘N, which would otherwise take it. The physical key: Option
    // turns `n` into a dead key on macOS.
    id: "new-conversation",
    chords: ["⌘⌥N"],
    scope: "global",
    shift: false,
    alt: true,
    keys: ["n"],
    codes: ["KeyN"],
    run: (_e, c) => c.newConversation(),
  },
  {
    id: "new-workspace",
    chords: ["⌘N"],
    scope: "global",
    shift: false,
    alt: false,
    keys: ["n"],
    run: (_e, c) => {
      if (c.hasProject) c.openCreator();
      return true;
    },
  },
  {
    // `alt: false` keeps ⌘⌥K (session switcher) out.
    id: "palette",
    chords: ["⌘K"],
    scope: "global",
    shift: false,
    alt: false,
    keys: ["k"],
    run: (_e, c) => (c.togglePalette(), true),
  },
  {
    // Leaves the key to a focused code editor or terminal, and needs the
    // active workspace on a named branch — there's nothing to open from else.
    id: "open-pull-request",
    chords: ["⌘⇧P"],
    scope: "global",
    shift: true,
    alt: false,
    keys: ["p", "P"],
    run: (e, c) => {
      if (inEditorOrTerminal(e.target) || !c.activeWorkspaceId) return false;
      const branch = c.activeBranch();
      if (!branch || branch === "HEAD") return false;
      c.openPrComposer();
      return true;
    },
  },
  {
    id: "file-finder",
    chords: ["⌘P"],
    scope: "global",
    shift: false,
    keys: ["p"],
    run: (_e, c) => (c.openSearch("files"), true),
  },
  {
    id: "text-search",
    chords: ["⌘⇧F"],
    scope: "global",
    shift: true,
    keys: ["f", "F"],
    run: (_e, c) => (c.openSearch("text"), true),
  },
  {
    id: "companion",
    chords: ["⌘\\"],
    scope: "global",
    keys: ["\\"],
    run: (_e, c) => (c.toggleCompanion(), true),
  },
  {
    id: "settings",
    chords: ["⌘,"],
    scope: "global",
    keys: [","],
    run: (_e, c) => (c.openSettings("general"), true),
  },
  {
    id: "settings-usage",
    chords: ["⌘⇧T"],
    scope: "global",
    shift: true,
    keys: ["T", "t"],
    run: (_e, c) => (c.openSettings("usage"), true),
  },
  {
    // One switcher that follows the mode: Run's sessions, Talk's
    // conversations, nothing elsewhere (each lists only the surface on
    // screen). `codes` so the shortcut follows the physical key when Option
    // remaps the printed character.
    id: "switcher",
    chords: ["⌘⌥K"],
    scope: "global",
    shift: false,
    alt: true,
    keys: ["k", "K"],
    codes: ["KeyK"],
    run: (_e, c) => {
      if (!c.activeWorkspaceId) return false;
      const mode = c.mode();
      if (mode === "run") c.toggleSessionSwitcher();
      else if (mode === "talk") c.toggleConversationSwitcher();
      else return false;
      return true;
    },
  },
  {
    // The one way a key moves the focus to an approval card: a card never
    // takes it when it appears, so a keystroke meant for something else
    // can't answer a command nobody read. Talk only (the cards are Talk's).
    // The physical key: Option turns `a` into `å` on macOS.
    id: "focus-approval",
    chords: ["⌘⌥A"],
    scope: "talk",
    shift: false,
    alt: true,
    keys: ["a"],
    codes: ["KeyA"],
    run: (_e, c) => c.focusApproval(),
  },
  {
    // Previous / next session in the focused pane's place, wrapping: the
    // sessions off the grid and the focused pane's own. Sessions in the other
    // panes are skipped: a session is on screen at most once. With a grid a
    // step shows the next one on its own (`step`), and the cycle comes back
    // round to the focused pane's session, which brings the grid back. A
    // focused empty seat is a stop of its own: every step, the first one
    // too, shows its session on its own and the seat stays empty, so
    // browsing never fills the grid; the cycle comes back round to the seat.
    id: "session-step",
    chords: ["⌘⌥←", "⌘⌥→"],
    scope: "run",
    shift: false,
    alt: true,
    keys: ["ArrowLeft", "ArrowRight"],
    run: (e, c) => {
      if (!c.activeWorkspaceId) return false;
      const active = c.activeTerminalId();
      const pane = c.paneTerminalId();
      const shown = c.shownTerminalIds();
      const seat = shown.length > 1 && pane === null;
      const ids = c.terminalIds().filter((id) => id === active || id === pane || !shown.includes(id));
      const stops: (string | null)[] = seat ? [null, ...ids] : ids;
      if (stops.length < 2) return false;
      const at = stops.indexOf(seat ? active : (active ?? ""));
      const step = e.key === "ArrowRight" ? 1 : -1;
      const next = stops[(at + step + stops.length) % stops.length];
      if (next === null) c.backToGrid();
      else if (next) c.stepTerminal(next);
      return true;
    },
  },
  {
    id: "session-n",
    chords: ["⌘⌥1", "⌘⌥9"],
    scope: "run",
    shift: false,
    alt: true,
    keys: DIGITS,
    codes: DIGITS.map((d) => `Digit${d}`),
    run: (e, c) => {
      const n = digitOf(e);
      if (c.activeWorkspaceId && n) {
        const id = c.terminalIds()[n - 1];
        if (id) c.setActiveTerminal(id);
      }
      return true;
    },
  },
  {
    // Previous / next pane in reading order. The physical bracket keys, so
    // layouts that print something else there (ISO, Spanish) behave the same.
    // ⌘⌥[ / ⌘⌥] stay the editor's fold keys. While a session is shown on its
    // own, either one goes back to the grid, to the pane that had the focus
    // (⌘[ is the Mac's Back).
    id: "pane-focus",
    chords: ["⌘[", "⌘]"],
    scope: "run",
    shift: false,
    alt: false,
    codes: ["BracketLeft", "BracketRight"],
    run: (e, c) => {
      if (!c.activeWorkspaceId) return false;
      if (c.backToGrid()) return true;
      if (c.shownTerminalIds().length < 2) return false;
      c.stepPaneFocus(e.code === "BracketLeft" ? -1 : 1);
      return true;
    },
  },
];

/** The first shortcut whose chord `e` presses, or null. Pure. */
export function matchShortcut(e: KeyboardEvent, table: readonly Shortcut[] = GLOBAL_SHORTCUTS): Shortcut | null {
  if (!(e.metaKey || e.ctrlKey)) return null;
  for (const s of table) {
    if (s.shift !== undefined && e.shiftKey !== s.shift) continue;
    if (s.alt !== undefined && e.altKey !== s.alt) continue;
    if (s.keys?.includes(e.key) || s.codes?.includes(e.code ?? "")) return s;
  }
  return null;
}

/** Runs the shortcut `e` presses, if any. */
export function handleShortcut(
  e: KeyboardEvent,
  ctx: ShortcutContext,
  table: readonly Shortcut[] = GLOBAL_SHORTCUTS,
): void {
  // Something closer to the event already handled this key. CodeMirror calls
  // preventDefault on a key its keymap consumed but never stopPropagation,
  // so without this an editor binding and an app-level shortcut both fire:
  // ⌘⇧L in a code editor multiplied the selection AND opened the Logbook.
  if (e.defaultPrevented) return;
  const s = matchShortcut(e, table);
  if (!s) return;
  if (s.scope !== "global" && ctx.mode() !== s.scope) return;
  if (s.run(e, ctx)) e.preventDefault();
}

/** Owns the single `window` keydown listener for every global shortcut.
 *  Pass a memoised `ctx`: the listener re-registers whenever it changes. */
export function useGlobalShortcuts(ctx: ShortcutContext): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => handleShortcut(e, ctx);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ctx]);
}
