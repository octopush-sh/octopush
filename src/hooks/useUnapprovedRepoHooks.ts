import { useCallback, useEffect, useState } from "react";
import { ipc, type UnapprovedRepoHooks } from "../lib/ipc";

/** The repo hooks that run something the user hasn't approved (#1596), one
 *  per project and version: those of `projectIds` and their Routines, or of
 *  every open project and Routine when null. Read again whenever `refresh`
 *  changes. `approve` is "Run with these". */
export function useUnapprovedRepoHooks(projectIds: string[] | null, refresh?: unknown) {
  const key = projectIds ? [...new Set(projectIds)].sort().join("\n") : null;
  const [list, setList] = useState<UnapprovedRepoHooks[]>([]);
  useEffect(() => {
    setList([]);
    if (key === "") return;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.unapprovedRepoHooks(key === null ? null : key.split("\n")))
      .then((l) => { if (alive) setList(l); })
      .catch(() => {});
    return () => { alive = false; };
  }, [key, refresh]);
  const approve = useCallback(async (u: UnapprovedRepoHooks) => {
    await ipc.acknowledgeRepoHooks(u.projectId, u.hash);
    setList((l) => l.filter((x) => x.projectId !== u.projectId || x.hash !== u.hash));
  }, []);
  return { list, approve };
}
