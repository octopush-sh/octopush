import { useEffect, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { deleteBody } from "../lib/makeProject";
import { ipc, type ProjectContents } from "../lib/ipc";
import type { ProjectInfo } from "../lib/types";

interface Props {
  project: ProjectInfo;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

/** "Delete from disk…", asked with the folder it removes and what is in it
 *  (#1950): a project's name can differ from its folder's, and the Sketchbook's
 *  folder is hidden and holds every old idea. */
export function DeleteProjectDialog({ project, onConfirm, onCancel }: Props) {
  const [contents, setContents] = useState<ProjectContents | null>(null);
  useEffect(() => {
    let live = true;
    ipc.projectContents(project.id).then((c) => live && setContents(c)).catch(() => {});
    return () => {
      live = false;
    };
  }, [project.id]);
  return (
    <ConfirmDialog
      title={`Delete this ${project.sketch ? "sketch" : "project"} from disk?`}
      // Until it is read, or when it can't be, the folder is named whole.
      body={contents ? deleteBody(project.name, contents) : `“${project.name}” and its folder ${project.path} go for good, with everything in it. Nothing goes to the Trash.`}
      destructiveLabel="Delete it for good"
      requireInput={project.name}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
