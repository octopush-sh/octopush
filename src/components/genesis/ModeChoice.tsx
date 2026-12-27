import { useRef, type KeyboardEvent } from "react";
import type { LucideIcon } from "lucide-react";
import { SEGMENT_TRAY, segmentClass } from "../controls/SegmentedControl";

/** One way to begin, as the radiogroup shows it. */
export interface ModeOption<T extends string> {
  id: T;
  /** The segment's words. */
  label: string;
  icon: LucideIcon;
  /** Why it can't be chosen here; null: it can. Shown as its title. */
  off: string | null;
  /** Its title while it can be chosen. */
  title: string;
  tour?: string;
}

interface Props<T extends string> {
  ariaLabel: string;
  options: ModeOption<T>[];
  value: T;
  onChange: (id: T) => void;
  disabled?: boolean;
  tour?: string;
}

/**
 * The mode choice (design-system "Mode choice", #1341): a few ways to begin
 * in the segmented control's tray and segments (`SEGMENT_TRAY`,
 * `segmentClass`: sans 12.5/500, #1925), so the brief stays the desk's one
 * serif headline. Exactly one chosen. A radiogroup, not navigation tabs: it
 * changes how one action behaves, never the surface. The chosen one takes
 * the panel ground, ivory ink and a brass icon, the only brass here. One tab
 * stop; the arrow keys move and choose, skipping a mode that is off. A mode
 * that is off stays in place, mute, with its reason as its title.
 */
export function ModeChoice<T extends string>({ ariaLabel, options, value, onChange, disabled = false, tour }: Props<T>) {
  const refs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({});
  const usable = options.filter((o) => !o.off);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step || disabled || usable.length === 0) return;
    e.preventDefault();
    const at = usable.findIndex((o) => o.id === value);
    const next = usable[(at + step + usable.length) % usable.length];
    onChange(next.id);
    refs.current[next.id]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-tour={tour}
      onKeyDown={onKeyDown}
      className={`${SEGMENT_TRAY} mx-auto flex w-max max-w-full flex-wrap justify-center`}
    >
      {options.map((o) => {
        const checked = o.id === value;
        const off = !!o.off || disabled;
        const Icon = o.icon;
        return (
          <button
            key={o.id}
            ref={(el) => {
              refs.current[o.id] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-disabled={off || undefined}
            aria-label={o.label}
            title={o.off ?? o.title}
            tabIndex={checked ? 0 : -1}
            data-mode={o.id}
            data-tour={o.tour}
            onClick={() => {
              if (!off) onChange(o.id);
            }}
            // A mode that is off: mute at 60%, and hover keeps it mute (the
            // attribute variant outranks the segment's own hover ink).
            className={`${segmentClass({ chosen: checked })} aria-disabled:cursor-default aria-disabled:opacity-60 aria-disabled:hover:text-octo-mute`}
          >
            <Icon size={13} aria-hidden className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${checked ? "text-octo-brass" : ""}`} />
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
