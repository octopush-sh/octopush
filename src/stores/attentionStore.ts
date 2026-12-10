/**
 * Attention notifications — when an agent or terminal needs the user.
 *
 * In the agentic era you typically have several workspaces running in
 * parallel; without something pulling your eye to the right one, you'll
 * miss completions and leave the model idling. This store flags
 * workspaces that need attention so the rail can show a brass pulse and
 * a chime can play.
 *
 * Two kinds of attention triggers:
 *   - "chat":     a streaming agent reply finished in a workspace that
 *                 isn't currently focused, or a Talk approval card waits
 *                 on the user (`reason: "approval"`, see `raiseApproval`).
 *   - "terminal": a PTY emitted a BEL (\x07) — the shell or running
 *                 program asked for the user's attention — while that
 *                 terminal wasn't visible.
 *
 * Flags clear automatically when the user switches to the workspace, except
 * an approval's: it is a state, not a ping, and lasts until the card is
 * answered (`settleApproval`).
 * Sound is rate-limited (one chime per ~2s) so a burst of completions
 * doesn't ring the bell six times in a row.
 */

import { create } from "zustand";
import type { PtyAttentionReason } from "../lib/types";
import { claudeWaitReason, type ClaudeWaitReason } from "../lib/claudeWaiting";

export type AttentionKind = "chat" | "terminal";

export interface AttentionFlag {
  kind: AttentionKind;
  at: number; // ms timestamp of the most recent ping
  /**
   * ms timestamp of the FIRST ping since the flag was last cleared — how long
   * this workspace has been waiting. `at` moves with every ping; `since` does
   * not, so the rail's single beacon (the longest-waiting workspace) cannot
   * hop to a quieter one just because a chatty terminal rang again. Optional
   * only for flags written before the field existed; readers fall back to `at`.
   */
  since?: number;
  /**
   * For terminal pings, WHICH session rang — so Run's session tabs can mark the one
   * session that wants the user instead of the whole workspace. Null for chat
   * pings and for any caller that doesn't know (the flag then behaves exactly
   * as it did before).
   */
  terminalId?: string | null;
  /**
   * For terminal pings from `pty://attention`, why the terminal wants the user
   * (the event's `reason`): `permission` / `input` from Claude Code's hooks,
   * `idle` from the daemon. Null for chat pings and the xterm bell. The latest
   * ping's reason wins, like `terminalId`. `approval` marks a chat flag raised
   * by a Talk approval card waiting on the user (`raiseApproval`).
   */
  reason?: AttentionReason | null;
  /** For an approval flag: the command its oldest card asks to run. */
  detail?: string | null;
}

export type AttentionReason = PtyAttentionReason | "approval";

/** True for the flag a waiting Talk approval card raised. */
export function isApprovalFlag(flag: AttentionFlag | undefined): boolean {
  return flag?.kind === "chat" && flag.reason === "approval";
}

/**
 * An off-screen session that Claude Code's hooks say is blocked on the user.
 * Kept per terminal, not per workspace: two sessions waiting on permission are
 * two prompts to answer, and a newer one must not hide the older.
 */
export interface TerminalWait {
  workspaceId: string;
  reason: ClaudeWaitReason;
  /** ms timestamp of the first hook ping of this wait — oldest waits list first. */
  since: number;
}

