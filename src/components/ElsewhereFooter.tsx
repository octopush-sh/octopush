import { ArrowRight } from "lucide-react";

interface Props {
  count: number;
  onOpen: () => void;
}

/** "N tickets in-progress elsewhere" under the work context: a Companion
 *  link (Atelier, refined, #1352, spec §3.5), sans with the count in mono and
 *  a trailing arrow icon that turns brass under the pointer. It opens the
 *  Elsewhere list. */
export function ElsewhereFooter({ count, onOpen }: Props) {
  if (count <= 0) return null;
  return (
    // Tucked under the work context's lists (its 22px of space is shared).
    <div className="-mt-3.5 px-3.5 pb-[22px]">
      {/* The whole line is the hit target. octo-rise-in: the count arrives
          async, so the line eases in instead of snapping the layout. */}
      <button
        type="button"
        onClick={onOpen}
        className="group/link octo-rise-in flex min-h-[26px] w-full items-center gap-1.5 rounded-control text-left text-[12.5px] text-octo-sage transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-2 focus-visible:outline-octo-brass"
      >
        <span>
          <span className="octo-tabular font-mono text-[11.5px] text-octo-ivory">{count}</span>{" "}
          {count === 1 ? "ticket" : "tickets"} in-progress elsewhere
        </span>
        <ArrowRight
          size={13}
          aria-hidden
          className="shrink-0 text-octo-mute transition-[color,transform] duration-[var(--dur-quick)] ease-[var(--ease-octo)] group-hover/link:translate-x-0.5 group-hover/link:text-octo-brass motion-reduce:transition-none motion-reduce:group-hover/link:translate-x-0"
        />
      </button>
    </div>
  );
}
