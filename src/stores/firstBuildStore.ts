import { create } from "zustand";

/** How long the top-bar Octo shows its one celebration once a First build
 *  is kept (the `pushed` pose: a rise with its halo, then happy eyes). */
export const KEPT_CELEBRATION_MS = 1500;

/** Which runs are First builds that run on its own now (#1318), kept by
 *  `runsStore.refreshDetail` as details arrive. Its own small store, so the
 *  Shield's dialog reads it without the run store's IPC. Also the end of a
 *  First build (B4): the one celebration when the user keeps it, and the
 *  runs whose result card the user opened at a budget stop. */
interface FirstBuildState {
  /** Run id → its workspace, while it is a First build whose posture holds
   *  and that hasn't ended. */
  onItsOwn: Record<string, string>;
  note: (runId: string, workspaceId: string, onItsOwn: boolean) => void;
  /** When the user last kept a First build (epoch ms), for the top-bar
   *  Octo's one `pushed` beat; null once it played. */
  keptAt: number | null;
  /** **Keep it** went through: the Octo celebrates, once. */
  kept: () => void;
  /** Runs stopped at their budget whose result card the user opened
   *  (**Stop and look at what exists**). */
  looking: Record<string, true>;
  look: (runId: string) => void;
  stopLooking: (runId: string) => void;
}

let keptTimer: ReturnType<typeof setTimeout> | null = null;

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
  keptAt: null,
  kept: () => {
    if (keptTimer) clearTimeout(keptTimer);
    set({ keptAt: Date.now() });
    keptTimer = setTimeout(() => {
      keptTimer = null;
      set({ keptAt: null });
    }, KEPT_CELEBRATION_MS);
  },
  looking: {},
  look: (runId) => set((s) => (s.looking[runId] ? {} : { looking: { ...s.looking, [runId]: true } })),
  stopLooking: (runId) =>
    set((s) => {
      if (!s.looking[runId]) return {};
      const next = { ...s.looking };
      delete next[runId];
      return { looking: next };
    }),
}));

/** Whether a First build runs on its own in workspace `workspaceId` now:
 *  turning the sandbox off would end it. */
export function useFirstBuildOnItsOwn(workspaceId: string | null): boolean {
  return useFirstBuildStore((s) => workspaceId !== null && Object.values(s.onItsOwn).includes(workspaceId));
}
