// The one-line repo hooks note with "Run with these" (#1596), on a Routine's
// row and a Readiness row: what the project's committed Claude Code config
// runs (each entry in the tooltip, and under the line once it is opened), or
// that it changed since approved. On a Routine whose last fire skipped on
// them (#1620), it says so.
import { useState } from "react";
import type { RepoHooksNotice } from "../lib/ipc";
import {
  REPO_HOOKS_CHANGED_LINE, RUN_WITH_THESE, repoHooksApproval, repoHooksIncompleteLine, repoHooksItems, repoHooksLine,
  repoHooksSkippedLine, runWithTheseTitle,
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
  const whole = [line, ...repoHooksItems(notice), repoHooksIncompleteLine(notice)].filter(Boolean).join("\n");
  const approve = () => {
    setBusy(true);
    onApprove()
      .catch(() => pushToast({ level: "error", title: "Couldn't approve this repo's hooks" }))
      .finally(() => setBusy(false));
  };
  return (
    <div data-tour={tour} data-testid="repo-hooks-note" className="octo-fade-in mt-0.5 flex min-w-0 items-start gap-2">
      <StatusLine
        text={whole}
        lines={2}
        summary
        tour={skipped ? skipTour : undefined}
        copy={warns ? () => statusReport(whole, facts()) : undefined}
        copyLabel="Copy this note"
        box="flex-1"
        className={`text-[12px] leading-[1.5] ${warns ? "text-octo-warning" : "text-octo-sage"}`}
      />
      <Button variant="quiet" size="sm" title={runWithTheseTitle(notice)} disabledReason={busy ? "Approving…" : null} onClick={approve} className="-my-[3px]">
        {RUN_WITH_THESE}
      </Button>
    </div>
  );
}
