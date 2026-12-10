/**
 * changedByStore — Review's "Changed by" (#1477), per workspace.
 *
 * `dataByWs` holds what was read of the workspace's crew (stage snapshots and
 * commit trailers, `loadCrewAttribution`), keyed on what it was read for so a
 * repeat asks nothing. `shownByWs` is set by ReviewCanvas while it is on
 * screen: one group per stage that last changed a file on the canvas (and
 * "outside the crew"), which the Companion lists as its filter. `filterByWs`
 * is the group the reader picked; the canvas shows only its files. Not
 * persisted.
 */
import { create } from "zustand";
import { loadCrewAttribution, type CrewAttribution } from "../lib/changedBy";

export interface ChangedByGroup {
  key: string;
  label: string;
  files: number;
}

interface ChangedByState {
  dataByWs: Record<string, { key: string; data: CrewAttribution }>;
  shownByWs: Record<string, ChangedByGroup[]>;
  filterByWs: Record<string, string>;
  /** Read the crew's record for `key` (the canvas's files and commits); a
   *  key already read, or being read, asks nothing again. */
  load: (workspaceId: string, workspacePath: string, commitsAhead: number, key: string) => Promise<void>;
  /** The canvas's groups; equal groups are ignored. Empty clears them. */
  publish: (workspaceId: string, groups: ChangedByGroup[]) => void;
  /** Show only `key`'s files, or every file with null. */
  setFilter: (workspaceId: string, key: string | null) => void;
}

/** The key each workspace's latest read was asked for: an older read that
 *  lands after it is dropped. */
const asked: Record<string, string> = {};

export const useChangedBy = create<ChangedByState>((set, get) => ({
  dataByWs: {},
  shownByWs: {},
  filterByWs: {},
  load: async (workspaceId, workspacePath, commitsAhead, key) => {
    if (asked[workspaceId] === key) return;
    asked[workspaceId] = key;
    const data = await loadCrewAttribution(workspaceId, workspacePath, commitsAhead).catch(() => null);
    if (!data || asked[workspaceId] !== key) return;
    set((s) => ({ dataByWs: { ...s.dataByWs, [workspaceId]: { key, data } } }));
  },
  publish: (workspaceId, groups) => {
    const cur = get().shownByWs[workspaceId];
    if (groups.length === 0 && !cur) return;
    if (cur && JSON.stringify(cur) === JSON.stringify(groups)) return;
    set((s) => {
      const next = { ...s.shownByWs };
      if (groups.length === 0) delete next[workspaceId];
      else next[workspaceId] = groups;
      return { shownByWs: next };
    });
  },
  setFilter: (workspaceId, key) =>
    set((s) => {
      const next = { ...s.filterByWs };
      if (key === null) delete next[workspaceId];
      else next[workspaceId] = key;
      return { filterByWs: next };
    }),
}));

/** Forget every read (tests). */
export function resetChangedBy() {
  for (const k of Object.keys(asked)) delete asked[k];
  useChangedBy.setState({ dataByWs: {}, shownByWs: {}, filterByWs: {} });
}
