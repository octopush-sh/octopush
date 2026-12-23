/**
 * changedByStore — Review's "Changed by" (#1477), per workspace.
 *
 * `dataByWs` holds what was read of the workspace's crew (stage snapshots and
 * commit trailers, `loadCrewAttribution`), keyed on what it was read for so a
 * repeat asks nothing. `shownByWs` is set by ReviewCanvas while it is on
 * screen: one group per stage that last changed a file on the canvas (and
 * "outside the crew"), which the Companion lists as its filter; `pathsByWs`
 * holds the same per file (the group's key, null outside the crew), so the
 * Companion's "How this change was built" tells the same story (#1581).
 * `filterByWs`
 * is the group the reader picked; the canvas shows only its files.
 * `revByWs` counts the workspace's crew stage updates (`run://stage-update`):
 * it is part of what a read is keyed on, so a stage that finishes or loops
 * back is read again even when the canvas's files stay the same. Not
 * persisted.
 */
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import type { Run } from "../lib/ipc";
import { loadCrewAttribution, type CrewAttribution } from "../lib/changedBy";

export interface ChangedByGroup {
  key: string;
  label: string;
  files: number;
}

interface ChangedByState {
  dataByWs: Record<string, { key: string; data: CrewAttribution }>;
  shownByWs: Record<string, ChangedByGroup[]>;
  pathsByWs: Record<string, Record<string, string | null>>;
  filterByWs: Record<string, string>;
  revByWs: Record<string, number>;
  /** Read the crew's record for `key` (the canvas's files, commits and
   *  `revByWs`); a key already read, or being read, asks nothing again. A
   *  failed read is asked again next time. */
  load: (workspaceId: string, workspacePath: string, commitsAhead: number, key: string) => Promise<void>;
  /** Let the next `load` read again whatever its key (the canvas left). */
  forget: (workspaceId: string) => void;
  /** A crew stage of the workspace changed: its record is read again. */
  bump: (workspaceId: string) => void;
  /** The canvas's groups and each of its files' group key (null outside the
   *  crew); an equal pair is ignored. Empty groups clear both. */
  publish: (workspaceId: string, groups: ChangedByGroup[], paths?: Record<string, string | null>) => void;
  /** Show only `key`'s files, or every file with null. */
  setFilter: (workspaceId: string, key: string | null) => void;
}

/** The key each workspace's latest read was asked for: an older read that
 *  lands after it is dropped. */
const asked: Record<string, string> = {};

export const useChangedBy = create<ChangedByState>((set, get) => ({
  dataByWs: {},
  shownByWs: {},
  pathsByWs: {},
  filterByWs: {},
  revByWs: {},
  load: async (workspaceId, workspacePath, commitsAhead, key) => {
    if (asked[workspaceId] === key) return;
    asked[workspaceId] = key;
    const data = await loadCrewAttribution(workspaceId, workspacePath, commitsAhead).catch(() => null);
    if (asked[workspaceId] !== key) return;
    if (!data) {
      delete asked[workspaceId];
      return;
    }
    set((s) => ({ dataByWs: { ...s.dataByWs, [workspaceId]: { key, data } } }));
  },
  forget: (workspaceId) => {
    delete asked[workspaceId];
  },
  bump: (workspaceId) =>
    set((s) => ({ revByWs: { ...s.revByWs, [workspaceId]: (s.revByWs[workspaceId] ?? 0) + 1 } })),
  publish: (workspaceId, groups, paths = {}) => {
    const cur = get().shownByWs[workspaceId];
    if (groups.length === 0 && !cur) return;
    if (
      cur &&
      JSON.stringify(cur) === JSON.stringify(groups) &&
      JSON.stringify(get().pathsByWs[workspaceId] ?? {}) === JSON.stringify(paths)
    )
      return;
    set((s) => {
      const next = { ...s.shownByWs };
      const nextPaths = { ...s.pathsByWs };
      if (groups.length === 0) {
        delete next[workspaceId];
        delete nextPaths[workspaceId];
      } else {
        next[workspaceId] = groups;
        nextPaths[workspaceId] = paths;
      }
      return { shownByWs: next, pathsByWs: nextPaths };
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
  useChangedBy.setState({ dataByWs: {}, shownByWs: {}, pathsByWs: {}, filterByWs: {}, revByWs: {} });
}

// `RUN_EVENTS.stageUpdate`, named here so the many suites that mock the
// whole ipc module can still import this store.
void listen<{ runId: string; run: Run }>("run://stage-update", (ev) => {
  useChangedBy.getState().bump(ev.payload.run.workspaceId);
});
