import { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { Run, RunStage } from "../lib/ipc";
import { savingsVsBaseline } from "../lib/runStatus";
import { labelForRole, fmtTokens } from "../lib/stageMeta";
import { Reveal } from "./primitives/Reveal";
import { ranOnNote, ranOnTitle } from "../lib/modelLabel";
import { OctoMark } from "./icons/OctoMark";
import { keptPhrase } from "../lib/firstBuild";
import {
  budgetUnenforceableNote,
  formatUsd,
  stageUnpriced,
  stageUnpricedTitle,
  unpricedTierTitle,
  unpricedTitle,
  USAGE_UNREPORTED_TITLE,
  usageUnreportedNote,
  usageUnreportedTitle,
} from "../lib/cost";

interface Props {
  run: Run;
  stages: RunStage[];
  /** A run of the First build crew (#1318, B4): it completes only when the
   *  user keeps it, and its moment says so (`Kept. … untouched.`), with a
   *  baseline or without one. */
  kept?: boolean;
}

/** The ledger strip — Direct's cost surface, savings-first (the differentiator
 *  leads). A single calm line, no progress bar: the printed "N% under
 *  all-premium" is the one encoding of that fact. Click to unfold the per-stage
 *  breakdown. On run completion, a one-shot brass sweep + serif phrase.
 *
 *  Atelier, refined (#1352 PR 8, spec §4.4): a mono line on the canvas's
 *  ground between the focus card and the decision card, no band of its own;
 *  the budget reads "at most", the launcher's own word for it. */
export function RunLedger({ run, stages, kept = false }: Props) {
  const { saved, pct } = savingsVsBaseline(run.costUsd, run.baselineUsd);
  const tokIn = stages.reduce((a, s) => a + s.inputTokens, 0);
  const tokOut = stages.reduce((a, s) => a + s.outputTokens, 0);
  const [expanded, setExpanded] = useState(false);
  const [moment, setMoment] = useState(false);
  const prevStatus = useRef(run.status);

  useEffect(() => {
    setMoment(false);
    setExpanded(false);
    prevStatus.current = run.status;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.id]);

  useEffect(() => {
    if (prevStatus.current !== "completed" && run.status === "completed" && (kept || run.baselineUsd > 0)) {
      setMoment(true);
    }
    prevStatus.current = run.status;
  }, [run.status, run.baselineUsd, kept]);

  const billed = stages.filter(
    (s) => s.costUsd > 0 || s.usageUnreported || (stageUnpriced(s) && s.inputTokens + s.outputTokens > 0),
  );
  // Spend the budget cannot see: an unpriced model or Codex service tier, or
  // a stage whose CLI stopped before it reported usage.
  const unpriced = stages.filter((s) => stageUnpriced(s) || s.usageUnreported);
  const unpricedModels = [...new Set(stages.filter((s) => s.unpricedModel).map((s) => s.ranModel ?? s.agentModel))];
  const unpricedTiers = [...new Set(stages.flatMap((s) => (s.unpricedTier && !s.unpricedModel ? [s.unpricedTier] : [])))];
  const unreported = stages.filter((s) => s.usageUnreported).length;
  const unenforceableTitle = [
    "The budget pauses the run on billed cost; unpriced stages bill $0, so it cannot stop their spend.",
    unpricedModels.length > 0 ? unpricedTitle(unpricedModels) : "",
    ...unpricedTiers.map(unpricedTierTitle),
    unreported > 0 ? usageUnreportedTitle(unreported) : "",
  ].filter(Boolean).join(" ");

  return (
    <div className="pt-1.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((e) => !e)}
        data-tour="direct-ledger-strip"
        title={expanded ? "Fold the per-stage costs" : "Unfold the per-stage costs"}
        className="group flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-control px-1 py-1 text-left font-mono text-[10.5px] [&>*]:whitespace-nowrap transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
      >
        <span className="text-octo-mute">saved</span>
        {run.baselineUsd > 0 ? (
          <>
            <span className="octo-tabular text-octo-verdigris">{formatUsd(saved)}</span>
            <span className="octo-tabular text-octo-mute">· {pct}% under all-premium</span>
          </>
        ) : (
          <span className="text-octo-mute">baseline unavailable</span>
        )}
        <span className="ml-auto text-octo-mute">spent</span>
        <span className="octo-tabular text-octo-ivory">{formatUsd(run.costUsd)}</span>
        {unreported > 0 && (
          <span
            className="octo-tabular text-octo-mute"
            title={usageUnreportedTitle(unreported)}
            data-testid="ledger-usage-unreported"
            data-tour="direct-ledger-usage-unreported"
          >
            · {usageUnreportedNote(unreported)}
          </span>
        )}
        {run.budgetUsd != null && (
          <span
            className={`octo-tabular ${
              run.costUsd >= run.budgetUsd ? "text-octo-rouge" : "text-octo-mute"
            }`}
          >
            · at most {formatUsd(run.budgetUsd)}
          </span>
        )}
        {run.budgetUsd != null && unpriced.length > 0 && (
          <span
            className="octo-tabular text-octo-rouge"
            title={unenforceableTitle}
            data-testid="ledger-budget-unenforceable"
          >
            · {budgetUnenforceableNote(unpriced.length)}
          </span>
        )}
        {(tokIn > 0 || tokOut > 0) && (
          <span className="octo-tabular text-octo-mute" title="input / output tokens">
            · ↑{fmtTokens(tokIn)} ↓{fmtTokens(tokOut)}
          </span>
        )}
        <ChevronRight
          size={12}
          aria-hidden
          className={`shrink-0 text-octo-mute transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover:text-octo-ivory ${expanded ? "rotate-90" : ""}`}
        />
      </button>
      <Reveal open={expanded}>
        <div className="flex flex-wrap gap-x-5 gap-y-1 px-1 py-1.5 font-mono text-[10.5px] text-octo-mute">
          {billed.map((s) => (
            <span key={s.id}>
              {labelForRole(s.role)}{" "}
              {s.usageUnreported && s.costUsd === 0 ? (
                <span className="text-octo-mute" title={USAGE_UNREPORTED_TITLE} data-tour="direct-ledger-usage-unreported-stage">
                  usage not reported
                </span>
              ) : stageUnpriced(s) && s.costUsd === 0 ? (
                <span className="text-octo-mute" title={stageUnpricedTitle(s)}>unpriced</span>
              ) : (
                <span className="octo-tabular text-octo-sage">{formatUsd(s.costUsd)}</span>
              )}
              {s.usageUnreported && s.costUsd > 0 && (
                <span className="text-octo-mute" title={USAGE_UNREPORTED_TITLE} data-tour="direct-ledger-usage-unreported-stage">
                  {" "}+ usage not reported
                </span>
              )}
              {s.ranModel && (
                <span className="text-octo-warning" title={ranOnTitle(s.agentModel, s.ranModel)}>
                  {" "}· {ranOnNote(s.ranModel)}
                </span>
              )}
              {(s.inputTokens > 0 || s.outputTokens > 0) && (
                <span className="octo-tabular text-octo-mute"> · ↑{fmtTokens(s.inputTokens)} ↓{fmtTokens(s.outputTokens)}</span>
              )}
            </span>
          ))}
          {billed.length === 0 && <span>no billed stages yet</span>}
        </div>
      </Reveal>
      <Reveal open={moment}>
        <div className="px-1 pb-1 pt-2">
          <div className="octo-sweep mb-2 h-px bg-octo-brass" />
          <div className="flex items-center gap-2.5">
            {/* Mount only when the moment opens — Reveal keeps closed content
                mounted, and the one-shot rise/halo would otherwise play
                invisibly at first render. */}
            {moment && (
              <OctoMark size={20} state="pushed" className="[--octo-eye:var(--color-octo-bg)]" />
            )}
            {kept ? (
              <div className="min-w-0" data-tour="first-build-kept">
                <p className="octo-tabular m-0 font-serif text-sm text-octo-ivory">{keptPhrase(run)}</p>
                <p className="octo-tabular m-0 font-mono text-[11px] text-octo-mute">
                  {run.baselineUsd > 0 ? (
                    <>
                      saved <span className="text-octo-verdigris">{formatUsd(saved)}</span> · {pct}% under all-premium
                    </>
                  ) : (
                    "baseline unavailable"
                  )}
                </p>
              </div>
            ) : (
              <p className="m-0 font-serif text-sm text-octo-ivory">
                This run saved <span className="octo-tabular text-octo-verdigris">{formatUsd(saved)}</span> against the all-premium baseline.
              </p>
            )}
          </div>
        </div>
      </Reveal>
    </div>
  );
}
