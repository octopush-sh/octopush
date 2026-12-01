import { useState } from "react";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TITLE, FIELD, FIELD_LABEL } from "../lib/sheetStyles";

interface Props {
  title: string;
  label: string;
  initialValue: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

/** Minimal single-field rename modal — used for workspace rename (§5.2). */
export function RenameDialog({ title, label, initialValue, onSubmit, onCancel }: Props) {
  const [value, setValue] = useState(initialValue);
  const trimmed = value.trim();

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (trimmed) onSubmit(trimmed);
  }

  return (
    <form onSubmit={handleSubmit} className={`${DIALOG_SHEET} w-[360px]`} aria-label={title}>
      <h2 className={DIALOG_TITLE}>{title}</h2>
      <label htmlFor="rename-input" className={`mt-4 ${FIELD_LABEL}`}>
        {label}
      </label>
      <input
        id="rename-input"
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}
        className={`${FIELD} h-8`}
      />
      <div className={DIALOG_ACTIONS}>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="ink" type="submit" disabledReason={trimmed ? null : "Give it a name"}>
          Save
        </Button>
      </div>
    </form>
  );
}
