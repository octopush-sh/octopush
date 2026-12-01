import { useEffect } from "react";
import { Plus } from "lucide-react";
import { useRunsStore } from "../stores/runsStore";
import { runStatusMeta, aggregateSavings } from "../lib/runStatus";
import { formatUsd } from "../lib/cost";
import { CompanionCurrentRun } from "./CompanionCurrentRun";
import { COMPANION_ICON_BTN, ROW_BUTTON, ROW_CURRENT, SECTION_HEAD, SECTION_META, SECTION_SPACE, SECTION_TITLE } from "../lib/companionStyles";

interface Props { workspaceId: string; }

export function CompanionRuns({ workspaceId }: Props) {
  const loadRuns = useRunsStore((s) => s.loadRuns);
  const runs = useRunsStore((s) => s.getRuns(workspaceId));
  const loaded = useRunsStore((s) => !!s.loadedByWs[workspaceId]);
  const viewedId = useRunsStore((s) => s.getViewedRunId(workspaceId));
  const selectRun = useRunsStore((s) => s.selectRun);

  useEffect(() => { void loadRuns(workspaceId); }, [workspaceId, loadRuns]);

  // Ledger: total saved across runs with a baseline; n counts only the runs
  // that actually came in under baseline (shared with the Direct overview).
  const totals = aggregateSavings(runs);
  // Below half a cent the line would render "saved $0.00" — say nothing instead.
  const showLedger = totals.saved >= 0.005;

  // Atelier, refined (#1352, spec §3.5): the Runs section on the Companion's
  // one grammar — a sans title with the count at its right, rows as quiet
  // full-width buttons, the viewed run the list's raised card. The current
  // run's summary is its own section under it.
  return (
    <div className="flex flex-col">
      <section data-testid="companion-runs" className={SECTION_SPACE}>
        <div className={SECTION_HEAD}>
          <h3 className={SECTION_TITLE}>Runs</h3>
          {runs.length > 0 && <span className={SECTION_META}>{runs.length}</span>}
          <button
            type="button"
            aria-label="Begin a new run"
            title="Begin a new run"
            onClick={() => selectRun(workspaceId, null)}
            className={`${COMPANION_ICON_BTN} ${runs.length > 0 ? "" : "ml-auto"}`}
          >
            <Plus size={13} aria-hidden />
          </button>
        </div>
        <div className="flex flex-col gap-px px-3.5">
          {/* Empty state only once the first load has resolved — otherwise
              the panel flashes "No runs yet" while runs are still on their
              way. Cached runs render immediately and refresh silently
              (stale-while-revalidate). */}
          {loaded && runs.length === 0 && (
            <div className="flex min-h-[26px] items-center text-[12.5px] text-octo-mute">No runs yet — direct your first.</div>
          )}
          {runs.map((r) => {
            const meta = runStatusMeta(r.status);
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => selectRun(workspaceId, r.id)}
                aria-current={r.id === viewedId ? "true" : undefined}
                className={`octo-rise-in flex flex-col gap-0.5 py-1.5 ${ROW_BUTTON} ${
                  r.id === viewedId
                    ? ROW_CURRENT
                    : "opacity-45 hover:opacity-85 focus-visible:opacity-85"
                }`}
              >
                <div className="truncate text-[12.5px] text-octo-ivory">{r.task || "(untitled run)"}</div>
                <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-octo-sage">
              {/* Fixed glyph slot (S1) — the one and only status glyph on the row. */}
              <span className={`w-2 shrink-0 text-center ${meta.className}`}>{meta.glyph}</span>
              <span className={meta.className}>{meta.word}</span>
                  <span className="octo-tabular">· {formatUsd(r.costUsd)}</span>
                  {r.linkedIssueKey && <span>· {r.linkedIssueKey}</span>}
                </div>
              </button>
            );
          })}
          {showLedger && (
            <div className="octo-rise-in flex min-h-[26px] items-center text-[12.5px] text-octo-mute">
              <span>
                Saved <span className="octo-tabular font-mono text-[11.5px] text-octo-verdigris">{formatUsd(totals.saved)}</span>{" "}
                across {totals.n} run{totals.n === 1 ? "" : "s"}.
              </span>
            </div>
          )}
        </div>
      </section>
      <CompanionCurrentRun workspaceId={workspaceId} />
    </div>
  );
}
