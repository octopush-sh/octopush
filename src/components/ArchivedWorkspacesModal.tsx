import { useEffect, useState } from "react";
import { ipc } from "../lib/ipc";
import { useGroupsStore } from "../stores/groupsStore";
import type { Workspace } from "../lib/types";
import { Button } from "./controls/Button";
import { SheetHead } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

interface Props {
  projectId: string;
  projectName: string;
  projectPath: string;
  /** Called after a successful restore so the parent can refresh the rail. */
  onRestored: (projectId: string) => void;
  onClose: () => void;
}

export function ArchivedWorkspacesModal({
  projectId,
  projectName,
  projectPath,
  onRestored,
  onClose,
}: Props) {
  const [items, setItems] = useState<Workspace[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // An archived mission keeps its group (`group_id` stays on its row), so
  // restoring it returns it to that group if the group still exists. Removing
  // a group clears its members' `group_id`, archived ones included, so a
  // mission whose group is gone shows no group here and comes back loose. A
  // group of another project, or one not loaded, counts as none (the rail's
  // `ownGroupId` rule).
  const groups = useGroupsStore((s) => s.groups);
  const groupNameOf = (w: Workspace) =>
    groups.find((g) => g.id === w.groupId && g.scope === "workspace" && g.projectId === w.projectId)?.name ?? null;

  useEffect(() => {
    let alive = true;
    setLoadError(false);
    ipc.listArchivedWorkspaces(projectId)
      .then((ws) => { if (alive) setItems(ws); })
      .catch(() => { if (alive) { setItems([]); setLoadError(true); } });
    return () => { alive = false; };
  }, [projectId]);

  async function restore(w: Workspace) {
    setBusyId(w.id);
    setActionError(null);
    try {
      await ipc.restoreWorkspace(w.id, projectPath, w.branch, w.worktreePath ?? null);
      setItems((prev) => (prev ?? []).filter((x) => x.id !== w.id));
      onRestored(projectId);
    } catch (err) {
      setActionError(`Couldn't restore "${w.name}": ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className={`${SHEET_FRAME} flex w-[420px] max-w-[92vw] flex-col`} aria-label="Archived workspaces">
      <SheetHead onClose={onClose}>
        <span className="octo-label">Archived</span>
        <span className="min-w-0 truncate text-[12.5px] text-octo-sage">{projectName}</span>
      </SheetHead>
      <div className="max-h-[300px] overflow-y-auto p-1.5">
        {items === null ? (
          <div className="py-4 text-center text-[13px] text-octo-mute">Loading…</div>
        ) : loadError ? (
          <div className="py-4 text-center text-[13px] text-octo-rouge">Couldn't load archived workspaces</div>
        ) : items.length === 0 ? (
          <div className="py-4 text-center text-[13px] text-octo-mute">No archived workspaces</div>
        ) : (
          <ul className="flex flex-col">
            {items.map((w) => (
              <li key={w.id} className="flex h-9 items-center gap-2 rounded-control px-2.5 hover:bg-octo-panel-2">
                <span className="flex-1 truncate text-[13px] text-octo-ivory">{w.name}</span>
                {groupNameOf(w) && (
                  <span
                    className="max-w-[90px] shrink-0 truncate font-mono text-[11px] text-octo-mute"
                    title={`In the group "${groupNameOf(w)}": restoring returns it there`}
                  >
                    {groupNameOf(w)} ·
                  </span>
                )}
                <span className="truncate font-mono text-[11px] text-octo-mute">{w.branch}</span>
                <Button variant="ghost" size="sm" onClick={() => void restore(w)} disabled={busyId === w.id}>
                  {busyId === w.id ? "Restoring…" : "Restore"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {actionError && <div className="px-5 pb-3 text-[12px] text-octo-rouge">{actionError}</div>}
    </div>
  );
}
