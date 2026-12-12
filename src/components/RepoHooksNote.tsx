// The one-line repo hooks note with "Run with these" (#1596), on a Routine's
// row and a Readiness row: what the project's committed Claude Code config
// runs (each entry in the tooltip), or that it changed since approved.
import { useState } from "react";
import type { RepoHooksNotice } from "../lib/ipc";
import {
  REPO_HOOKS_CHANGED_LINE, RUN_WITH_THESE, RUN_WITH_THESE_TITLE, repoHooksApproval, repoHooksItems, repoHooksLine,
} from "../lib/repoHooks";
import { Button } from "./controls/Button";
import { pushToast } from "./Toasts";

export function RepoHooksNote({
  notice,
  onApprove,
  tour,
}: {
  notice: RepoHooksNotice;
  onApprove: () => Promise<void>;
  tour?: string;
}) {
  const [busy, setBusy] = useState(false);
  const changed = repoHooksApproval(notice) === "changed";
  const approve = () => {
    setBusy(true);
    onApprove()
      .catch(() => pushToast({ level: "error", title: "Couldn't approve this repo's hooks" }))
      .finally(() => setBusy(false));
  };
  return (
    <div data-tour={tour} data-testid="repo-hooks-note" className="octo-fade-in mt-0.5 flex min-w-0 items-center gap-2">
      <p
        title={repoHooksItems(notice).join("\n")}
        className={`m-0 min-w-0 flex-1 truncate text-[12px] leading-[1.5] ${changed ? "text-octo-warning" : "text-octo-sage"}`}
      >
        {changed ? REPO_HOOKS_CHANGED_LINE : repoHooksLine(notice, false)}
      </p>
      <Button variant="quiet" size="sm" title={RUN_WITH_THESE_TITLE} disabledReason={busy ? "Approving…" : null} onClick={approve}>
        {RUN_WITH_THESE}
      </Button>
    </div>
  );
}
