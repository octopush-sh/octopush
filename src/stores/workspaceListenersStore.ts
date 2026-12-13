import { create } from "zustand";
import type { WorkspaceListener } from "../lib/ipc";

// What each workspace serves (#1599): the last answer of `workspace_listeners`
// for it. `useWorkspaceListeners` polls the workspace on screen and writes
// here; the mission popover's Ports row, ⌘K and a Run session's caption read
// it.

const NONE: WorkspaceListener[] = [];

interface WorkspaceListenersState {
  byWs: Record<string, WorkspaceListener[]>;
  set: (workspaceId: string, listeners: WorkspaceListener[]) => void;
}

export const useWorkspaceListenersStore = create<WorkspaceListenersState>((set) => ({
  byWs: {},
  set: (workspaceId, listeners) =>
    set((s) => {
      const prev = s.byWs[workspaceId] ?? NONE;
      // The same answer again changes nothing, so a poll re-renders no one.
      if (sameListeners(prev, listeners)) return {};
      return { byWs: { ...s.byWs, [workspaceId]: listeners.length ? listeners : NONE } };
    }),
}));

function sameListeners(a: WorkspaceListener[], b: WorkspaceListener[]): boolean {
  return (
    a.length === b.length &&
    a.every((l, i) => {
      const m = b[i];
      return l.port === m.port && l.pid === m.pid && l.inBlock === m.inBlock && (l.terminal ?? null) === (m.terminal ?? null);
    })
  );
}

/** The port Run session `terminalId` serves: the first in the workspace's
 *  block, else the first outside it; null when it serves none. Pure. */
export function sessionPort(listeners: WorkspaceListener[], terminalId: string): number | null {
  const own = listeners.filter((l) => l.terminal === terminalId);
  return (own.find((l) => l.inBlock) ?? own[0])?.port ?? null;
}

/** A workspace's listeners, sorted by port; a stable empty list for none. */
export function selectListeners(workspaceId: string | null | undefined) {
  return (s: WorkspaceListenersState) => (workspaceId ? s.byWs[workspaceId] ?? NONE : NONE);
}
