import { useEffect, useState } from "react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TEXT, DIALOG_TITLE, FIELD, FIELD_LABEL } from "../lib/sheetStyles";

interface Props {
  title: string;
  body: string;
  /** What else it does, a line each under the body. */
  details?: string[];
  /** Why it can't be confirmed yet: what it does is still being read. */
  notYet?: string | null;
  destructiveLabel: string;
  cancelLabel?: string;
  /** Optional third action rendered between Cancel and the confirm,
   *  styled like Cancel. Escape still maps to onCancel only. */
  secondaryLabel?: string;
  onSecondary?: () => void;
  requireInput?: string;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  body,
  details = [],
  notYet = null,
  destructiveLabel,
  cancelLabel = "Cancel",
  secondaryLabel,
  onSecondary,
  requireInput,
  onConfirm,
  onCancel,
}: Props) {
  const [inputValue, setInputValue] = useState("");
  const off = requireInput && inputValue !== requireInput ? `Type "${requireInput}" first` : notYet;
  const isConfirmDisabled = off !== null;

  // Enter → confirm (Escape → cancel is handled by ModalShell).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !isConfirmDisabled) {
        e.preventDefault();
        void onConfirm();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onConfirm, isConfirmDisabled]);

  return (
    <ModalShell
      onClose={onCancel}
      closeOnBackdrop={false}
      ariaLabel={title}
      panelClassName="w-full max-w-[420px]"
    >
      <div className={`${DIALOG_SHEET} w-full`}>
        <h2 className={DIALOG_TITLE}>{title}</h2>

        <p className={DIALOG_TEXT}>{body}</p>
        {details.map((line) => (
          <p key={line} className={`${DIALOG_TEXT} octo-fade-in`}>
            {line}
          </p>
        ))}

        {requireInput && (
          <div className="mt-4">
            <label className={FIELD_LABEL}>Type &quot;{requireInput}&quot; to confirm</label>
            <input
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder="Type here to confirm"
              aria-label={`Type "${requireInput}" to confirm`}
              autoFocus
              className={`${FIELD} h-8 font-mono text-[12px]`}
            />
          </div>
        )}

        {/* The confirm is the dialog's one primary, cast ink like every
            everyday primary (spec §3.8). What it destroys is said in its
            label and the sentence above, never in a colour alone. */}
        <div className={DIALOG_ACTIONS}>
          <Button variant="quiet" onClick={onCancel}>
            {cancelLabel}
          </Button>
          {secondaryLabel && onSecondary && (
            <Button variant="ghost" onClick={onSecondary}>
              {secondaryLabel}
            </Button>
          )}
          <Button
            variant="ink"
            onClick={() => void onConfirm()}
            disabledReason={off}
          >
            {destructiveLabel}
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
