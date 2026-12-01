import { useState } from "react";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TITLE, FIELD, FIELD_LABEL } from "../lib/sheetStyles";
import { TintSwatches } from "./TintSwatches";
import type { TintName } from "../lib/types";

interface Props {
  currentName: string;
  /** The project's stored tint, or null when it has none (its hexagon is
   *  mute ink, #1352): the menu starts from it, so saving a rename never
   *  gives an untinted project a tint. */
  currentTint: TintName | null;
  /** `tint` is null for No tint. */
  onCustomized: (name: string, tint: TintName | null) => void;
  onCancel: () => void;
}

export function ProjectCustomizeMenu({
  currentName,
  currentTint,
  onCustomized,
  onCancel,
}: Props) {
  const [name, setName] = useState(currentName);
  const [tint, setTint] = useState<TintName | null>(currentTint);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    onCustomized(name.trim(), tint);
  }

  return (
    <form
      onSubmit={handleSubmit}
      className={`${DIALOG_SHEET} w-[280px]`}
      aria-label="Customize project"
    >
      <h2 className={DIALOG_TITLE}>Customize</h2>

      <label htmlFor="name-input" className={`mt-4 ${FIELD_LABEL}`}>
        Name
      </label>
      <input
        id="name-input"
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        className={`${FIELD} h-8`}
        placeholder="Project name"
      />

      <div className={`mt-3.5 ${FIELD_LABEL}`}>Tint</div>
      <TintSwatches value={tint} onChange={setTint} />

      <div className={DIALOG_ACTIONS}>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="ink" type="submit" disabledReason={name.trim() ? null : "Give it a name"}>
          Save
        </Button>
      </div>
    </form>
  );
}