interface AttentionState {
  /** Per-workspace flag. Absent = no attention needed. */
  flagsByWs: Record<string, AttentionFlag>;
  /**
   * What a session that is ON SCREEN is waiting on, from Claude Code's hooks.
   * A shown pane never raises a flag (the user can see it), but in a grid of
   * panes the one blocked on a prompt still needs pointing at: its caption
   * reads this. Absent = not waiting. The rule is `nextShownWaiting`
   * (lib/attentionFocus.ts).
   */
  waitingByTerminal: Record<string, ClaudeWaitReason>;
  /**
   * Off-screen sessions waiting on the user, from Claude Code's hooks
   * (`permission` / `input` pings). Bell and idle pings stay one per workspace
   * in `flagsByWs`; hook pings land in both, so Mission Control and the mode
   * pulse read `flagsByWs` as before while the session tabs and the ⌘⌥K
   * switcher mark every waiting session. Absent = not waiting. Cleared per
   * session by `clearWait` (rule: `clearsWait`, lib/attentionFocus.ts).
   */
  waitsByTerminal: Record<string, TerminalWait>;
  /**
   * Sessions whose last turn the user stopped (Claude Code's `Interrupt`
   * hook): they read "stopped by you" until anything else happens there. Not
   * a wait, so never a flag or a brass dot. Absent = not stopped.
   */
  stoppedByTerminal: Record<string, true>;
  /** User preference — defaults to on; toggle in Settings → General. */
  soundEnabled: boolean;
  /** Internal: last chime timestamp, used for rate-limiting. */
  lastChimeAt: number;

  /** Flag `workspaceId` and (if enabled) play the chime. Idempotent
   *  within the rate-limit window. `terminalId` narrows a terminal ping to the
   *  session that rang; `reason` says why, when the event knows. */
  ping: (
    workspaceId: string,
    kind: AttentionKind,
    terminalId?: string | null,
    reason?: PtyAttentionReason | null,
  ) => void;
  /** A Talk approval card waits on the user in `workspaceId`: raise its
   *  needs-you flag (`kind: "chat"`, `reason: "approval"`), which no focus
   *  clears and no later ping replaces until `settleApproval`. `command` is
   *  the oldest card still waiting (the flag's `detail` follows it as cards
   *  are answered); the wait itself starts at the first card (`since` and
   *  `at` are kept while one waits). Chimes only when `chime`. */
  raiseApproval: (workspaceId: string, command: string, chime: boolean) => void;
  /** The workspace's last approval card was answered: drop its flag (and
   *  only an approval flag). */
  settleApproval: (workspaceId: string) => void;
  /** Clear the flag for a workspace (called when the user focuses it). */
  clear: (workspaceId: string) => void;
  /** Clear the flag only if it points at this terminal, and the terminal's
   *  wait — called when a session is closed, so a marker can't outlive the
   *  thing that raised it. */
  clearForTerminal: (workspaceId: string, terminalId: string) => void;
  /** Clear one session's wait without touching any other session's — and the
   *  workspace flag, only when that flag is this same hook wait. */
  clearWait: (terminalId: string) => void;
  /** Set (or, with null, clear) what an on-screen session is waiting on. */
  setShownWaiting: (terminalId: string, reason: ClaudeWaitReason | null) => void;
  /** Mark (or unmark) a session whose turn the user stopped. */
  setStopped: (terminalId: string, stopped: boolean) => void;
  /** Persisted toggle. */
  setSoundEnabled: (v: boolean) => void;
}

const STORAGE_KEY = "octopush.attention.soundEnabled";
const CHIME_COOLDOWN_MS = 2_000;

const readSoundPref = (): boolean => {
  if (typeof localStorage === "undefined") return true;
  const raw = localStorage.getItem(STORAGE_KEY);
  return raw === null ? true : raw === "1";
};

