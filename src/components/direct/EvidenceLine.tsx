import { Fragment } from "react";
import { evidenceItems } from "../../lib/evidence";
import type { StageEvidence } from "../../lib/ipc";

/** One line of what a stage ran (#1483): `ran tests ✓ 41s · build ✓ · lint —
 *  claimed, not run`, a claim its journal contradicts in rouge. The words are
 *  sans; only a time is data, in mono. Each item's tooltip names its command.
 *  Nothing when the stage ran no check and claimed none. */
export function EvidenceLine({
  evidence,
  stage,
  beside,
  tour,
  className = "",
}: {
  evidence: StageEvidence | null | undefined;
  /** Names the stage before "ran" where the surface doesn't. */
  stage?: string;
  /** The stages that were writing in the same worktree meanwhile (#1944). */
  beside?: string | null;
  tour?: string;
  className?: string;
}) {
  const items = evidenceItems(evidence);
  if (items.length === 0) return null;
  return (
    <div data-tour={tour} className={`octo-fade-in flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 ${className}`}>
      <span className="octo-label" title="Checks the stage ran, read from its own journal">
        {stage ? `${stage} ran` : "ran"}
      </span>
      {items.map((it, i) => (
        // The space is for a reader of the text: a flex row doesn't draw it.
        <Fragment key={it.key}>
          {" "}
          <span
            title={it.title}
            data-contradicted={it.contradicted || undefined}
            className={`text-[12px] ${it.contradicted ? "text-octo-rouge" : "text-octo-mute"}`}
          >
            {i > 0 && <span aria-hidden className="text-octo-mute">· </span>}
            {it.said}
            {it.time && (
              <>
                {" "}
                <span className="font-mono text-[11px]">{it.time}</span>
              </>
            )}
            {it.after && ` ${it.after}`}
          </span>
        </Fragment>
      ))}
      {beside && (
        <span
          className="text-[12px] text-octo-mute"
          title={`${beside} worked in the same worktree while these ran, so they may have checked that work half-done.`}
        >
          {" "}
          · side by side with {beside}
        </span>
      )}
    </div>
  );
}
