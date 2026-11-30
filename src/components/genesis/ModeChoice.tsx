import { useRef, type KeyboardEvent } from "react";
import type { LucideIcon } from "lucide-react";

/** One way to begin, as the radiogroup shows it. */
export interface ModeOption<T extends string> {
  id: T;
  /** The serif phrase. */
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
 * The mode choice (design-system "Mode choice", #1341): a few serif phrases
 * in one tray (its edge the control boundary, 3:1), exactly one chosen. A radiogroup, not navigation
 * tabs: it changes how one action behaves, never the surface. 6px radius
 * (not a pill); the chosen one takes the panel ground, ivory ink and a brass
 * icon, the only brass here. One tab stop; the arrow keys move and choose,
 * skipping a mode that is off. A mode that is off stays in place, mute, with
 * its reason as its title.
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
      className="mx-auto flex w-max max-w-full flex-wrap justify-center gap-1 rounded-[10px] border border-octo-border-strong bg-octo-panel-2 p-[3px]"
    >
      {options.map((o) => {
        const checked = o.id === value;
        const off = !!o.off || disabled;
        const Icon = o.icon;
        const skin = checked
          ? "border-octo-hairline bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)]"
          : off
            ? "cursor-default border-transparent text-octo-mute opacity-60"
            : "border-transparent text-octo-mute hover:text-octo-ivory";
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
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1 font-serif text-[14px] transition-colors duration-[var(--dur-quick)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass ${skin}`}
          >
            <Icon size={13} aria-hidden className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${checked ? "text-octo-brass" : ""}`} />
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
