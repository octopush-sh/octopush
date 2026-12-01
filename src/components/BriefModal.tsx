import { Copy } from "lucide-react";
import { copyToClipboard } from "../lib/clipboard";
import { ModalShell } from "./ModalShell";
import { IconAction } from "./controls/Button";
import { SheetHead } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

interface Props {
  task: string;
  pipelineName: string;
  stageCount: number;
  onClose: () => void;
}

/** The full run brief in a proper dialog. Long multi-paragraph tasks used to
 *  surface via a native `title` tooltip, which renders as a giant unstyled
 *  blob for anything past a sentence — this replaces it with the canonical
 *  ModalShell: scrollable, copyable, on-brand. */
export function BriefModal({ task, pipelineName, stageCount, onClose }: Props) {
  return (
    <ModalShell onClose={onClose} ariaLabel="The brief" panelClassName="w-[640px] max-w-[92vw]">
      <div className={`${SHEET_FRAME} flex max-h-[72vh] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">The brief</span>
          <span className="min-w-0 truncate font-mono text-[11px] text-octo-mute">
            {pipelineName} · {stageCount} {stageCount === 1 ? "stage" : "stages"}
          </span>
          <IconAction icon={Copy} label="Copy the brief" onClick={() => void copyToClipboard(task, "Brief copied")} className="ml-auto" />
        </SheetHead>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* A brief is the headline of a run, so it keeps its serif. */}
          <p className="whitespace-pre-wrap font-serif text-[17px] leading-[1.5] text-octo-ivory">{task}</p>
        </div>
      </div>
    </ModalShell>
  );
}