export const useAttentionStore = create<AttentionState>((set, get) => {
  // Sound, with cooldown so paired chat+terminal completions don't
  // produce a double-chime within the same second.
  const chime = (now: number) => {
    const state = get();
    if (state.soundEnabled && now - state.lastChimeAt > CHIME_COOLDOWN_MS) {
      set({ lastChimeAt: now });
      playChime().catch(() => {
        // Audio context may be locked until the user interacts; ignore.
      });
    }
  };
  return {
    flagsByWs: {},
    waitingByTerminal: {},
    waitsByTerminal: {},
    stoppedByTerminal: {},
    soundEnabled: readSoundPref(),
    lastChimeAt: 0,

    ping: (workspaceId, kind, terminalId, reason) => {
      const now = Date.now();
      set((s) => {
        const existing = s.flagsByWs[workspaceId];
        // Only Claude Code's own hook reasons (a prompt, or a failed turn) open
        // a per-session wait; a bell or the daemon's idle guess leaves any wait
        // as it was.
        const waitReason = kind === "terminal" && terminalId ? claudeWaitReason(reason) : null;
        const prevWait = terminalId ? s.waitsByTerminal[terminalId] : undefined;
        // A waiting approval card outranks any ping: its flag stays until the
        // card is answered (the per-session wait above is still kept).
        const keepsApproval = isApprovalFlag(existing);
        return {
          ...(waitReason && terminalId
            ? {
                waitsByTerminal: {
                  ...s.waitsByTerminal,
                  [terminalId]: { workspaceId, reason: waitReason, since: prevWait?.since ?? now },
                },
              }
            : {}),
          flagsByWs: keepsApproval
            ? s.flagsByWs
            : {
                ...s.flagsByWs,
                [workspaceId]: {
                  kind,
                  at: now,
                  since: existing ? (existing.since ?? existing.at) : now,
                  terminalId: terminalId ?? null,
                  reason: reason ?? null,
                },
              },
        };
      });
      chime(now);
    },

    raiseApproval: (workspaceId, command, withChime) => {
      const now = Date.now();
      set((s) => {
        const existing = s.flagsByWs[workspaceId];
        // Already raised: the wait's time stands, so the beacon can't hop to
        // a newer wait; only the command follows the oldest card left.
        if (isApprovalFlag(existing)) {
          if (existing.detail === command) return s;
          return { flagsByWs: { ...s.flagsByWs, [workspaceId]: { ...existing, detail: command } } };
        }
        return {
          flagsByWs: {
            ...s.flagsByWs,
            [workspaceId]: {
              kind: "chat",
              at: now,
              since: existing ? (existing.since ?? existing.at) : now,
              terminalId: null,
              reason: "approval",
              detail: command,
            },
          },
        };
      });
      if (withChime) chime(now);
    },

    settleApproval: (workspaceId) =>
      set((s) => {
        if (!isApprovalFlag(s.flagsByWs[workspaceId])) return s;
        const next = { ...s.flagsByWs };
        delete next[workspaceId];
        return { flagsByWs: next };
      }),

    clear: (workspaceId) =>
      set((s) => {
        if (!(workspaceId in s.flagsByWs)) return s;
        const next = { ...s.flagsByWs };
        delete next[workspaceId];
        return { flagsByWs: next };
      }),

    clearForTerminal: (workspaceId, terminalId) =>
      set((s) => {
        const flag = s.flagsByWs[workspaceId];
        const ownsFlag = !!flag && flag.terminalId === terminalId;
        const stopped = terminalId in s.stoppedByTerminal;
        if (!ownsFlag && !(terminalId in s.waitsByTerminal) && !stopped) return s;
        const flags = { ...s.flagsByWs };
        if (ownsFlag) delete flags[workspaceId];
        const waits = { ...s.waitsByTerminal };
        delete waits[terminalId];
        const stops = { ...s.stoppedByTerminal };
        delete stops[terminalId];
        return { flagsByWs: flags, waitsByTerminal: waits, stoppedByTerminal: stops };
      }),

    clearWait: (terminalId) =>
      set((s) => {
        const wait = s.waitsByTerminal[terminalId];
        if (!wait) return s;
        const waits = { ...s.waitsByTerminal };
        delete waits[terminalId];
        // The workspace flag this same wait raised ends with it; a bell or idle
        // ping that came later, or another session's, stays.
        const flag = s.flagsByWs[wait.workspaceId];
        const sameWait =
          flag?.kind === "terminal" &&
          flag.terminalId === terminalId &&
          flag.reason !== "approval" &&
          claudeWaitReason(flag.reason) !== null;
        if (!sameWait) return { waitsByTerminal: waits };
        const flags = { ...s.flagsByWs };
        delete flags[wait.workspaceId];
        return { waitsByTerminal: waits, flagsByWs: flags };
      }),

    setShownWaiting: (terminalId, reason) =>
      set((s) => {
        if ((s.waitingByTerminal[terminalId] ?? null) === reason) return s;
        const next = { ...s.waitingByTerminal };
        if (reason) next[terminalId] = reason;
        else delete next[terminalId];
        return { waitingByTerminal: next };
      }),

    setStopped: (terminalId, stopped) =>
      set((s) => {
        if ((terminalId in s.stoppedByTerminal) === stopped) return s;
        const next = { ...s.stoppedByTerminal };
        if (stopped) next[terminalId] = true;
        else delete next[terminalId];
        return { stoppedByTerminal: next };
      }),

    setSoundEnabled: (v) => {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(STORAGE_KEY, v ? "1" : "0");
      }
      set({ soundEnabled: v });
    },
  };
});

