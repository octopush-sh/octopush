import { useEffect, useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { deleteLines } from "../lib/makeProject";
import { errorText } from "../lib/statusReport";
import { ipc } from "../lib/ipc";
import type { ProjectInfo } from "../lib/types";

interface Props {
  project: ProjectInfo;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

/** "Delete from disk…", asked with everything it removes and what it leaves
 *  (#1950): a project's name can differ from its folder's, its path can be a
 *  link, its missions are in folders of their own, and another project's files
 *  may be in the way. It can be confirmed once that is on screen, or once it
 *  says it couldn't be read, and only with the name typed. */
export function DeleteProjectDialog({ project, onConfirm, onCancel }: Props) {
  const [read, setRead] = useState<{ id: string; lines: string[] } | null>(null);
  const { id, name, path } = project;
  useEffect(() => {
    let live = true;
    const show = (lines: string[]) => live && setRead({ id, lines });
    ipc.projectContents(id).then(
      (c) => show(deleteLines(name, c)),
      (e: unknown) => show([`“${name}” and its folder ${path} go for good, with everything in it.`, `Octopush couldn't read what that is: ${errorText(e)}`, "Nothing goes to the Trash."]),
    );
    return () => {
      live = false;
    };
  }, [id, name, path]);
  const lines = read?.id === id ? read.lines : null;
  return (
    <ConfirmDialog
      title={`Delete this ${project.sketch ? "sketch" : "project"} from disk?`}
      body={lines?.[0] ?? `Reading what “${name}” holds…`}
      details={lines?.slice(1)}
      notYet={lines ? null : "Reading what goes with it…"}
      destructiveLabel="Delete it for good"
      requireInput={name}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
