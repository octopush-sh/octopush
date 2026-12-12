import { create } from "zustand";
import { ipc, type StartedFrom } from "../lib/ipc";

// What a mission started from (#1595): the prerequisite's branch it was
// fast-forwarded to at its start ("Starts after", slice 3). The mission
// popover's Base row reads it; the prerequisites store records a new one.

interface StartedFromState {
  /** By workspace id, once read or made; `null`: it didn't start from
   *  another mission's branch. */
  byWs: Record<string, StartedFrom | null>;
  /** Read a mission's record, once. */
  read: (workspaceId: string) => Promise<void>;
  /** Record a start made just now. */
  record: (workspaceId: string, startedFrom: StartedFrom) => void;
}

export const useStartedFromStore = create<StartedFromState>((set, get) => ({
  byWs: {},

  read: async (workspaceId) => {
    if (workspaceId in get().byWs) return;
    try {
      const found = (await ipc.getStartedFrom(workspaceId)) ?? null;
      // A start recorded meanwhile wins.
      set((s) => ({ byWs: { [workspaceId]: found, ...s.byWs } }));
    } catch {
      // Unreadable: the Base row keeps the base branch.
    }
  },

  record: (workspaceId, startedFrom) =>
    set((s) => ({ byWs: { ...s.byWs, [workspaceId]: startedFrom } })),
}));
