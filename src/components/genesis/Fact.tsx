import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown, type LucideIcon } from "lucide-react";
import { LIFTED_GROUND } from "../../lib/menuStyles";
import { FOCUS_RING } from "../controls/Button";

interface Props {
  /** Left out where the fact is a row's value and the row already names it
   *  (the New mission sheet's rows). */
  icon?: LucideIcon;
  /** The key, in the label voice: `Runs on`. Always the start of the
   *  accessible name and the popover's heading, shown or not. */
  label: string;
  /** The value names itself (`Claude Sonnet 5.5`, not `At most $1.50`): the
   *  key is not shown, and the fact is one 28px line, icon then value
   *  (spec §3.2, the keyless form). */
  keyless?: boolean;
  /** The value is one of a list (a selector): a small chevron after it. */
  caret?: boolean;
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
  /** The trigger's accessible name, when `label: value` doesn't say enough
   *  (the Composer's mode: `Permission mode: Edit freely`). */
  ariaLabel?: string;
  /** Keys on the closed trigger (a selector opens on ↑ / ↓). */
  onTriggerKeyDown?: (e: ReactKeyboardEvent<HTMLButtonElement>) => void;
  /** The trigger's `aria-keyshortcuts`. */
  keyShortcuts?: string;
}

/** The keyless fact's trigger frame at rest and open (spec §3.2), for a
 *  selector that draws its own popover (the model picker's portal list). */
export function factTriggerClass(open: boolean): string {
  return `flex h-7 items-center gap-1.5 px-2 rounded-control border text-left transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
    open ? "border-octo-hairline-soft bg-octo-panel-2" : "border-transparent hover:border-octo-hairline-soft hover:bg-octo-panel-2"
  }`;
}

/**
 * A fact with a popover (design-system "Fact with a popover", #1341; the
 * keyless form and the chevron, Atelier, refined, #1352): an icon, its key in
 * the label voice (`.octo-label`) and its value, readable at rest; a click
 * opens the detail in a popover above it (`.octo-menu-enter`). The icon is
 * mute, and brass only while its popover is open. Escape or a click outside
 * closes it and focus returns to the fact (unless the click put it on another
 * control). The host opens one at a time.
 */
