// Beside a halt on repo hooks the run began with off (#1822): what would run
// there now, with "Run with these", so the stage can go on when it is re-run.
// The note is read as the stage checks it, from what the run keeps off, so it
// approves exactly what the stage asks for (#2083). Config that can't be read
// gives no note: the halt's reason says what to fix.
import { useEffect, useState } from "react";
import { ipc, type RepoHooksNotice, type Run, type RunStage } from "../../lib/ipc";
import { repoHooksApproval, repoHooksApproves } from "../../lib/repoHooks";
import { stageFacts } from "../../lib/stageReport";
import { RepoHooksNote } from "../RepoHooksNote";

export function RepoHooksHalt({ run, stage, workspacePath }: { run: Run; stage: RunStage; workspacePath: string }) {
  const [notice, setNotice] = useState<RepoHooksNotice | null>(null);
  useEffect(() => {
    let alive = true;
    ipc.repoHooksHaltNotice(run.id, workspacePath)
      .then((n) => { if (alive) setNotice(n); })
      .catch(() => {});
    return () => { alive = false; };
  }, [workspacePath, run.id]);
  const approval = notice ? repoHooksApproval(notice) : "none";
  if (!notice?.projectId || approval === "none") return null;
  const { projectId } = notice;
  return (
    <div data-testid="repo-hooks-halt" className="mt-2 px-1">
      {approval === "approved" ? (
        <p role="status" className="octo-fade-in m-0 text-[12.5px] leading-snug text-octo-sage">
          You approved this repo's hooks. Re-run the stage to go on.
        </p>
      ) : (
        <RepoHooksNote
          notice={notice}
          facts={() => stageFacts(run, stage)}
          onApprove={async () => {
            await ipc.acknowledgeRepoHooks(projectId, repoHooksApproves(notice));
            setNotice({ ...notice, acknowledged: true, changedSinceAck: false });
          }}
        />
      )}
    </div>
  );
}
