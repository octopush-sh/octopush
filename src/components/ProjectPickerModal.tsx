import type { ProjectInfo } from "../lib/types";
import { ModalShell } from "./ModalShell";
import { SheetHead } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

interface Props {
  candidates: ProjectInfo[];
  title: string;
  onPick: (projectId: string) => void;
  onClose: () => void;
}

export function ProjectPickerModal({ candidates, title, onPick, onClose }: Props) {
  return (
    <ModalShell onClose={onClose} ariaLabel="Select Octopush Project">
      <div className={`${SHEET_FRAME} flex w-[480px] max-w-[92vw] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">{title}</span>
        </SheetHead>

        <div className="overflow-y-auto p-1.5">
          {candidates.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => onPick(p.id)}
              className="flex w-full flex-col gap-0.5 rounded-control px-3 py-2 text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
            >
              <span className="text-[13px] text-octo-ivory">{p.name}</span>
              <span className="truncate font-mono text-[11px] text-octo-mute">{p.path}</span>
            </button>
          ))}
        </div>
      </div>
    </ModalShell>
  );
}
