// The one-line repo hooks note with "Run with these" (#1596), on a Routine's
// row, a Readiness row and beside a halt: what the project's committed Claude
// Code config runs (each entry in the tooltip, and in a mono row of its own
// under the line once it is opened), or that it changed since approved. On a
// Routine whose last fire skipped on them (#1620), it says so. What the user's
// own Claude Code settings turn off is listed apart: "Run with these" doesn't
// approve it (#1822).
import { useState } from "react";
import type { RepoHooksNotice } from "../lib/ipc";
import {
  REPO_HOOKS_CHANGED_LINE, REPO_HOOKS_OFF_ROWS_LINE, RUN_WITH_THESE, repoHooksApproval, repoHooksCutLine, repoHooksIncompleteLine, repoHooksItems,
  repoHooksLine, repoHooksOffItems, repoHooksOffRows, repoHooksRows, repoHooksSkippedLine, runWithTheseTitle, type RepoHooksRow,
} from "../lib/repoHooks";
import { statusReport, type ReportFact } from "../lib/statusReport";
import { Button } from "./controls/Button";
import { StatusLine } from "./StatusLine";
import { pushToast } from "./Toasts";

export function RepoHooksNote({
  notice,
  onApprove,
  facts,
  tour,
  skipped = false,
  skipTour,
}: {
  notice: RepoHooksNotice;
  onApprove: () => Promise<void>;
  /** What the note is about, for its Copy (on a change or a skip). */
  facts: () => ReportFact[];
  tour?: string;
  /** The Routine's last fire skipped on these hooks. */
  skipped?: boolean;
  /** The skipped line's `data-tour` id. */
  skipTour?: string;
}) {
  const [busy, setBusy] = useState(false);
  const changed = repoHooksApproval(notice) === "changed";
  const warns = changed || skipped;
  const line = skipped ? repoHooksSkippedLine(notice) : changed ? REPO_HOOKS_CHANGED_LINE : repoHooksLine(notice, false);
  const off = repoHooksOffItems(notice);
  const whole = [line, ...repoHooksItems(notice), ...(off.length > 0 ? [REPO_HOOKS_OFF_ROWS_LINE, ...off] : []), repoHooksIncompleteLine(notice)]
    .filter(Boolean)
    .join("\n");
  const opened = (
    <>
      <span className="block">{line}</span>
      <Rows rows={repoHooksRows(notice)} />
      {off.length > 0 && <span className="block">{REPO_HOOKS_OFF_ROWS_LINE}</span>}
      <Rows rows={repoHooksOffRows(notice)} />
      {repoHooksIncompleteLine(notice) && <span className="block">{repoHooksIncompleteLine(notice)}</span>}
    </>
  );
  const approve = () => {
    setBusy(true);
    onApprove()
      .catch(() => pushToast({ level: "error", title: "Couldn't approve this repo's hooks" }))
      .finally(() => setBusy(false));
  };
  return (
    <div data-tour={tour} data-testid="repo-hooks-note" className="octo-fade-in mt-0.5 flex min-w-0 items-start gap-2">
      <div className="min-w-0 flex-1">
        <StatusLine
          text={whole}
          render={(shown) => (shown === whole ? opened : shown)}
          lines={2}
          summary
          tour={skipped ? skipTour : undefined}
          copy={warns ? () => statusReport(whole, facts()) : undefined}
          copyLabel="Copy this note"
          className={`text-[12px] leading-[1.5] ${warns ? "text-octo-warning" : "text-octo-sage"}`}
        />
        {repoHooksCutLine(notice) && (
          <p data-testid="repo-hooks-cut" className="m-0 mt-0.5 break-words text-[12px] leading-[1.5] text-octo-warning">
            {repoHooksCutLine(notice)}
          </p>
        )}
      </div>
      <Button variant="quiet" size="sm" title={runWithTheseTitle(notice)} disabledReason={busy ? "Approving…" : null} onClick={approve} className="-my-[3px]">
        {RUN_WITH_THESE}
      </Button>
    </div>
  );
}

/** The opened note's rows: data, so in mono, and a server's field stays under
 *  it when it wraps. Each on its one line, as the tooltip and Copy have it. */
function Rows({ rows }: { rows: RepoHooksRow[] }) {
  return rows.map((r, i) => (
    <span key={i} className={`block font-mono text-[11px] leading-[1.6] text-octo-mute ${r.field ? "pl-4" : ""}`}>
      {r.line}
    </span>
  ));
}
