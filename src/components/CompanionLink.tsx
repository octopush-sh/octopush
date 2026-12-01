import type { ButtonHTMLAttributes, ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { FOCUS_RING } from "./controls/Button";

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  /** Its `data-tour` id. */
  tour?: string;
  children: ReactNode;
}

/**
 * A text link in the Companion (Atelier, refined, #1352, spec §3.5): sans
 * 12.5/500 in ivory with a trailing arrow icon that turns brass, and steps
 * forward, under the pointer. Arrows are icons, never a glyph in the text.
 */
export function CompanionLink({ tour, className = "", children, ...rest }: Props) {
  return (
    <button
      type="button"
      data-tour={tour}
      className={`group/link inline-flex items-center gap-[5px] rounded-control text-[12.5px] font-medium text-octo-ivory ${FOCUS_RING} ${className}`}
      {...rest}
    >
      {children}
      <ArrowRight
        size={13}
        aria-hidden
        className="shrink-0 text-octo-mute transition-[color,transform] duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover/link:translate-x-0.5 group-hover/link:text-octo-brass motion-reduce:transition-none motion-reduce:group-hover/link:translate-x-0"
      />
    </button>
  );
}
