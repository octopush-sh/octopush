/**
 * instructionsStore — a revision per workspace of its instruction files,
 * bumped when Octopush itself writes one (Talk's "Remember this", #1164), so
 * the Companion's "follows" row re-reads them at once rather than at the next
 * turn. Not persisted.
 */
import { create } from "zustand";

interface InstructionsState {
  revByWs: Record<string, number>;
  /** Say a workspace's instruction files changed. */
  bump: (workspaceId: string) => void;
}

export const useInstructionsStore = create<InstructionsState>((set) => ({
  revByWs: {},
  bump: (workspaceId) =>
    set((s) => ({ revByWs: { ...s.revByWs, [workspaceId]: (s.revByWs[workspaceId] ?? 0) + 1 } })),
}));
