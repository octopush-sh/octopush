import { useEffect, useId, useRef, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { LIFTED_GROUND } from "../../lib/menuStyles";

interface Props {
  icon: LucideIcon;
  /** The mono eyebrow: `Runs on`. */
  label: string;
  /** The value under it, as text (it is also the accessible name's end). */
  value: string;
  /** The value is a number or an amount: mono, tabular. */
  mono?: boolean;
  /** The value needs the user (a budget that is missing). */
  invalid?: boolean;
  /** What the popover holds, as the button's title. */
  title: string;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  /** The popover's accessible name. */
  popLabel: string;
  tour?: string;
  /** The popover holds paragraphs (a disclosure): a wider measure. */
  wide?: boolean;
  /** The popover's content; none: the fact is plain text, with no popover. */
  children?: ReactNode;
}

const EYEBROW = "font-mono text-[9px] uppercase leading-none tracking-[0.2em] text-octo-mute";

/**
 * A fact with a popover (design-system "Fact with a popover", #1341): an
 * icon, a mono eyebrow and its value, readable at rest; a click opens the
 * detail in a popover above it (`.octo-menu-enter`). The icon is mute, and
 * brass only while its popover is open. Escape or a click outside closes it
 * and focus returns to the fact (unless the click put it on another
 * control). The host opens one at a time.
 */
export function Fact({ icon: Icon, label, value, mono = false, invalid = false, title, open, onToggle, onClose, popLabel, tour, wide = false, children }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popId = useId();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // An open listbox inside the popover takes this Escape for itself.
      if (document.querySelector('[role="listbox"]')) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      button.current?.focus();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      // A listbox inside the popover draws its options in a portal.
      if (target instanceof Element && target.closest('[role="listbox"]')) return;
      if (!target || wrap.current?.contains(target)) return;
      onClose();
      // Focus returns to the fact, as on Escape, once the click has placed
      // it: a click on another control (the prompt, a ticket) keeps its focus.
      setTimeout(() => {
        const at = document.activeElement;
        if (!at || at === document.body || !at.isConnected) button.current?.focus({ preventScroll: true });
      }, 0);
    };
    // Capture, so Escape closes the popover before anything behind it.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, onClose]);

  const valueClass = `${mono ? "octo-tabular font-mono text-[12px]" : "text-[12px]"} ${invalid ? "text-octo-rouge" : "text-octo-ivory"} leading-[1.3]`;
  const body = (
    <>
      <Icon
        size={14}
        aria-hidden
        className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${open ? "text-octo-brass" : "text-octo-mute"}`}
      />
      <span className="flex min-w-0 flex-col items-start gap-1">
        <span className={EYEBROW}>{label}</span>
        <span className={`${valueClass} max-w-[168px] truncate`}>{value}</span>
      </span>
    </>
  );

  if (!children) {
    return (
      <div data-tour={tour} title={title} aria-label={`${label}: ${value}`} role="group" className="flex items-center gap-2 px-2 py-1.5">
        {body}
      </div>
    );
  }
  return (
    <div ref={wrap} className="relative">
      <button
        ref={button}
        type="button"
        data-tour={tour}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popId : undefined}
        aria-label={`${label}: ${value}`}
        title={title}
        onClick={onToggle}
        className={`flex items-center gap-2 rounded-md border px-2 py-1.5 text-left transition-colors duration-[var(--dur-quick)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass ${
          open ? "border-octo-hairline bg-octo-panel-2" : "border-transparent hover:border-octo-hairline hover:bg-octo-panel-2"
        }`}
      >
        {body}
      </button>
      {open && (
        <div
          id={popId}
          role="dialog"
          aria-label={popLabel}
          className={`octo-menu-enter absolute bottom-full left-0 z-30 mb-2 ${wide ? "w-[340px]" : "w-[292px]"} max-w-[84vw] rounded-[10px] border border-octo-hairline p-3 ${LIFTED_GROUND}`}
          style={{ transformOrigin: "bottom left" }}
        >
          <p className={`m-0 mb-2 ${EYEBROW}`}>{popLabel}</p>
          {children}
        </div>
      )}
    </div>
  );
}
