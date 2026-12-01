import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE } from "../lib/sheetStyles";

interface Props {
  ticketKey: string;
  workspaceName: string;
  onContinue: () => void;
  onCancel: () => void;
}

export function ExistingWorkspaceAlertModal({
  ticketKey,
  workspaceName,
  onContinue,
  onCancel,
}: Props) {
  return (
    <ModalShell onClose={onCancel} closeOnBackdrop={false} ariaLabel="Workspace already linked">
      <div className={`${DIALOG_SHEET} w-[420px]`}>
        <h2 className={DIALOG_TITLE}>Workspace already linked</h2>
        <p className={DIALOG_TEXT}>
          A workspace is already linked to <span className="font-mono text-[12px] text-octo-ivory">{ticketKey}</span>:{" "}
          <span className="text-octo-ivory">&quot;{workspaceName}&quot;</span>. Continue creating another, or cancel?
        </p>

        <div className={DIALOG_ACTIONS}>
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="ink" onClick={onContinue}>
            Continue
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
