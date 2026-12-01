import { useMemo } from "react";
import { ipc } from "../lib/ipc";
import type { Issue, StatusCategory } from "../lib/types";
import { selectElsewhereIssues, issueTypeToken } from "../lib/issueTrackerSelectors";
import { ModalShell } from "./ModalShell";
import { SheetHead } from "./controls/Sheet";
import { SHEET_FRAME } from "../lib/sheetStyles";

const STATUS_DOT: Record<StatusCategory, string> = {
  todo: "text-octo-mute",
  inProgress: "text-state-blue",
  done: "text-octo-verdigris",
  unknown: "text-octo-sage",
};

interface Props {
  issues: Issue[];
  activeProjectKey: string | null;
  onClose: () => void;
}

export function ElsewhereModal({ issues, activeProjectKey, onClose }: Props) {
  // Same in-progress-elsewhere set the footer counts (selectElsewhereIssues)
  // — the modal's rows always sum to the footer's number.
  const grouped = useMemo(() => {
    const map = new Map<string, Issue[]>();
    for (const it of selectElsewhereIssues(issues, activeProjectKey)) {
      const prefix = it.key.split("-")[0];
      const list = map.get(prefix) ?? [];
      list.push(it);
      map.set(prefix, list);
    }
    return Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [issues, activeProjectKey]);

  return (
    <ModalShell onClose={onClose} ariaLabel="Tickets elsewhere">
      <div className={`${SHEET_FRAME} flex max-h-[80vh] w-[640px] max-w-[92vw] flex-col`}>
        <SheetHead onClose={onClose}>
          <span className="octo-label">Tickets elsewhere</span>
        </SheetHead>

        <div className="overflow-y-auto px-3 py-3">
          {grouped.length === 0 && (
            <p className="px-2 text-[13px] text-octo-sage">Nothing in-progress elsewhere.</p>
          )}
          {grouped.map(([prefix, items]) => (
            <div key={prefix} className="mb-4">
              <div className="octo-label mb-1 px-2">{prefix}</div>
              {items.map((it) => (
                <button
                  key={it.key}
                  type="button"
                  onClick={() => ipc.openFileInSystem(it.url).catch(() => {})}
                  // The ring sits inside the row, as on the Companion's rows:
                  // the rows touch, and the list scrolls, so a ring 2px out
                  // would run under its neighbours and the scroller's edge.
                  className="flex h-8 w-full items-center gap-2 rounded-control px-2 text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
                >
                  <span
                    aria-label={it.statusCategory}
                    className={`h-[6px] w-[6px] rounded-full ${STATUS_DOT[it.statusCategory]}`}
                    style={{ background: "currentColor" }}
                  />
                  <span className={`font-mono text-[11px] ${issueTypeToken(it)}`}>{it.key}</span>
                  <span className="flex-1 truncate text-[12.5px] text-octo-sage" title={it.summary}>
                    {it.summary}
                  </span>
                  <span className="shrink-0 text-[12px] text-octo-mute">{it.statusName}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
    </ModalShell>
  );
}
