import { create } from "zustand";

/** Which runs are First builds that run on its own now (#1318), kept by
 *  `runsStore.refreshDetail` as details arrive. Its own small store, so the
 *  Shield's dialog reads it without the run store's IPC. */
interface FirstBuildState {
  /** Run id → its workspace, while it is a First build whose posture holds
   *  and that hasn't ended. */
  onItsOwn: Record<string, string>;
  note: (runId: string, workspaceId: string, onItsOwn: boolean) => void;
}

export const useFirstBuildStore = create<FirstBuildState>((set) => ({
  onItsOwn: {},
  note: (runId, workspaceId, on) =>
    set((s) => {
      if (on === (s.onItsOwn[runId] === workspaceId)) return {};
      const next = { ...s.onItsOwn };
      if (on) next[runId] = workspaceId;
      else delete next[runId];
      return { onItsOwn: next };
    }),
}));

/** Whether a First build runs on its own in workspace `workspaceId` now:
 *  turning the sandbox off would end it. */
export function useFirstBuildOnItsOwn(workspaceId: string | null): boolean {
  return useFirstBuildStore((s) => workspaceId !== null && Object.values(s.onItsOwn).includes(workspaceId));
}
