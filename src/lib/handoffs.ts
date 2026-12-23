import { sendNotification } from "@tauri-apps/plugin-notification";
import type { EpikuHandoff, EpikuHandoffKey, HandoffChanged, HandoffRun, HandoffVia, HandoffWorkspace, Handoffs } from "./ipc";
import { useNotifyPrefs } from "../stores/notifyPrefsStore";

/** Hand-offs from outside agents (#1686): a workspace an agent created
 *  through octopush-mcp with a brief for the person, or a run it staged with
 *  `create_run`; and a hand-off read from Epiku, addressed to the person by an
 *  assistant elsewhere (#1698), which has no workspace until it is opened.
 *  All wait for the person to begin them; nothing here sends, starts or
 *  approves anything.
 *
 *  The backend watches the store and emits `handoff://changed` with the list
 *  and the keys that are new (`handoff::Watcher`). Each new hand-off gets one
 *  native notification, through the same path and the same preference as a
 *  crew that needs you (Settings › General). */

/** An Epiku hand-off's key, as the backend makes it (`HandoffKey::notification_key`). */
export function epikuKey(key: EpikuHandoffKey): string {
  return `epiku:${key.baseUrl}|${key.epikuProject}|${key.handoffId}`;
}

/** One key per hand-off, as the backend makes them (`Handoffs::keys`): a
 *  newer brief on the same workspace is a new hand-off. */
export function handoffKey(
  item:
    | { kind: "brief"; workspace: HandoffWorkspace }
    | { kind: "run"; run: HandoffRun }
    | { kind: "epiku"; epiku: EpikuHandoffKey },
): string {
  if (item.kind === "epiku") return epikuKey(item.epiku);
  return item.kind === "brief"
    ? `workspace:${item.workspace.workspaceId}@${item.workspace.handoffAt}`
    : `run:${item.run.runId}`;
}

/** A card in Mission Control's "Waiting to begin". An Epiku hand-off the
 *  person set aside this session ("Not now") is `aside`. */
export type WaitingItem =
  | { kind: "brief"; key: string; at: number; workspace: HandoffWorkspace }
  | { kind: "run"; key: string; at: number; run: HandoffRun }
  | { kind: "epiku"; key: string; at: number; epiku: EpikuHandoff; aside: boolean };

