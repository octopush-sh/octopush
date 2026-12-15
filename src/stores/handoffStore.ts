import { create } from "zustand";
import { ipc, type HandoffRun, type HandoffWorkspace, type Handoffs } from "../lib/ipc";
import { handoffKey } from "../lib/handoffs";
import { parseShellCommand } from "../lib/shellCommand";
import { useChatStore } from "./chatStore";

/** The hand-off a composer's draft holds: whose brief, by its stamp, and the
 *  brief as the composer was given it (to tell when the draft no longer
 *  carries it, `draftCarriesBrief`). */
export interface HeldHandoff {
  workspaceId: string;
  handoffAt: string;
  brief?: string;
}

/** Hand-offs from outside agents (#1686): what an agent handed over through
 *  octopush-mcp that nobody has begun. Mission Control's "Waiting to begin"
 *  reads it; opening a workspace puts its brief in the Talk composer,
 *  unsent. The stored brief stays until Talk accepts the draft holding it,
 *  or the draft is emptied (`finish`), so a switch, a reload, a quit or a
 *  dismissed note never loses it. */
interface HandoffState {
  workspaces: HandoffWorkspace[];
  runs: HandoffRun[];
  /** True once the list was read at least once this session. */
  loaded: boolean;
  /** Workspaces whose composer seed is a hand-off's draft and hasn't been
   *  taken yet: the composer takes the hold with the seed
   *  (`takeProvenance`) and shows the provenance line. */
  provenanceByWs: Record<string, HeldHandoff>;
  load: () => Promise<void>;
  apply: (handoffs: Handoffs) => void;
  hasBrief: (workspaceId: string) => boolean;
  /** Read a workspace's brief and put it in its Talk composer, once a
   *  session (the stored brief stays). Never sends it. Resolves true when a
   *  brief was seeded. */
  take: (workspaceId: string) => Promise<boolean>;
  takeProvenance: (workspaceId: string) => HeldHandoff | null;
  /** An unsent draft holding a hand-off goes back to its own workspace's
   *  seed, with its provenance, when the composer leaves that workspace. */
  giveBack: (held: HeldHandoff, draft: string) => void;
  /** Hold a hand-off for a workspace's next seed (a draft a refused or
   *  called-off send gave back there): the composer takes it with the seed. */
  holdFor: (held: HeldHandoff) => void;
  /** Talk accepted the draft holding the hand-off, or it was emptied: clear
   *  the stored brief (that stamp only; a newer one stays). */
  finish: (held: HeldHandoff) => Promise<void>;
}

const briefKey = (h: HeldHandoff) => `workspace:${h.workspaceId}@${h.handoffAt}`;

/** Briefs seeded this session, by key: opening the workspace again seeds
 *  nothing more (its draft, or the seed it was given back to, holds it). A
 *  reload starts afresh and seeds the stored brief again. */
const seeded = new Set<string>();
/** Briefs finished this session, by key: a list read before the clear
 *  committed (a watch that raced it) must not bring the card back. A newer
 *  brief has a new key and shows. */
const finished = new Set<string>();
/** Reads in flight, so a double open asks once. */
const inFlight = new Set<string>();

/** A brief as the composer may hold it: Talk would run a draft starting `$ `
 *  or `/run ` as a shell command on Send, so such a brief goes in behind the
 *  `\` escape and Send gives it to the agent. octopush-mcp refuses such a
 *  brief already; this holds for any other writer. */
export function composerSafe(brief: string): string {
  return parseShellCommand(brief) === null ? brief : `\\${brief.trimStart()}`;
}

/** Whether a draft still carries any line of the brief it holds: Send never
 *  runs such a draft as a shell command, since the brief's lines would ride
 *  into the script. A hold that doesn't know its brief counts as carried. */
export function draftCarriesBrief(draft: string, brief: string | undefined): boolean {
  if (brief === undefined) return true;
  const lines = brief
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^\\/, ""))
    .filter((l) => l.length > 0);
  return lines.some((l) => draft.includes(l));
}

function withoutFinished(handoffs: Handoffs): Handoffs {
  return {
    workspaces: handoffs.workspaces.filter((w) => !finished.has(handoffKey({ kind: "brief", workspace: w }))),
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
    const next = withoutFinished(handoffs);
    set({ workspaces: next.workspaces, runs: next.runs, loaded: true });
  },

  hasBrief: (workspaceId) => get().workspaces.some((w) => w.workspaceId === workspaceId),

  take: async (workspaceId) => {
    if (inFlight.has(workspaceId) || typeof ipc.getWorkspaceHandoff !== "function") return false;
    inFlight.add(workspaceId);
    try {
      const found = await ipc.getWorkspaceHandoff(workspaceId);
      if (!found || typeof found.brief !== "string" || found.brief.length === 0) return false;
      const brief = composerSafe(found.brief);
      const held: HeldHandoff = { workspaceId, handoffAt: found.handoffAt, brief };
      const key = briefKey(held);
      if (seeded.has(key) || finished.has(key)) return false;
      seeded.add(key);
      // The hold first: the composer reads it as it takes the seed.
      set((s) => ({ provenanceByWs: { ...s.provenanceByWs, [workspaceId]: held } }));
      useChatStore.getState().seedComposer(workspaceId, brief);
      return true;
    } catch {
      // Still listed: the next open (or the card) asks again.
      return false;
    } finally {
      inFlight.delete(workspaceId);
    }
  },

  takeProvenance: (workspaceId) => {
    const held = get().provenanceByWs[workspaceId] ?? null;
    if (!held) return null;
    set((s) => {
      const { [workspaceId]: _taken, ...rest } = s.provenanceByWs;
      return { provenanceByWs: rest };
    });
    return held;
  },

  giveBack: (held, draft) => {
    get().holdFor(held);
    useChatStore.getState().seedComposer(held.workspaceId, draft);
  },

  holdFor: (held) => set((s) => ({ provenanceByWs: { ...s.provenanceByWs, [held.workspaceId]: held } })),

  finish: async (held) => {
    const key = briefKey(held);
    finished.add(key);
    set((s) => ({
      workspaces: s.workspaces.filter((w) => !(w.workspaceId === held.workspaceId && w.handoffAt === held.handoffAt)),
    }));
    if (typeof ipc.clearWorkspaceHandoff !== "function") return;
    try {
      await ipc.clearWorkspaceHandoff(held.workspaceId, held.handoffAt);
    } catch {
      // The stored brief stays and comes back after a relaunch: never lost.
    }
  },
}));

/** Tests only. */
export function resetHandoffStoreForTests(): void {
  seeded.clear();
  finished.clear();
  inFlight.clear();
  useHandoffStore.setState({ workspaces: [], runs: [], loaded: false, provenanceByWs: {} });
}
