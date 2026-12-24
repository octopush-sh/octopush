import { create } from "zustand";
import { ipc, type Stack } from "../lib/ipc";

// Stacked missions (#1767): what each mission that started from another's
// branch is stacked on, read from the backend. App's 60 s PR poll asks the
// lower layer's PR for the active mission; once it merged the backend is told,
// and the mission goes back to its own base everywhere.

interface StackState {
  /** By workspace id, once read; `null`: it didn't start from another
   *  mission's branch. */
  byWs: Record<string, Stack | null>;
  /** Read a mission's stack (again). */
  refresh: (workspaceId: string) => Promise<void>;
  /** The PR poll: a merged PR on the mission it is stacked on ends the
   *  stack. `worktreeOf` finds that mission's worktree by its id. */
  check: (workspaceId: string, worktreeOf: (id: string) => string | null | undefined) => Promise<void>;
}

export const useStackStore = create<StackState>((set, get) => ({
  byWs: {},

  refresh: async (workspaceId) => {
    try {
      const stack = (await ipc.getStack(workspaceId)) ?? null;
      set((s) => ({ byWs: { ...s.byWs, [workspaceId]: stack } }));
    } catch {
      // Unreadable: Review and the composer keep what they had.
    }
  },

  check: async (workspaceId, worktreeOf) => {
    await get().refresh(workspaceId);
    const lower = get().byWs[workspaceId]?.on;
    // `find_pr_for_branch` reads the branch checked out at the path: only the
    // lower layer's own worktree has its branch.
    const lowerPath = lower ? worktreeOf(lower.workspaceId) : null;
    if (!lowerPath) return;
    try {
      const pr = await ipc.findPrForBranch(lowerPath);
      if (pr?.state !== "merged") return;
      await ipc.markStackLanded(workspaceId);
    } catch {
      return; // Offline or gh signed out: the next poll asks again.
    }
    await get().refresh(workspaceId);
  },
}));