function stamp(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

/** The waiting hand-offs, oldest first (FIFO, as Needs you orders). A staged
 *  run the app already knows has left `draft` (begun, discarded) is gone,
 *  even before the backend's next look. Epiku hand-offs set aside this
 *  session (`aside`, by key) come after the rest, oldest first too. Epiku
 *  hand-offs from one read share their `receivedAt`: they keep the backend's
 *  order (Epiku's `created_at`), not their random ids'. */
export function waitingItems(
  handoffs: Handoffs,
  runStatus: (runId: string) => string | undefined,
  aside: ReadonlySet<string> = new Set(),
): WaitingItem[] {
  const items: WaitingItem[] = [
    ...handoffs.workspaces.map((w) => ({
      kind: "brief" as const,
      key: handoffKey({ kind: "brief", workspace: w }),
      at: stamp(w.handoffAt),
      workspace: w,
    })),
    ...handoffs.runs
      .filter((r) => {
        const status = runStatus(r.runId);
        return status === undefined || status === "draft";
      })
      .map((r) => ({ kind: "run" as const, key: handoffKey({ kind: "run", run: r }), at: stamp(r.handoffAt), run: r })),
    ...(handoffs.epiku ?? []).map((e) => {
      const key = epikuKey(e);
      return { kind: "epiku" as const, key, at: stamp(e.receivedAt), epiku: e, aside: aside.has(key) };
    }),
  ];
  const later = (i: WaitingItem) => (i.kind === "epiku" && i.aside ? 1 : 0);
  const listed = new Map((handoffs.epiku ?? []).map((e, i) => [epikuKey(e), i]));
  const asListed = (a: WaitingItem, b: WaitingItem) =>
    a.kind === "epiku" && b.kind === "epiku" ? (listed.get(a.key) ?? 0) - (listed.get(b.key) ?? 0) : 0;
  return items.sort((a, b) => later(a) - later(b) || a.at - b.at || asListed(a, b) || a.key.localeCompare(b.key));
}

/** Where an Epiku hand-off is said to be from in a notification: the one
 *  project that receives it, else its Epiku project. */
export function epikuPlace(e: EpikuHandoff): string {
  return e.projects.length === 1 ? e.projects[0].projectName : e.epikuProject;
}

/** The line above Talk's composer while its draft holds a hand-off: where
 *  it came from, and that nothing has gone anywhere yet. */
export function handoffProvenance(via: HandoffVia | null | undefined): string {
  if (via?.source === "epiku") {
    return via.by
      ? `Handed off through Epiku by ${via.by}. Nothing is sent until you send it.`
      : "Handed off through Epiku. Nothing is sent until you send it.";
  }
  return "Written by an agent through Octopush's MCP server. Nothing is sent until you send it.";
}

/** A run's status as the app knows it, from the runs store's lists. */
export function runStatusOf(runsByWs: Record<string, { id: string; status: string }[]>): (runId: string) => string | undefined {
  const status = new Map<string, string>();
  for (const list of Object.values(runsByWs)) for (const r of list) status.set(r.id, r.status);
  return (runId) => status.get(runId);
}

export interface HandoffNotification {
  title: string;
  body: string;
}

/** One look's announcement: the keys it covers (all marked announced, a
 *  rate-limited one too) and the one notification it raises, if any. */
export interface HandoffAnnouncement {
  keys: string[];
  /** The workspaces the notification names (their minute starts now). */
  workspaceIds: string[];
  notification: HandoffNotification | null;
}

/** At most one notification per workspace in this window. */
export const NOTIFY_WORKSPACE_EVERY_MS = 60_000;
/** At most this many hand-off notifications in that window, across
 *  workspaces: an agent that creates many new workspaces can't flood the
 *  person. What arrives past the cap waits in Mission Control, unannounced. */
export const NOTIFY_HANDOFFS_PER_WINDOW = 3;

/** "a", "a and b", "a, b and 2 more". */
function namesOf(names: string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

/** Pure: what one look of the watcher announces. Only hand-offs that just
 *  arrived and weren't announced before count; `added` keys no longer listed
 *  (finished between the look and now) announce nothing. A workspace counts
 *  once per look, and not at all within a minute of its last notification.
 *  One notification for the look: the hand-off itself, or the count when
 *  several arrived together. None once `sentAt` (when the last hand-off
 *  notifications went out) holds the window's cap. What it says: where, and
 *  what kind of thing waits, never the brief or the task (a notification
 *  shows on a lock screen, and the text is another agent's). */
export function decideHandoffNotifications(
  changed: HandoffChanged,
  announced: ReadonlySet<string>,
  lastByWorkspace: ReadonlyMap<string, number>,
  now: number,
  sentAt: readonly number[] = [],
): HandoffAnnouncement {
  const fresh = new Set(changed.added.filter((k) => !announced.has(k)));
  const arrived: { key: string; workspaceId: string; name: string; kind: "brief" | "run" | "epiku" }[] = [];
  for (const w of changed.handoffs.workspaces) {
    const key = handoffKey({ kind: "brief", workspace: w });
    if (fresh.delete(key)) arrived.push({ key, workspaceId: w.workspaceId, name: w.name, kind: "brief" });
  }
  for (const r of changed.handoffs.runs) {
    const key = handoffKey({ kind: "run", run: r });
    if (fresh.delete(key)) arrived.push({ key, workspaceId: r.workspaceId, name: r.workspaceName, kind: "run" });
  }
  // A hand-off through Epiku has no workspace yet: its Epiku project stands
  // in for one, so several arriving in one read are one notification.
  for (const e of changed.handoffs.epiku ?? []) {
    const key = epikuKey(e);
    const scope = `epiku:${e.baseUrl}|${e.epikuProject}`;
    if (fresh.delete(key)) arrived.push({ key, workspaceId: scope, name: epikuPlace(e), kind: "epiku" });
  }
  const due: typeof arrived = [];
  for (const a of arrived) {
    if (due.some((d) => d.workspaceId === a.workspaceId)) continue;
    const last = lastByWorkspace.get(a.workspaceId);
    if (last !== undefined && now - last < NOTIFY_WORKSPACE_EVERY_MS) continue;
    due.push(a);
  }
  const keys = arrived.map((a) => a.key);
  const capped = sentAt.filter((at) => now - at < NOTIFY_WORKSPACE_EVERY_MS).length >= NOTIFY_HANDOFFS_PER_WINDOW;
  if (due.length === 0 || capped) return { keys, workspaceIds: [], notification: null };
  const workspaceIds = due.map((d) => d.workspaceId);
  if (due.length === 1) {
    const [one] = due;
    const count = one.kind === "epiku" ? arrived.filter((a) => a.workspaceId === one.workspaceId).length : 1;
    return {
      keys,
      workspaceIds,
      notification: {
        title: count === 1 ? "A mission is waiting to begin" : `${count} missions are waiting to begin`,
        body:
          one.kind === "epiku"
            ? count === 1
              ? `${one.name} — A hand-off arrived through Epiku. It waits in Mission Control.`
              : `${one.name} — ${count} hand-offs arrived through Epiku. They wait in Mission Control.`
            : one.kind === "brief"
              ? `${one.name} — An agent handed over a brief. It waits in Talk, unsent.`
              : `${one.name} — An agent staged a run. It waits in Direct for you to begin it.`,
      },
    };
  }
  return {
    keys,
    workspaceIds,
    notification: {
      title: `${due.length} missions are waiting to begin`,
      body: `${namesOf(due.map((d) => d.name))} — An agent handed them over. They wait in Mission Control.`,
    },
  };
}

/** The keys already announced this session. Bounded: the oldest go first. */
const announced = new Set<string>();
const ANNOUNCED_MAX = 500;
/** When each workspace was last named in a notification. */
const lastByWorkspace = new Map<string, number>();
/** When the hand-off notifications of the last window went out. */
let sentAt: number[] = [];

/** Announce what one look found, once each, in at most one notification.
 *  Like a crew's needs-you ping it fires whether or not the window has
 *  focus: the app can't tell a locked screen from someone watching. Off with
 *  "Notify when a crew needs you". */
export function notifyHandoffs(changed: HandoffChanged, now: number = Date.now()): void {
  sentAt = sentAt.filter((at) => now - at < NOTIFY_WORKSPACE_EVERY_MS);
  const { keys, workspaceIds, notification } = decideHandoffNotifications(changed, announced, lastByWorkspace, now, sentAt);
  for (const key of keys) {
    announced.add(key);
    if (announced.size > ANNOUNCED_MAX) {
      const oldest = announced.values().next().value;
      if (oldest !== undefined) announced.delete(oldest);
    }
  }
  for (const [id, at] of lastByWorkspace) if (now - at >= NOTIFY_WORKSPACE_EVERY_MS) lastByWorkspace.delete(id);
  for (const id of workspaceIds) lastByWorkspace.set(id, now);
  if (!notification || !useNotifyPrefs.getState().crewNotifications) return;
  sentAt.push(now);
  try {
    sendNotification({ title: notification.title, body: notification.body });
  } catch {
    // Notification plumbing must never surface as an app error.
  }
}

/** Tests only: forget what was announced. */
export function resetAnnouncedForTests(): void {
  announced.clear();
  lastByWorkspace.clear();
  sentAt = [];
}
