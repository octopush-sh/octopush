/**
 * reviewUnshownStore — the changed files Review's working diff has no lines
 * for yet, per workspace (#1470). ReviewCanvas sets it while it is on screen
 * and clears it when it leaves; the Review Companion reads it so its "files
 * to review" leaves out a file whose lines are still being read, or that has
 * none, and names those apart. Not persisted.
 */
import { create } from "zustand";

export interface UnshownCounts {
  /** Files whose lines are taken as still on their way. */
  reading: number;
  /** Files git lists as changed whose diff, past the grace, has no lines. */
  empty: number;
}

interface ReviewUnshownState {
  byWs: Record<string, UnshownCounts>;
  /** Store a workspace's counts; equal counts are ignored, so the 3 s poll
   *  never re-renders the Companion for nothing. All zero clears it. */
  set: (workspaceId: string, counts: UnshownCounts) => void;
  clear: (workspaceId: string) => void;
}

export const useReviewUnshown = create<ReviewUnshownState>((set, get) => ({
  byWs: {},
  set: (workspaceId, counts) => {
    if (counts.reading === 0 && counts.empty === 0) return get().clear(workspaceId);
    const cur = get().byWs[workspaceId];
    if (cur && cur.reading === counts.reading && cur.empty === counts.empty) return;
    set((s) => ({ byWs: { ...s.byWs, [workspaceId]: counts } }));
  },
  clear: (workspaceId) => {
    if (!(workspaceId in get().byWs)) return;
    set((s) => {
      const next = { ...s.byWs };
      delete next[workspaceId];
      return { byWs: next };
    });
  },
}));
