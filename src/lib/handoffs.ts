import { sendNotification } from "@tauri-apps/plugin-notification";
import type { HandoffChanged, HandoffRun, HandoffWorkspace, Handoffs } from "./ipc";
import { useNotifyPrefs } from "../stores/notifyPrefsStore";

/** Hand-offs from outside agents (#1686): a workspace an agent created
 *  through octopush-mcp with a brief for the person, or a run it staged with
 *  `create_run`. Both wait for the person to begin them; nothing here sends,
 *  starts or approves anything.
 *
 *  The backend watches the store and emits `handoff://changed` with the list
 *  and the keys that are new (`handoff::Watcher`). Each new hand-off gets one
 *  native notification, through the same path and the same preference as a
 *  crew that needs you (Settings › General). */

/** One key per hand-off, as the backend makes them (`Handoffs::keys`): a
 *  newer brief on the same workspace is a new hand-off. */
export function handoffKey(item: { kind: "brief"; workspace: HandoffWorkspace } | { kind: "run"; run: HandoffRun }): string {
  return item.kind === "brief"
    ? `workspace:${item.workspace.workspaceId}@${item.workspace.handoffAt}`
    : `run:${item.run.runId}`;
}

/** A card in Mission Control's "Waiting to begin". */
export type WaitingItem =
  | { kind: "brief"; key: string; at: number; workspace: HandoffWorkspace }
  | { kind: "run"; key: string; at: number; run: HandoffRun };

function stamp(iso: string): number {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
}

/** The waiting hand-offs, oldest first (FIFO, as Needs you orders). A staged
 *  run the app already knows has left `draft` (begun, discarded) is gone,
 *  even before the backend's next look. */
export function waitingItems(handoffs: Handoffs, runStatus: (runId: string) => string | undefined): WaitingItem[] {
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
  ];
  return items.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
}

/** A run's status as the app knows it, from the runs store's lists. */
export function runStatusOf(runsByWs: Record<string, { id: string; status: string }[]>): (runId: string) => string | undefined {
  const status = new Map<string, string>();
  for (const list of Object.values(runsByWs)) for (const r of list) status.set(r.id, r.status);
  return (runId) => status.get(runId);
}

export interface HandoffNotification {
  key: string;
  title: string;
  body: string;
}

/** Pure: one notification per hand-off that just arrived and wasn't
 *  announced before. `added` keys that are no longer listed (taken between
 *  the backend's look and now) announce nothing. What it says: where, and
 *  what kind of thing waits, never the brief or the task (a notification
 *  shows on a lock screen, and the text is another agent's). */
export function decideHandoffNotifications(
  changed: HandoffChanged,
  announced: ReadonlySet<string>,
): HandoffNotification[] {
  const fresh = new Set(changed.added.filter((k) => !announced.has(k)));
  const out: HandoffNotification[] = [];
  for (const w of changed.handoffs.workspaces) {
    const key = handoffKey({ kind: "brief", workspace: w });
    if (!fresh.delete(key)) continue;
    out.push({
      key,
      title: "A mission is waiting to begin",
      body: `${w.name} — An agent handed over a brief. It waits in Talk, unsent.`,
    });
  }
  for (const r of changed.handoffs.runs) {
    const key = handoffKey({ kind: "run", run: r });
    if (!fresh.delete(key)) continue;
    out.push({
      key,
      title: "A mission is waiting to begin",
      body: `${r.workspaceName} — An agent staged a run. It waits in Direct for you to begin it.`,
    });
  }
  return out;
}

/** The keys already announced this session. Bounded: the oldest go first. */
const announced = new Set<string>();
const ANNOUNCED_MAX = 500;

/** Announce what just arrived, once each. Like a crew's needs-you ping it
 *  fires whether or not the window has focus: the app can't tell a locked
 *  screen from someone watching. Off with "Notify when a crew needs you". */
export function notifyHandoffs(changed: HandoffChanged): void {
  const due = decideHandoffNotifications(changed, announced);
  for (const n of due) {
    announced.add(n.key);
    if (announced.size > ANNOUNCED_MAX) {
      const oldest = announced.values().next().value;
      if (oldest !== undefined) announced.delete(oldest);
    }
  }
  if (!useNotifyPrefs.getState().crewNotifications) return;
  for (const n of due) {
    try {
      sendNotification({ title: n.title, body: n.body });
    } catch {
      // Notification plumbing must never surface as an app error.
    }
  }
}

/** Tests only: forget what was announced. */
export function resetAnnouncedForTests(): void {
  announced.clear();
}
