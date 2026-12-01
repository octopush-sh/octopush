import { useState, useEffect } from "react";
import { Button } from "./controls/Button";
import { DIALOG_ACTIONS, DIALOG_SHEET, DIALOG_TITLE, FIELD, FIELD_LABEL } from "../lib/sheetStyles";
import { normalizeGlyph } from "../lib/monogram";
import { TintSwatches } from "./TintSwatches";
import type { TintName } from "../lib/types";

interface Props {
  /** Existing glyph, or null if using default first letter. */
  initialGlyph: string | null;
  /** Existing tint, or null when the item has none (its glyph is mute ink). */
  initialTint: TintName | null;
  /** The default glyph (first letter of the workspace name). */
  defaultGlyph: string;
  /**
   * Submit handler. Glyph is null when the input matches the default
   * (so we don't persist redundant customization).
   */
  onSubmit: (glyph: string | null, tint: TintName | null) => void;
  onCancel: () => void;
}

export function WorkspaceCustomizeMenu({
  initialGlyph,
  initialTint,
  defaultGlyph,
  onSubmit,
  onCancel,
}: Props) {
  const [glyph, setGlyph] = useState<string>(initialGlyph ?? defaultGlyph);
  // Starts from the item's own tint: an untinted item has no swatch pressed.
  const [tint, setTint] = useState<TintName | null>(initialTint);

  useEffect(() => {
    setGlyph(initialGlyph ?? defaultGlyph);
  }, [initialGlyph, defaultGlyph]);

  useEffect(() => {
    setTint(initialTint);
  }, [initialTint]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // The same normalization the rail and ⌘K render through, so what is saved
    // is exactly what shows (an unusable glyph such as ß saves as the default).
    const normalized = normalizeGlyph(glyph) ?? defaultGlyph;
    const glyphOut = normalized === defaultGlyph ? null : normalized;
    // What is picked is what is saved: brass on an untinted item is brass, a
    // real choice now that untinted is its own (mute) look; No tint saves
    // null, the way back to it (#1352).
    const tintOut = tint;
    onSubmit(glyphOut, tintOut);
  }

  return (
    <form
      onSubmit={handleSubmit}
      className={`${DIALOG_SHEET} w-[280px]`}
      aria-label="Customize workspace"
    >
      <h2 className={DIALOG_TITLE}>Customize</h2>

      <label htmlFor="glyph-input" className={`mt-4 ${FIELD_LABEL}`}>
        Glyph
      </label>
      <input
        id="glyph-input"
        value={glyph}
        onChange={(e) => setGlyph(e.target.value)}
        maxLength={2}
        className={`${FIELD} h-9 font-mono text-[16px]`}
      />

      <div className={`mt-3.5 ${FIELD_LABEL}`}>Tint</div>
      <TintSwatches value={tint} onChange={setTint} />

      <div className={DIALOG_ACTIONS}>
        <Button variant="quiet" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="ink" type="submit">
          Save
        </Button>
      </div>
    </form>
  );
}
