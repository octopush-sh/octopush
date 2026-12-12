import { useState } from "react";
import type { PrerequisiteCondition } from "../lib/ipc";
import type { Workspace } from "../lib/types";
import { usePrerequisitesStore } from "../stores/prerequisitesStore";
import { Switch } from "./settings/shared";
import { Listbox } from "./controls/Listbox";
import { SegmentedControl, type SegmentedOption } from "./controls/SegmentedControl";
import { Button } from "./controls/Button";
import { Reveal } from "./primitives/Reveal";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE, FIELD_LABEL } from "../lib/sheetStyles";

interface Props {
  /** The mission that will wait. */
  workspace: Workspace;
  /** The other active missions of its project, the ones it can wait on. */
  candidates: Workspace[];
  onClose: () => void;
}

const CONDITIONS: SegmentedOption<PrerequisiteCondition>[] = [
  { value: "run_finished", label: "Run passes last gate", title: "Its run passes the last gate" },
  { value: "pr_merged", label: "Pull request merges", title: "Its pull request merges" },
];
const EYEBROW = FIELD_LABEL;

/** "Start after…" (#960): make a mission wait on another of its project. When
 *  the condition holds, the run is staged in Direct for Begin the run, or
 *  begun on its own with auto-start (off by default). */
export function StartsAfterDialog({ workspace, candidates, onClose }: Props) {
  const existing = usePrerequisitesStore((s) => s.byWs[workspace.id]);
  const kept = existing && candidates.some((c) => c.id === existing.afterWorkspaceId);
  const [after, setAfter] = useState(kept ? existing.afterWorkspaceId : candidates[0]?.id ?? "");
  const [condition, setCondition] = useState<PrerequisiteCondition>(existing?.afterCondition ?? "run_finished");
  const [branchFrom, setBranchFrom] = useState(existing?.branchFromPrerequisite ?? false);
  const [autoStart, setAutoStart] = useState(existing?.autoStart ?? false);
  const [saving, setSaving] = useState(false);
  const store = usePrerequisitesStore.getState;
  const afterName = candidates.find((c) => c.id === after)?.name ?? "the mission";

  // Starting from its branch is only offered for "Run passes last gate";
  // switching away turns it off.
  const chooseCondition = (next: PrerequisiteCondition) => {
    setCondition(next);
    if (next !== "run_finished") setBranchFrom(false);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!after || saving) return;
    setSaving(true);
    const ok = await store().save(
      workspace.projectId, workspace.id, after, condition, branchFrom && condition === "run_finished", autoStart,
    );
    setSaving(false);
    if (ok) onClose();
  };

  // A refused clear keeps the link, so the dialog stays open on it.
  const stopWaiting = async () => {
    if (saving) return;
    setSaving(true);
    const ok = await store().clear(workspace.id);
    setSaving(false);
    if (ok) onClose();
  };

  return (
    <form
      onSubmit={submit}
      data-tour="starts-after-dialog"
      aria-label={`Start ${workspace.name} after another mission`}
      className={`${DIALOG_SHEET} w-[400px]`}
    >
      <h2 className={DIALOG_TITLE}>Start after</h2>
      {candidates.length === 0 ? (
        <p className={DIALOG_TEXT}>This project has no other mission to wait on.</p>
      ) : (
        <>
          <span className={`mt-4 ${EYEBROW}`}>Mission</span>
          <div>
            <Listbox
              value={after}
              options={candidates.map((c) => ({ value: c.id, label: c.name }))}
              onChange={setAfter}
              ariaLabel="Mission"
              className="w-full"
            />
          </div>
          <span className={`mt-3.5 ${EYEBROW}`}>When</span>
          <div>
            <SegmentedControl options={CONDITIONS} value={condition} onChange={chooseCondition} ariaLabel="When" fill />
          </div>
          <Reveal open={condition === "run_finished"}>
            <div className="mt-4 flex items-start gap-3" data-tour="starts-after-branch-from">
              <span className="flex flex-1 flex-col text-[13px] font-medium text-octo-ivory">
                Start from its branch
                <span className="mt-0.5 text-[12px] font-normal text-octo-sage">
                  Fast-forwards to {afterName}'s branch when this mission is clean and has no commits of its own.
                </span>
              </span>
              <Switch checked={branchFrom} onChange={setBranchFrom} ariaLabel="Start from its branch" testId="starts-after-branch-from" />
            </div>
          </Reveal>
          <div className="mt-4 flex items-start gap-3" data-tour="starts-after-auto-start">
            <span className="flex flex-1 flex-col text-[13px] font-medium text-octo-ivory">
              Start the run on its own
              <span className="mt-0.5 text-[12px] font-normal text-octo-sage">Off: its brief and crew wait in Direct for Begin the run.</span>
            </span>
            <Switch checked={autoStart} onChange={setAutoStart} ariaLabel="Start the run on its own" testId="starts-after-auto-start" />
          </div>
        </>
      )}
      <div className={DIALOG_ACTIONS}>
        {existing && (
          <Button variant="quiet" onClick={() => void stopWaiting()} disabled={saving} className="mr-auto -ml-2.5">
            Stop waiting
          </Button>
        )}
        <Button variant="quiet" onClick={onClose}>
          Cancel
        </Button>
        {candidates.length > 0 && (
          <Button variant="ink" type="submit" disabled={!after || saving}>
            Wait for it
          </Button>
        )}
      </div>
    </form>
  );
}
