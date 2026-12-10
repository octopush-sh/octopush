import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { FOCUS_RING } from "./Button";

/**
 * A chip (Atelier, refined, #1352, spec §3.9; design-system "Chip"): data
 * only — a branch, a ticket key, a count, a file, a key binding. Mono 11px on
 * `panel-2`, a 6px corner, no border. Never a rounded pill.
 *
 * It is not clickable unless it acts: with `onClick` it is a `<button>`, and
 * then a `title` is required (what the click does), so a chip never acts
 * without saying so.
 */
const CHIP =
  "inline-flex max-w-full items-center gap-[5px] whitespace-nowrap rounded-control bg-octo-panel-2 px-[7px] py-[2px] font-mono text-[11px] leading-[1.45]";

/** The chip's ink: sage, or ivory for the one value that should read first
 *  among its peers (the Pro plan beside Free). */
const INK = { quiet: "text-octo-sage", strong: "text-octo-ivory" } as const;

type Common = {
  children: ReactNode;
  /** Ivory ink instead of sage, for the value that should read first. */
  strong?: boolean;
  testId?: string;
  /** A lucide icon before the text, 12px. */
  icon?: LucideIcon;
  tour?: string;
  className?: string;
  "aria-label"?: string;
};

type Props =
  | (Common & { onClick?: undefined; title?: string; pressed?: undefined })
  /** `pressed`: a chip that toggles (a filter), on; it reads ivory. */
  | (Common & { onClick: () => void; title: string; pressed?: boolean });

export function Chip({ children, icon: Icon, tour, className = "", title, onClick, strong = false, testId, pressed, "aria-label": ariaLabel }: Props) {
  const ink = strong || pressed ? INK.strong : INK.quiet;
  const body = (
    <>
      {Icon && <Icon size={12} aria-hidden className="shrink-0" />}
      {children}
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        data-tour={tour}
        data-testid={testId}
        title={title}
        aria-label={ariaLabel}
        aria-pressed={pressed}
        onClick={onClick}
        className={`${CHIP} ${ink} transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:text-octo-ivory ${FOCUS_RING} ${className}`}
      >
        {body}
      </button>
    );
  }
  return (
    <span data-tour={tour} data-testid={testId} title={title} aria-label={ariaLabel} className={`${CHIP} ${ink} ${className}`}>
      {body}
    </span>
  );
}
