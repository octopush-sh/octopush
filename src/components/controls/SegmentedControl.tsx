// src/components/controls/SegmentedControl.tsx
import { useRef, type KeyboardEvent, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { FOCUS_RING } from "./Button";

export interface SegmentedOption<T extends string> {
  value: T;
  /** What the segment says. Usually a word; a node where part of it is a
   *  demotion rung (Review's `Since base · 3 commits`). */
  label: ReactNode;
  /** The segment's accessible name, when its label doesn't say it all (an
   *  icon-only segment, or a label whose count can shed). */
  ariaLabel?: string;
  /** The segment's own `data-tour` id. */
  tour?: string;
  /** Classes for the chosen segment's ground and ink instead of the default
   *  `panel` + ivory (e.g. the substrate's state colours). The chosen edge
   *  and lift stay. */
  activeClass?: string;
  /** Native tooltip — explains what the option does (e.g. its token budget). */
  title?: string;
  /** A lucide icon before the label, 13px. */
  icon?: LucideIcon;
}

export type SegmentSize = "md" | "sm";

interface Props<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  /** Stretch the track to its container's full width with equal segments and
   *  tighter type — for 5+ options that would overflow the default inline
   *  track (e.g. the per-stage effort selector). Default: inline + roomy. */
  fill?: boolean;
  /** Dim + block interaction when the control doesn't apply (mirrors the tool
   *  switches' `disabled` on a CLI stage). Default: enabled. */
  disabled?: boolean;
  /** `md` (26px segments, the default) or `sm` (22px: Diff / Editor, Working
   *  tree / Since base, Changes / Files, tab width). */
  size?: SegmentSize;
  tour?: string;
  /** Arrows move focus only; Space, Enter or a click chooses. For a choice
   *  with a side effect beyond the screen (Settings: a saved setting, an
   *  update check), so walking the options never commits them. Default:
   *  arrows move and choose. */
  moveOnly?: boolean;
}

/** The tray (Atelier, refined, #1352, spec §3.3): `panel-2`, a `border-strong`
 *  edge (the control's boundary, 3:1), an 8px corner, 2px of padding. Shared
 *  with the window bar's mode switcher. */
export const SEGMENT_TRAY =
  "items-center gap-0.5 rounded-tray border border-octo-border-strong bg-octo-panel-2 p-0.5";

/** A segment's frame, type and state. Chosen: `panel`, the soft hairline,
 *  the soft lift and ivory ink. Otherwise mute, ivory on hover. Shared with
 *  the window bar's mode switcher. */
export function segmentClass({
  chosen,
  size = "md",
  fill = false,
  activeClass,
  mono = false,
}: {
  chosen: boolean;
  size?: SegmentSize;
  fill?: boolean;
  activeClass?: string;
  /** The segment names data (a ticket key): mono in place of sans. A voice
   *  appended after the call would lose to `font-sans` on Tailwind's order. */
  mono?: boolean;
}): string {
  const voice = mono ? "font-mono" : "font-sans";
  const frame = `relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-control border ${voice} font-medium transition-[color,background-color,border-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)] disabled:cursor-not-allowed ${FOCUS_RING}`;
  const box = fill
    ? `${size === "sm" ? "h-[22px]" : "h-[24px]"} min-w-0 flex-1 px-1 text-[11.5px]`
    : size === "sm"
      ? "h-[22px] px-2 text-[12px]"
      : "h-[26px] px-[11px] text-[12.5px]";
  const skin = chosen
    ? `border-octo-hairline-soft shadow-[var(--lift-soft)] ${activeClass ?? "bg-octo-panel text-octo-ivory"}`
    : "border-transparent text-octo-mute hover:text-octo-ivory";
  return `${frame} ${box} ${skin}`;
}

/** 2–4 mutually exclusive options in one tray (or 5+ with `fill`): a
 *  radiogroup with one tab stop. By default its arrow keys (and Home / End)
 *  move and choose; with `moveOnly` they move focus only, and Space, Enter
 *  or a click chooses (for a choice with a side effect, such as a saved
 *  setting). Never navigation: the window bar's mode switcher is the one
 *  segmented tablist, and it shares this look through `SEGMENT_TRAY` and
 *  `segmentClass`. */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  fill = false,
  disabled = false,
  size = "md",
  tour,
  moveOnly = false,
}: Props<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  // One tab stop: the chosen segment, or the first when none is.
  const at = options.findIndex((o) => o.value === value);
  const stop = at === -1 ? 0 : at;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    // A modified arrow is an app shortcut (⌘⌥← / → cycles sessions), never a
    // choice: let it through untouched.
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const last = options.length - 1;
    // Move-only walks from the focused segment, which needn't be the chosen one.
    const focused = refs.current.findIndex((el) => el === document.activeElement);
    const here = moveOnly && focused !== -1 ? focused : stop;
    let to: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") to = here === last ? 0 : here + 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") to = here === 0 ? last : here - 1;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = last;
    if (to === null) return;
    e.preventDefault();
    if (!moveOnly) onChange(options[to].value);
    refs.current[to]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-disabled={disabled}
      data-tour={tour}
      onKeyDown={onKeyDown}
      className={`${SEGMENT_TRAY} ${fill ? "flex w-full" : "inline-flex shrink-0"} ${disabled ? "opacity-40" : ""}`}
    >
      {options.map((o, i) => {
        const active = o.value === value;
        const Icon = o.icon;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={i === stop ? 0 : -1}
            disabled={disabled}
            title={o.title}
            aria-label={o.ariaLabel}
            data-tour={o.tour}
            onClick={() => onChange(o.value)}
            className={segmentClass({ chosen: active, size, fill, activeClass: o.activeClass })}
          >
            {Icon && <Icon size={13} aria-hidden className="shrink-0" />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
