// Review's "Changed by" (#1477) for the files on the canvas: reads the crew's
// record when the files or commits change, gives each file its attribution
// (null = changed outside the crew), publishes the groups the Companion
// filters by, and says which group the reader picked. No crew record for
// the workspace (or the This turn view): nothing, so no file says a thing.
import { useEffect, useMemo } from "react";
import { OUTSIDE, attributionOf, changedByKey, type FileAttribution } from "../lib/changedBy";
import { useChangedBy, type ChangedByGroup } from "../stores/changedByStore";

export interface ChangedByView {
  byPath: Map<string, FileAttribution | null> | null;
  /** The group whose files alone are shown; null shows every file. */
  filter: string | null;
}

export function useChangedByView(
  workspaceId: string,
  workspacePath: string,
  commitsAhead: number,
  paths: string[],
  view: "working" | "committed" | null,
): ChangedByView {
  const key = `${commitsAhead}|${[...paths].sort().join("\n")}`;
  // A crew stage update reads again even when the files stay the same.
  const rev = useChangedBy((s) => s.revByWs[workspaceId] ?? 0);
  useEffect(() => {
    if (view && paths.length > 0) void useChangedBy.getState().load(workspaceId, workspacePath, commitsAhead, `${rev}|${key}`);
    // `key` carries `paths` and `commitsAhead`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, workspacePath, key, rev, view]);
  // Opening Review again reads again: the record may have moved meanwhile.
  useEffect(() => () => useChangedBy.getState().forget(workspaceId), [workspaceId]);

  const data = useChangedBy((s) => s.dataByWs[workspaceId]?.data);
  const byPath = useMemo(
    () => (data?.crew && view ? new Map(paths.map((p) => [p, attributionOf(data, p, view === "committed")])) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, view, key],
  );
  const groups = useMemo(() => changedByGroups(byPath), [byPath]);
  const pathKeys = useMemo(() => changedByPathKeys(byPath), [byPath]);

  useEffect(() => useChangedBy.getState().publish(workspaceId, groups, pathKeys), [workspaceId, groups, pathKeys]);
  useEffect(() => () => useChangedBy.getState().publish(workspaceId, []), [workspaceId]);

  const picked = useChangedBy((s) => s.filterByWs[workspaceId] ?? null);
  const filter = picked !== null && groups.some((g) => g.key === picked) ? picked : null;
  return { byPath, filter };
}

/** Each file's group key, null for "outside the crew" (#1581). Exported for
 *  tests. */
export function changedByPathKeys(byPath: Map<string, FileAttribution | null> | null): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [path, a] of byPath ?? []) out[path] = a ? changedByKey(a) : null;
  return out;
}

/** One group per stage (or model) that last changed a file, the most files
 *  first, "outside the crew" last. Exported for tests. */
export function changedByGroups(byPath: Map<string, FileAttribution | null> | null): ChangedByGroup[] {
  if (!byPath) return [];
  const count = new Map<string, number>();
  for (const a of byPath.values()) {
    const k = changedByKey(a);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  return [...count]
    .map(([key, files]) => ({ key, label: key === OUTSIDE ? "outside the crew" : key, files }))
    .sort((a, b) => Number(a.key === OUTSIDE) - Number(b.key === OUTSIDE) || b.files - a.files || a.label.localeCompare(b.label));
}
