import { useState, useEffect } from "react";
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
      className="w-[260px] rounded-xl border border-octo-hairline bg-octo-panel p-4 shadow-xl"
      aria-label="Customize workspace"
    >
      <div className="font-mono text-[9px] uppercase tracking-[0.3em] text-octo-brass">
        Customize
      </div>

      <label htmlFor="glyph-input" className="mt-3 block font-mono text-[8px] uppercase tracking-[0.25em] text-octo-mute">
        Glyph
      </label>
      <input
        id="glyph-input"
        value={glyph}
        onChange={(e) => setGlyph(e.target.value)}
        maxLength={2}
        className="mt-1 w-full rounded-md border border-octo-border-strong bg-octo-onyx px-3 py-2 font-serif text-[18px] text-octo-ivory outline-none focus:border-octo-brass"
      />

      <div className="mt-3 font-mono text-[8px] uppercase tracking-[0.25em] text-octo-mute">
        Tint
      </div>
      <TintSwatches value={tint} onChange={setTint} />

      <div className="mt-4 flex items-center gap-2">
        <button
          type="submit"
          className="rounded-md px-3 py-1.5 font-serif text-[12px] text-octo-brass"
          style={{ background: "var(--brass-ghost)", border: "1px solid var(--brass-dim)" }}
        >
          Save
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md px-3 py-1.5 font-sans text-[12px] text-octo-mute hover:text-octo-sage"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
