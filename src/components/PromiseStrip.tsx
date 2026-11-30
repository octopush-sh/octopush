import { Shield } from "lucide-react";
import type { Run, RunDetail } from "../lib/ipc";
import {
  FIRST_BUILD_ENDS_WITH,
  FIRST_BUILD_ENDS_WITH_TITLE,
  budgetClause,
  firstBuildOnItsOwn,
  proofTitle,
  sandboxClause,
} from "../lib/firstBuild";

/** The promise while the crew works (spec moment 5b): one compact line in
 *  the run header. */
export interface LiveStripProps {
  mode: "live";
  run: Run;
  detail: RunDetail;
}

/**
 * The First build's promise while the crew works (#1318, B3; spec moment
 * 5b). The promise is made on the Welcome desk (`GenesisPrompt`'s facts,
 * #1341), kept here in the run header, its amount changing in place, and
 * comes back as the result card's receipt (`ResultCard`'s rows,
 * `lib/promise.ts` `firstBuildRanIn`).
 */
export function PromiseStrip(props: LiveStripProps) {
  return <LivePromise run={props.run} detail={props.detail} />;
}

/** The run header's compact promise (spec moment 5b; was the B2 chip): how
 *  it ends, what it spent of its budget, and where it runs. The amount
 *  changes in place; the sandbox clause's title lists each check of the
 *  latest proof. Once the posture ended the third clause reads `step by
 *  step`. */
function LivePromise({ run, detail }: { run: Run; detail: RunDetail }) {
  const onItsOwn = firstBuildOnItsOwn(detail);
  const sandbox = sandboxClause(onItsOwn, detail.boundaryProof);
  const ends = detail.endsWith || FIRST_BUILD_ENDS_WITH;
  return (
    <span
      data-tour="first-build-chip"
      className="octo-fade-in flex min-w-0 shrink items-center gap-1.5 truncate font-mono text-[11px] text-octo-mute"
    >
      <span className="truncate" title={detail.endsWith ? ends : FIRST_BUILD_ENDS_WITH_TITLE}>
        ends with {ends}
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
