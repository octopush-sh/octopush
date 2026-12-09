import { FileCheck } from "lucide-react";
import type { RunStage } from "../lib/ipc";
import { useRunsStore } from "../stores/runsStore";
import { runStatusMeta } from "../lib/runStatus";
import { stageTitle, fmtTokens } from "../lib/stageMeta";
import { StageDots } from "./direct/StageDots";
import { ClaudePlanLine } from "./ClaudePlanLine";
import { runsClaudeCli } from "../lib/claudePlan";
import { formatUsd } from "../lib/cost";
import { SECTION_HEAD, SECTION_SPACE, SECTION_TITLE } from "../lib/companionStyles";
import { Button } from "./controls/Button";
import { canExportProvenance, exportRunProvenance } from "../lib/provenance";

interface Props {
  workspaceId: string;
}

/** The active stage to spotlight: whatever needs attention, else the latest
 *  finished, else the first. */
function activeStage(stages: RunStage[]): RunStage | null {
  return (
    stages.find((s) => s.status === "running" || s.status === "awaiting_checkpoint" || s.status === "failed") ??
    [...stages].reverse().find((s) => s.status === "done") ??
    stages[0] ??
    null
  );
}

/**
 * A compact current-run summary in the Direct Companion — the piece the sidebar
 * was missing versus Talk/Run/Review. It complements (doesn't duplicate) the
 * canvas: a glanceable stage-progress strip, which stage is current, and the
 * run's cost/tokens — no live-activity stream (that's the canvas RunFlow's job).
 */
export function CompanionCurrentRun({ workspaceId }: Props) {
  const viewedId = useRunsStore((s) => s.getViewedRunId(workspaceId));
  const detail = useRunsStore((s) => (viewedId ? s.getDetail(viewedId) : undefined));

  const run = detail?.run;
  if (!run || !detail) return null;
  const stages = detail.stages;
  const stage = activeStage(stages);
  const meta = runStatusMeta(run.status);
  const tokIn = stages.reduce((a, s) => a + s.inputTokens, 0);
  const tokOut = stages.reduce((a, s) => a + s.outputTokens, 0);

  return (
    <section data-testid="companion-current-run" className={`octo-fade-in ${SECTION_SPACE}`}>
      <div className={SECTION_HEAD}>
        <h3 className={SECTION_TITLE}>Current run</h3>
        {/* The run's status at the title's right, in its own colour: running
            is verdigris, a pause that needs you brass. */}
        <span className={`ml-auto shrink-0 font-mono text-[10.5px] ${meta.className}`} title={meta.word}>
          {meta.glyph} {meta.word}
        </span>
      </div>

      <div className="px-3.5">
        {/* Glanceable stage progress — the universal micro-track. */}
        <div className="flex min-h-[26px] items-center gap-2">
          <StageDots stages={stages.map((s) => ({ status: s.status, checkpoint: s.checkpoint, error: s.error, title: stageTitle(s) }))} />
          {/* Which stage is current — a fixed-height truncating slot (S1),
              rendered unconditionally so pre-hydration layout never shifts;
              the canvas RunFlow owns the live activity stream, this is a
              static label. */}
          <span data-testid="current-run-stage" className="h-[18px] min-w-0 flex-1 truncate text-[12.5px] leading-[18px] text-octo-ivory">
            {stage ? stageTitle(stage) : ""}
          </span>
        </div>

        <div className="flex min-h-[26px] items-center gap-2 font-mono text-[11.5px] text-octo-mute">
          <span className="octo-tabular text-octo-ivory">{formatUsd(run.costUsd)}</span>
          {(tokIn > 0 || tokOut > 0) && (
            <span className="octo-tabular text-[10.5px]" title="input / output tokens">↑{fmtTokens(tokIn)} ↓{fmtTokens(tokOut)}</span>
          )}
        </div>

        {/* The Claude plan's headroom, when this run has Claude Code stages. */}
        {runsClaudeCli(stages) && <ClaudePlanLine reloadKey={run.costUsd} />}

        {/* A settled run whose stages made commits: its provenance as an
            in-toto statement, saved where the user chooses (#1425). */}
        {canExportProvenance(detail) && (
          <div className="octo-fade-in flex min-h-[30px] items-center">
            <Button
              variant="quiet"
              size="sm"
              icon={FileCheck}
              tour="companion-export-provenance"
              title="Save this run's provenance as an in-toto statement: the commits its stages made, with its crew, models, gates, decisions and costs. No prompts, code or file contents."
              onClick={() => void exportRunProvenance(run.id)}
              className="-ml-2"
            >
              Export provenance
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
