import { create } from "zustand";

/** The "Open it" dialog (#1310): which workspace it is open for, if any.
 *  Opened from the Run Companion's Changes section and from ⌘K. */
interface RunRecipeState {
  openFor: string | null;
  open: (workspaceId: string) => void;
  close: () => void;
}

export const useRunRecipeStore = create<RunRecipeState>((set) => ({
  openFor: null,
  open: (workspaceId) => set({ openFor: workspaceId }),
  close: () => set({ openFor: null }),
}));
