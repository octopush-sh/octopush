import { Shield } from "lucide-react";
import type { Run, RunDetail } from "../../lib/ipc";
import {
  FIRST_BUILD_ENDS_WITH,
  FIRST_BUILD_ENDS_WITH_TITLE,
  budgetClause,
  firstBuildOnItsOwn,
  proofTitle,
  sandboxClause,
} from "../../lib/firstBuild";

/** A First build's promise in the run header, compact (#1318, spec moment
 *  5b): how it ends, what it spent of its budget, and where it runs. The
 *  amount changes in place; the sandbox clause's title lists each check of
 *  the latest proof. Once the posture ended, the third clause reads
 *  `step by step`. */
export function FirstBuildStrip({ run, detail }: { run: Run; detail: RunDetail }) {
  const onItsOwn = firstBuildOnItsOwn(detail);
  const sandbox = sandboxClause(onItsOwn, detail.boundaryProof);
  return (
    <span
      data-tour="first-build-chip"
      className="octo-fade-in flex min-w-0 shrink items-center gap-1.5 truncate font-mono text-[11px] text-octo-mute"
    >
      <span className="truncate" title={FIRST_BUILD_ENDS_WITH_TITLE}>
        ends with {FIRST_BUILD_ENDS_WITH}
      </span>
      <span aria-hidden>·</span>
      <span className="octo-tabular shrink-0 text-octo-sage">{budgetClause(run.costUsd, run.budgetUsd)}</span>
      {sandbox && (
        <>
          <span aria-hidden>·</span>
          <span
            className="flex shrink-0 items-center gap-1"
            title={onItsOwn ? proofTitle(detail.boundaryProof) : "This build no longer runs on its own: every next stage waits for you."}
          >
            {onItsOwn && <Shield size={10} aria-hidden />}
            {sandbox}
          </span>
        </>
      )}
    </span>
  );
}
