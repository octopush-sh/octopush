import { sendNotification } from "@tauri-apps/plugin-notification";
import type { ClaudeFailureReason, PtyAttentionReason } from "./types";
import { useWorkspaceStore, findWorkspaceName } from "../stores/workspaceStore";
import { useNotifyPrefs } from "../stores/notifyPrefsStore";

/** What an interactive Claude Code session in a Run terminal is waiting on,
 *  as its own hooks report it (#287): a prompt (`permission`, `input`), or a
 *  turn that ended on an API error (`failed-…`, its `StopFailure` hook),
 *  which waits on the user just as much. The daemon's `idle` heuristic and
 *  the terminal bell don't know, so they keep the generic terminal copy. */
export type ClaudeWaitReason = "permission" | "input" | ClaudeFailureReason;

const FAILURE_COPY: Record<ClaudeFailureReason, string> = {
  "failed-rate-limit": "stopped: rate limit",
  "failed-billing": "stopped: billing error",
  "failed-auth": "stopped: sign-in failed",
  "failed-server": "stopped: server error",
  "failed-output-limit": "stopped: output limit",
  "failed-unknown": "stopped: error",
};

export function isClaudeFailure(reason: string | null | undefined): reason is ClaudeFailureReason {
  return !!reason && Object.prototype.hasOwnProperty.call(FAILURE_COPY, reason);
}

export function claudeWaitReason(reason: PtyAttentionReason | null | undefined): ClaudeWaitReason | null {
  return reason === "permission" || reason === "input" || isClaudeFailure(reason) ? reason : null;
}

/** The one phrase Mission Control and the notification share. */
export function claudeWaitingCopy(reason: ClaudeWaitReason): string {
  if (isClaudeFailure(reason)) return FAILURE_COPY[reason];
  return reason === "permission" ? "waiting on permission" : "waiting on your input";
}

/** The phrase as a sentence about Claude Code: "Claude Code is waiting on
 *  permission." / "Claude Code stopped: rate limit." */
export function claudeWaitingSentence(reason: ClaudeWaitReason): string {
  const copy = claudeWaitingCopy(reason);
  return isClaudeFailure(reason) ? `Claude Code ${copy}.` : `Claude Code is ${copy}.`;
}

/** What a session reads once the user stopped its turn (Claude Code's
 *  `Interrupt` hook). Not a wait: the user is the one who acted. */
export const STOPPED_BY_YOU = "stopped by you";

export interface ClaudeWaitingNotification {
  title: string;
  body: string;
}

/** Pure: the notification for a hook signal, or null when the user is already
 *  looking at the terminal (pane on screen and Octopush focused). */
export function decideClaudeWaitingNotification(
  reason: ClaudeWaitReason,
  workspaceName: string | null,
  seen: boolean,
): ClaudeWaitingNotification | null {
  if (seen) return null;
  return {
    title: "Claude Code needs you",
    body: `${workspaceName ?? "a workspace"} — ${claudeWaitingCopy(reason)}`,
  };
}

/** Fire the native notification for a hook signal, under the same preference
 *  as crew notifications (Settings › General). */
export function notifyClaudeWaiting(workspaceId: string, reason: ClaudeWaitReason, paneShown: boolean): void {
  if (!useNotifyPrefs.getState().crewNotifications) return;
  const seen = paneShown && document.hasFocus();
  const name = findWorkspaceName(useWorkspaceStore.getState().workspacesByProjectId, workspaceId);
  const n = decideClaudeWaitingNotification(reason, name, seen);
  if (!n) return;
  try {
    sendNotification({ title: n.title, body: n.body });
  } catch {
    // Notification plumbing must never surface as an app error.
  }
}
