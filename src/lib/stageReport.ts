import type { Run, RunStage } from "./ipc";
import { stageTitle } from "./stageMeta";
import { reportTime, statusReport, type ReportFact } from "./statusReport";
import { useProjectStore } from "../stores/projectStore";
import { findWorkspaceName, findWorkspaceProjectId, useWorkspaceStore } from "../stores/workspaceStore";

/** The workspace and the repo an error happened in, from what the app has
 *  loaded. */
function placeFacts(workspaceId: string): ReportFact[] {
  const workspaces = useWorkspaceStore.getState();
  const projectId = findWorkspaceProjectId(workspaces, workspaceId);
  const { current, recent } = useProjectStore.getState();
  return [
    [
      "Workspace",
      findWorkspaceName(workspaces.workspacesByProjectId, workspaceId) ??
        workspaces.workspaces.find((w) => w.id === workspaceId)?.name,
    ],
    ["Repo", [current, ...recent].find((p) => p?.id === projectId)?.name],
  ];
}

/** What a stage's error is about, for its Copy (#1898): the run, the stage and
 *  the model it ran on, where it ran, and when it ended. Read when Copy is
 *  pressed. */
export function stageFacts(run: Pick<Run, "task" | "workspaceId">, stage: RunStage): ReportFact[] {
  return [
    ["Run", run.task],
    ["Stage", stageTitle(stage)],
    ["Model", stage.ranModel ?? (stage.escalated && stage.escalateModel ? stage.escalateModel : stage.agentModel)],
    ...placeFacts(run.workspaceId),
    ["Time", reportTime(stage.finishedAt)],
  ];
}

/** What Copy takes beside an error met in a workspace just now. */
export function workspaceReport(message: string, workspaceId: string): string {
  return statusReport(message, [...placeFacts(workspaceId), ["Time", reportTime(Date.now())]]);
}
