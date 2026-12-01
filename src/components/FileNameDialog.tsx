import { useState } from "react";
import { ModalShell } from "./ModalShell";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TITLE, FIELD } from "../lib/sheetStyles";

interface Props {
  /** Dialog heading, e.g. "New file" / "Rename". */
  title: string;
  /** Accessible label for the name input, e.g. "File name". */
  label: string;
  /** Pre-filled value (rename starts from the current name). */
  initial?: string;
  /** Confirm chip text, e.g. "Create" / "Rename". */
  confirmLabel: string;
  /** Called with the trimmed, validated name. The caller closes the dialog. */
  onSubmit: (name: string) => void;
  onClose: () => void;
  /** Override the default file-name validation (branch names allow slashes,
   *  stash messages allow anything). Return an error string or null. */
  validate?: (name: string) => string | null;
}

function validateName(name: string): string | null {
  if (name === "") return "Name is required.";
  if (name.includes("/") || name.includes("\\")) return "Name cannot contain slashes.";
  if (name === "." || name === "..") return `"${name}" is not a valid name.`;
  return null;
}

/**
 * Small prompt for capturing a single file or folder name — shared by the
 * tree's New file / New folder / Rename flows. Validation is inline (rouge,
 * rises in) and blocks submit; the backend re-validates regardless.
 */
export function FileNameDialog({
  title,
  label,
  initial = "",
  confirmLabel,
  onSubmit,
  onClose,
  validate = validateName,
}: Props) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const name = value.trim();
    const problem = validate(name);
    if (problem) {
      setError(problem);
      return;
    }
    onSubmit(name);
  };

  return (
    <ModalShell onClose={onClose} ariaLabel={title} panelClassName="w-full max-w-[360px]">
      <div className={DIALOG_SHEET}>
        <h2 className={DIALOG_TITLE}>{title}</h2>
        <input
          type="text"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
          onFocus={(e) => e.currentTarget.select()}
          aria-label={label}
          autoFocus
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          className={`${FIELD} mt-4 h-8 font-mono text-[12.5px]`}
        />
        {error && (
          <p role="alert" className="octo-rise-in mt-2 text-[12px] text-octo-rouge">
            {error}
          </p>
        )}

        <div className={DIALOG_ACTIONS}>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="ink" onClick={submit}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
