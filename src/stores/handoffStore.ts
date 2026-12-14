import { create } from "zustand";
import { ipc, type HandoffRun, type HandoffWorkspace, type Handoffs } from "../lib/ipc";
import { handoffKey } from "../lib/handoffs";
import { useChatStore } from "./chatStore";

/** Hand-offs from outside agents (#1686): what an agent handed over through
 *  octopush-mcp that nobody has begun. Mission Control's "Waiting to begin"
 *  reads it; opening a workspace takes its brief into the Talk composer,
 *  unsent, once. */
interface HandoffState {
  workspaces: HandoffWorkspace[];
  runs: HandoffRun[];
  /** True once the list was read at least once this session. */
  loaded: boolean;
  /** Workspaces whose composer was just seeded with a brief and hasn't shown
   *  where it came from yet: the composer takes the flag with the seed
   *  (`takeProvenance`) and shows the provenance line. */
  provenanceByWs: Record<string, true>;
  load: () => Promise<void>;
  apply: (handoffs: Handoffs) => void;
  hasBrief: (workspaceId: string) => boolean;
  /** Take a workspace's brief (the backend clears it as it reads, so it comes
   *  out once) and put it in the workspace's Talk composer. Never sends it.
   *  Resolves true when a brief was seeded. */
  take: (workspaceId: string) => Promise<boolean>;
  takeProvenance: (workspaceId: string) => boolean;
}

/** Briefs taken this session, by key: a list read before the take committed
 *  (a watch that raced it) must not bring the card back. A newer brief on the
 *  same workspace has a new key and shows. */
const taken = new Set<string>();
/** Takes in flight, so a double open asks once. */
const inFlight = new Set<string>();

function withoutTaken(handoffs: Handoffs): Handoffs {
  return {
    workspaces: handoffs.workspaces.filter((w) => !taken.has(handoffKey({ kind: "brief", workspace: w }))),
    runs: handoffs.runs,
  };
}

export const useHandoffStore = create<HandoffState>((set, get) => ({
  workspaces: [],
  runs: [],
  loaded: false,
  provenanceByWs: {},

  load: async () => {
    if (typeof ipc.listHandoffs !== "function") return;
    try {
      get().apply(await ipc.listHandoffs());
    } catch {
      // The list is a convenience: a failed read leaves the last one.
    }
  },

  apply: (handoffs) => {
    // An answer of another shape (an older core) changes nothing.
    if (!Array.isArray(handoffs?.workspaces) || !Array.isArray(handoffs?.runs)) return;
    const next = withoutTaken(handoffs);
    set({ workspaces: next.workspaces, runs: next.runs, loaded: true });
  },

  hasBrief: (workspaceId) => get().workspaces.some((w) => w.workspaceId === workspaceId),

  take: async (workspaceId) => {
    if (inFlight.has(workspaceId) || typeof ipc.takeWorkspaceHandoff !== "function") return false;
    const listed = get().workspaces.find((w) => w.workspaceId === workspaceId);
    inFlight.add(workspaceId);
    try {
      const brief = await ipc.takeWorkspaceHandoff(workspaceId);
      if (listed) taken.add(handoffKey({ kind: "brief", workspace: listed }));
      set((s) => ({ workspaces: s.workspaces.filter((w) => w.workspaceId !== workspaceId) }));
      if (typeof brief !== "string" || brief.length === 0) return false;
      // The flag first: the composer reads it as it takes the seed.
      set((s) => ({ provenanceByWs: { ...s.provenanceByWs, [workspaceId]: true } }));
      useChatStore.getState().seedComposer(workspaceId, brief);
      return true;
    } catch {
      // Left listed: the next open (or the card) asks again.
      return false;
    } finally {
      inFlight.delete(workspaceId);
    }
  },

  takeProvenance: (workspaceId) => {
    if (!get().provenanceByWs[workspaceId]) return false;
    set((s) => {
      const { [workspaceId]: _gone, ...rest } = s.provenanceByWs;
      return { provenanceByWs: rest };
    });
    return true;
  },
}));

/** Tests only. */
export function resetHandoffStoreForTests(): void {
  taken.clear();
  inFlight.clear();
  useHandoffStore.setState({ workspaces: [], runs: [], loaded: false, provenanceByWs: {} });
}
