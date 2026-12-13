import { useCallback, useEffect, useState } from "react";
import { ipc, type UnapprovedRepoHooks } from "../lib/ipc";

/** The repo hooks that run something the user hasn't approved (#1596), one
 *  per project and version: those of `projectIds` and their Routines, or of
 *  every open project and Routine when null. `unreadable`: the Routines
 *  whose hooks can't be previewed before a fire (#1620). Read again whenever
 *  `refresh` changes. `approve` is "Run with these". */
export function useUnapprovedRepoHooks(projectIds: string[] | null, refresh?: unknown) {
  const key = projectIds ? [...new Set(projectIds)].sort().join("\n") : null;
  const [list, setList] = useState<UnapprovedRepoHooks[]>([]);
  const [unreadable, setUnreadable] = useState<string[]>([]);
  useEffect(() => {
    setList([]);
    setUnreadable([]);
    if (key === "") return;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.unapprovedRepoHooks(key === null ? null : key.split("\n")))
      .then((r) => {
        if (!alive) return;
        setList(r.unapproved);
        setUnreadable(r.unreadableRoutineIds);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [key, refresh]);
  const approve = useCallback(async (u: UnapprovedRepoHooks) => {
    await ipc.acknowledgeRepoHooks(u.projectId, u.hash);
    setList((l) => l.filter((x) => x.projectId !== u.projectId || x.hash !== u.hash));
  }, []);
  return { list, unreadable, approve };
}
