import type { Run, RunStage } from "./ipc";
import { stageTitle } from "./stageMeta";
import { reportTime, type ReportFact } from "./statusReport";
import { useProjectStore } from "../stores/projectStore";
import { findWorkspaceName, findWorkspaceProjectId, useWorkspaceStore } from "../stores/workspaceStore";

/** What a stage's error is about, for its Copy (#1898): the run, the stage and
 *  the model it ran on, where it ran, and when it ended. Read when Copy is
 *  pressed, from what the app has loaded. */
export function stageFacts(run: Pick<Run, "task" | "workspaceId">, stage: RunStage): ReportFact[] {
  const workspaces = useWorkspaceStore.getState();
  const projectId = findWorkspaceProjectId(workspaces, run.workspaceId);
  const { current, recent } = useProjectStore.getState();
  const project = [current, ...recent].find((p) => p?.id === projectId);
  const workspace =
    findWorkspaceName(workspaces.workspacesByProjectId, run.workspaceId) ??
    workspaces.workspaces.find((w) => w.id === run.workspaceId)?.name;
  return [
    ["Run", run.task],
    ["Stage", stageTitle(stage)],
    ["Model", stage.ranModel ?? (stage.escalated && stage.escalateModel ? stage.escalateModel : stage.agentModel)],
    ["Workspace", workspace],
    ["Repo", project?.name],
    ["Time", reportTime(stage.finishedAt)],
  ];
}
