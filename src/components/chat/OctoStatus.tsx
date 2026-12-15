import { useEffect, useRef, useState } from "react";
import { OctoPlayer, ROLES, roleForToolName, type OctoRole } from "../OctoPlayer";
import type { LiveTool, ToolDraft } from "../../stores/chatStore";
import { isAgentToolName } from "../../lib/agentTools";
import { tourId } from "../../lib/tour/ids";

export type { OctoRole };

/** After this long on one wait the Player shows how long it has been, so a
 *  long one reads as progress, not a hang. */
export const ELAPSED_AFTER_MS = 10_000;

/** How much of a target the label shows: a path keeps its end, a command
 *  its start. */
const TARGET_SHOWN = 40;

function shortPath(path: string): string {
  return path.length > TARGET_SHOWN ? `…${path.slice(path.length - TARGET_SHOWN + 1)}` : path;
}

function shortCommand(command: string): string {
  return command.length > TARGET_SHOWN ? `${command.slice(0, TARGET_SHOWN - 1).trimEnd()}…` : command;
}

/** What the Player says while the model is still writing `draft`: the tool
 *  and its target, never the input's content. */
export function draftLabel(draft: Pick<ToolDraft, "toolName" | "target">): string {
  const target = draft.target;
  switch (draft.toolName) {
    case "write_file":
      return target ? `Writing ${shortPath(target)}…` : "Writing a file…";
    case "edit_file":
      return target ? `Editing ${shortPath(target)}…` : "Editing a file…";
    case "run_command":
      return target ? `Preparing a command · ${shortCommand(target)}` : "Preparing a command…";
    default:
      return target ? `Preparing ${draft.toolName} · ${shortPath(target)}` : `Preparing ${draft.toolName}…`;
  }
}

/** A draft's size so far: "812 B", "14 KB", "1.2 MB". */
export function formatDraftSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Elapsed time on the Player: "14s", "2m 05s". */
export function formatElapsed(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;
}

/** The Player's script for TALK: what is the turn actually doing right now?
 *  Priority: someone must answer (wait) > a retry or pause notice > a live
 *  tool > a tool call still being written > text flowing > thought. */
export function roleForActivity(args: {
  approvals: number;
  liveTools: LiveTool[];
  streamBuffer: string;
  /** The director's live notice ("Model overloaded — retrying in 8s …"). */
  notice?: string | null;
  /** The tool call the director is still writing. */
  draft?: ToolDraft | null;
}): OctoRole {
  if (args.approvals > 0) return ROLES.wait;
  if (args.notice) return { ...ROLES.retry, label: args.notice };
  const live = [...args.liveTools].reverse().find((t) => !t.done);
  // A running crew reads as delegation, whatever the last card was.
  if (live && isAgentToolName(live.toolName)) return ROLES.delegate;
  if (live) return roleForToolName(live.toolName) ?? ROLES.work;
  if (args.draft) {
    const acted = args.draft.toolName === "run_command" ? ROLES.run : (roleForToolName(args.draft.toolName) ?? ROLES.work);
    return { ...acted, label: draftLabel(args.draft) };
  }
  if (args.streamBuffer) return ROLES.write;
  return ROLES.think;
}

interface Props {
  /** Identity of the conversation — a change hard-resets the machine so a
   *  workspace switch can never play a phantom ✓ in the wrong chat. */
  workspaceId: string;
  streaming: boolean;
  hasError: boolean;
  /** True when the user pressed Stop this turn — an aborted run leaves
   *  quietly, it is not celebrated. */
  wasStopped: boolean;
  streamBuffer: string;
  liveTools: LiveTool[];
  approvals: number;
  /** The director's retry / rate-limit notice for this thread, if any. */
  notice?: string | null;
  /** The tool call the director is still writing in this thread, if any. */
  draft?: ToolDraft | null;
}

/** TALK adapter over the shared OctoPlayer (spec 2026-07-19 §4). */
export function OctoStatus({
  workspaceId,
  streaming,
  hasError,
  wasStopped,
  streamBuffer,
  liveTools,
  approvals,
  notice = null,
  draft = null,
}: Props) {
  const role = roleForActivity({ approvals, liveTools, streamBuffer, notice, draft });
  // The draft is what the Player says only when nothing outranks it.
  const shown = draft && role.label === draftLabel(draft) ? draft : null;
  // Only the two silent waits count time: thought, and a call being written
  // (from when this view first heard of it).
  const thinkingSince = useSince(streaming && role.key === "think" ? `${workspaceId}:think` : null);
  const since = shown ? shown.since : thinkingSince;
  const now = useClock(streaming && since !== null);
  const elapsed = streaming && since !== null && now - since >= ELAPSED_AFTER_MS ? formatElapsed(now - since) : null;
  const size = shown && shown.bytes > 0 ? formatDraftSize(shown.bytes) : null;
  const detail = [size, elapsed].filter(Boolean).join(" · ") || null;
  return (
    <OctoPlayer
      identity={workspaceId}
      active={streaming || approvals > 0}
      role={role}
      skipBeat={hasError || wasStopped}
      detail={detail}
      tour={tourId("talk-player")}
    />
  );
}

/** When `key` last became the current non-null key (ms), or null. */
function useSince(key: string | null): number | null {
  const at = useRef<{ key: string; since: number } | null>(null);
  if (key === null) {
    at.current = null;
    return null;
  }
  if (!at.current || at.current.key !== key) at.current = { key, since: Date.now() };
  return at.current.since;
}

/** The time now, re-read every second while `running`. */
function useClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  return now;
}