export function Fact({ icon: Icon, label, keyless = false, caret = false, value, mono = false, invalid = false, title, open, onToggle, onClose, popLabel, tour, wide = false, children, ariaLabel, onTriggerKeyDown, keyShortcuts }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popId = useId();
  const pop = useRef<HTMLDivElement>(null);
  const fit = usePopoverFit(open, pop);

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
    // Focus leaving the fact (Tab, or a click that focuses another control)
    // closes it, so one popover is open at a time from the keyboard too. A
    // listbox inside draws its options in a portal: focus there stays.
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget;
      if (!(next instanceof Element)) return;
      if (wrap.current?.contains(next) || next.closest('[role="listbox"]')) return;
      onClose();
    };
    const node = wrap.current;
    node?.addEventListener("focusout", onFocusOut);
    // Capture, so Escape closes the popover before anything behind it.
    document.addEventListener("keydown", onKey, true);
    // Capture too, so a press that starts a window drag still closes it: a
    // press on a drag region (New project's header, #1402) is taken by
    // Tauri's own `document` listener, which stops it before any bubble
    // listener after it. A capture listener has already run by then.
    document.addEventListener("mousedown", onDown, true);
    return () => {
      node?.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [open, onClose]);

  const valueClass = `${mono ? "octo-tabular font-mono text-[12px]" : "text-[12.5px]"} ${invalid ? "text-octo-rouge" : "text-octo-ivory"} leading-[1.3]`;
  const valueText = <span className={`${valueClass} max-w-[168px] truncate`}>{value}</span>;
  const chevron = caret && (
    <ChevronDown size={11} aria-hidden data-fact-caret className="-ml-0.5 shrink-0 self-center text-octo-mute" />
  );
  const body = (
    <>
      {Icon && (
        <Icon
          size={14}
          aria-hidden
          className={`shrink-0 transition-colors duration-[var(--dur-quick)] ${open ? "text-octo-brass" : "text-octo-mute"}`}
        />
      )}
      {keyless ? (
        valueText
      ) : (
        <span className="flex min-w-0 flex-col items-start gap-1">
          <span className="octo-label leading-none">{label}</span>
          {valueText}
        </span>
      )}
      {chevron}
    </>
  );
  // The keyless form is one line, 28px high; the keyed one stacks its key
  // over its value, as the desk's bar has it.
  const box = keyless ? "h-7 gap-1.5 px-2" : "gap-2 px-2 py-1.5";

  if (!children) {
    return (
      <div data-tour={tour} title={title} aria-label={ariaLabel ?? `${label}: ${value}`} role="group" className={`flex items-center ${box}`}>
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
        aria-label={ariaLabel ?? `${label}: ${value}`}
        aria-keyshortcuts={keyShortcuts}
        title={title}
        onClick={onToggle}
        onKeyDown={onTriggerKeyDown}
        className={`flex items-center ${box} rounded-control border text-left transition-colors duration-[var(--dur-quick)] ${FOCUS_RING} ${
          open ? "border-octo-hairline-soft bg-octo-panel-2" : "border-transparent hover:border-octo-hairline-soft hover:bg-octo-panel-2"
        }`}
      >
        {body}
      </button>
      {open && (
        <div
          ref={pop}
          id={popId}
          role="dialog"
          aria-label={popLabel}
          className={`octo-menu-enter absolute bottom-full left-0 z-30 mb-2 ${wide ? "w-[340px]" : "w-[292px]"} max-w-[84vw] rounded-pop border border-octo-hairline p-3 ${LIFTED_GROUND}`}
          style={{ transformOrigin: fit.left ? "bottom center" : "bottom left", left: fit.left || undefined, maxWidth: fit.maxWidth }}
        >
          <p className="octo-label m-0 mb-2 leading-none">{popLabel}</p>
          {children}
        </div>
      )}
    </div>
  );
}

/** The room a popover keeps from the edge that clips it. */
const CLIP_GAP = 8;

/**
 * Keeps a popover inside what clips it. The popover is anchored at its
 * (positioned) parent's left edge; where that would run past the right edge
 * of the nearest ancestor that clips it sideways (a narrow canvas) or of the
 * window, it slides left just enough to fit, never past the left edge; one
 * wider than that room is capped to it. Measured from layout boxes
 * (`offsetLeft` / `offsetWidth`), which ignore the entrance's scale, so the
 * slide is exact. Returns the `left` (≤ 0, px) and the `maxWidth` to apply.
 */
export function usePopoverFit(open: boolean, pop: RefObject<HTMLElement | null>): { left: number; maxWidth?: number } {
  const [fit, setFit] = useState<{ left: number; maxWidth?: number }>({ left: 0 });
  useLayoutEffect(() => {
    if (!open) {
      setFit({ left: 0 });
      return;
    }
    const el = pop.current;
    const anchor = el?.parentElement;
    if (!el || !anchor) return;
    const clip = clipBox(el);
    const room = clip.right - clip.left - 2 * CLIP_GAP;
    const width = Math.min(el.offsetWidth, room);
    const left = anchor.getBoundingClientRect().left + el.offsetLeft;
    const over = left + width - (clip.right - CLIP_GAP);
    const slide = over > 0 ? -Math.min(over, Math.max(0, left - (clip.left + CLIP_GAP))) : 0;
    const maxWidth = el.offsetWidth > room && room > 0 ? room : undefined;
    if (slide || maxWidth) setFit({ left: slide, maxWidth });
  }, [open, pop]);
  return fit;
}

/** The sides of the nearest ancestor that clips `el` sideways (a scrolling
 *  canvas), else the window's. */
function clipBox(el: HTMLElement): { left: number; right: number } {
  for (let at = el.parentElement; at; at = at.parentElement) {
    const x = getComputedStyle(at).overflowX;
    if (x !== "visible" && x !== "") {
      const r = at.getBoundingClientRect();
      return { left: r.left, right: r.right };
    }
  }
  return { left: 0, right: window.innerWidth };
}
