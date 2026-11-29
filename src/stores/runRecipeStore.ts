import { create } from "zustand";
import type { RecipeOutcome } from "../lib/runRecipe";

/** What the "Open it" dialog's last run of a workspace came to, numbered so a
 *  result card can tell a new one from one it has shown (#1321). */
export interface NotedOutcome {
  outcome: RecipeOutcome;
  seq: number;
}

/** The "Open it" dialog (#1310): which workspace it is open for, if any.
 *  Opened from the Run Companion's Changes section, from ⌘K, from a result
 *  card and from the Welcome screen's Recent list (#1321). A card reads back
 *  what the dialog's run came to. */
interface RunRecipeState {
  openFor: string | null;
  /** Opened by a click that already asked to run the workspace's kept
   *  recipe (the Recent list's Open it): the dialog runs it once its report
   *  says it is still the one chosen in Octopush, and otherwise waits for
   *  the yes, as always. */
  beginKept: boolean;
  /** Per workspace: what the dialog's last run there came to. */
  outcomes: Record<string, NotedOutcome>;
  open: (workspaceId: string, opts?: { beginKept?: boolean }) => void;
  close: () => void;
  /** The dialog ran a recipe of `workspaceId`: a result card shows it. */
  noteOutcome: (workspaceId: string, outcome: RecipeOutcome) => void;
}

let seq = 0;

export const useRunRecipeStore = create<RunRecipeState>((set) => ({
  openFor: null,
  beginKept: false,
  outcomes: {},
  open: (workspaceId, opts) => set({ openFor: workspaceId, beginKept: !!opts?.beginKept }),
  close: () => set({ openFor: null, beginKept: false }),
  noteOutcome: (workspaceId, outcome) =>
    set((s) => ({ outcomes: { ...s.outcomes, [workspaceId]: { outcome, seq: ++seq } } })),
}));
