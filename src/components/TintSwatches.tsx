import { TINTS, TINT_NAMES } from "../lib/monogram";
import type { TintName } from "../lib/types";

interface Props {
  /** The tint picked, or null for none. */
  value: TintName | null;
  onChange: (tint: TintName | null) => void;
}

/**
 * The tint row of the Customize menus (a mission's, a project's): **No tint**
 * first, then the seven tints. No tint is the way back to the default — an
 * untinted glyph or hexagon renders in mute ink (Atelier, refined, #1352) —
 * so it is drawn in mute, as a hollow mark, and pressed while the item has no
 * tint. Every swatch is a toggle button with its name as `title` and
 * `aria-label`.
 */
export function TintSwatches({ value, onChange }: Props) {
  const none = value === null;
  return (
    <div className="mt-2 grid grid-cols-8 gap-1" data-testid="tint-swatches">
      <button
        type="button"
        onClick={() => onChange(null)}
        title="No tint: the mark reads in quiet ink"
        aria-label="No tint"
        aria-pressed={none}
        className={`flex h-6 w-6 items-center justify-center rounded-control border transition-colors duration-[var(--dur-quick)] ${
          none ? "border-octo-mute outline outline-1 outline-offset-1 outline-octo-mute" : "border-octo-hairline-soft"
        }`}
      >
        <span aria-hidden className="h-2 w-2 rounded-full border border-octo-mute" />
      </button>
      {TINT_NAMES.map((name) => {
        const t = TINTS[name];
        const selected = name === value;
        return (
          <button
            key={name}
            type="button"
            onClick={() => onChange(name)}
            title={name}
            aria-label={name}
            aria-pressed={selected}
            className="flex h-6 w-6 items-center justify-center rounded-control border transition"
            style={{
              background: t.bg,
              borderColor: selected ? t.accent : "transparent",
              outline: selected ? `1px solid ${t.accent}` : "none",
              outlineOffset: "1px",
            }}
          >
            <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: t.accent }} />
          </button>
        );
      })}
    </div>
  );
}