// ── Chime synthesis ────────────────────────────────────────────────
//
// Safari (and WKWebView) creates AudioContexts in the `suspended`
// state. `resume()` from a non-gesture callsite (e.g. a setTimeout
// fired by our idle-TUI detector) is rejected silently — that's why
// the chime was inaudible in the wild even though the rest of the
// notification pipeline was working.
//
// The fix is the standard "audio unlock" pattern: create ONE shared
// AudioContext at module load, then on the very first user gesture
// (any click or keydown anywhere in the app) resume it. After that,
// every subsequent chime — even ones fired from timers — plays
// reliably because the context is no longer suspended.

let sharedCtx: AudioContext | null = null;
let unlockTried = false;

function getCtx(): AudioContext | null {
  if (sharedCtx) return sharedCtx;
  const Ctx =
    typeof window !== "undefined"
      ? window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
      : undefined;
  if (!Ctx) return null;
  try {
    sharedCtx = new Ctx();
  } catch {
    return null;
  }
  return sharedCtx;
}

/** Install one-time listeners that unlock the AudioContext on the
 *  first user interaction. After the unlock, the listeners detach so
 *  they don't pile up. Safe to call multiple times — the `unlockTried`
 *  guard makes subsequent calls no-ops. */
function ensureUnlockListeners() {
  if (unlockTried || typeof document === "undefined") return;
  unlockTried = true;
  const unlock = () => {
    const ctx = getCtx();
    if (ctx && ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    document.removeEventListener("click", unlock, true);
    document.removeEventListener("keydown", unlock, true);
  };
  document.addEventListener("click", unlock, true);
  document.addEventListener("keydown", unlock, true);
}

/**
 * Short two-note brass-y chime, synthesised live so we don't ship a
 * .wav. ~250ms total. Uses the shared AudioContext so the autoplay
 * unlock from the first user gesture sticks for every later chime.
 */
async function playChime(): Promise<void> {
  ensureUnlockListeners();
  const ctx = getCtx();
  if (!ctx) return;
  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch {
      // Still suspended — autoplay policy hasn't been unlocked yet by
      // a user gesture. The listeners installed above will pick up
      // the next click/keydown; nothing to do here.
      return;
    }
  }

  const now = ctx.currentTime;
  // Two-note pleasant chime: A5 then E6, staggered ~80ms apart.
  playNote(ctx, 880, now, 0.18, 0.12);
  playNote(ctx, 1318.5, now + 0.08, 0.22, 0.1);
  // Do NOT close the context — keep it alive for the next chime so
  // we don't have to re-unlock autoplay every time.
}

function playNote(
  ctx: AudioContext,
  freq: number,
  start: number,
  duration: number,
  peakGain: number,
) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, start);
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(peakGain, start + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.05);
}

// Install the autoplay-unlock listeners eagerly on module load so the
// AudioContext is ready to fire before the first attention event,
// not on the second one.
ensureUnlockListeners();
