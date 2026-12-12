import { useCallback, useEffect, useState } from "react";
import { ipc, type UnapprovedRepoHooks } from "../lib/ipc";

/** The projects whose repo hooks run something the user hasn't approved
 *  (#1596): those of `projectIds`, or every open project when null. Read
 *  again whenever `refresh` changes. `approve` is "Run with these". */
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
    setList((l) => l.filter((x) => x.projectId !== u.projectId));
  }, []);
  return { list, approve };
}
