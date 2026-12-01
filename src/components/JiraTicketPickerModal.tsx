import type { Issue, TrackerKind } from "../lib/types";
import { InlineTicketPicker } from "./InlineTicketPicker";
import { ModalShell } from "./ModalShell";
import { SheetHead } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

interface Props {
  candidates: Issue[];
  projectKey: string | null;
  projectId?: string | null;
  /** The project's tracker, for the picker's copy (#1283). */
  tracker?: TrackerKind | null;
  title: string;
  onPick: (key: string) => void;
  onClose: () => void;
}

export function JiraTicketPickerModal({ candidates, projectKey, projectId = null, tracker = null, title, onPick, onClose }: Props) {
  return (
    <ModalShell onClose={onClose} ariaLabel={title}>
      <div className={`${SHEET_FRAME} flex max-h-[80vh] w-[560px] max-w-[92vw] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">{title}</span>
        </SheetHead>

        <div className="overflow-y-auto p-5">
          <InlineTicketPicker
            candidates={candidates}
            projectKey={projectKey}
            projectId={projectId}
            tracker={tracker}
            onPick={onPick}
            onCancel={onClose}
          />
        </div>
      </div>
    </ModalShell>
  );
}
