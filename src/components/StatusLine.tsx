// A status or error line the person can read whole, select and copy (#1898).
// The one piece for it: a message is never cut off for good. Folded, it is one
// line, or its first few; a disclosure beside it opens the whole message in place,
// and Copy lifts it with what it is about.
import {
  useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type TransitionEvent,
} from "react";
import { Check, ChevronDown, Copy, type LucideIcon } from "lucide-react";
import { useCopyFeedback } from "../hooks/useCopyFeedback";
import { firstLineOf, firstLinesOf } from "../lib/statusReport";
import { FOCUS_RING } from "./controls/Button";

/** Longest a fold waits for its glide to report its end. */
const FOLD_FALLBACK_MS = 400;

export interface StatusLineOptions {
  /** The whole message. Folded, its first `lines` lines show. */
  text: string;
  /** What comes before it in the same sentence (a stage's name, in ivory).
   *  Always shown, and never what Copy takes. */
  lead?: ReactNode;
  /** The message as nodes, for one that sets a word in mono. */
  render?: (shown: string) => ReactNode;
  /** The line's voice and ink. */
  className?: string;
  /** How many lines it takes, at most, while folded (1 by default). */
  lines?: number;
  /** Its first line was written to stand alone (a routine's outcome, a halt's
   *  cause), with the detail under it: folded, only that line shows, on up to
   *  `lines` lines. Leave it out for what a tool printed: `git push`'s first
   *  line is the remote, and the rejection is the second. */
  summary?: boolean;
  /** Its tooltip, when that isn't the whole message. */
  title?: string;
  /** What **Copy** puts on the clipboard, read when it is pressed. Absent:
   *  no Copy, for a line that isn't an error. */
  copy?: () => string;
  /** Copy's name, when it isn't an error that it copies. */
  copyLabel?: string;
  /** Announces the line, and only the line: never its buttons. */
  role?: "status" | "alert";
  tour?: string;
  testId?: string;
  /** Extra classes once open, for a line in a box of a fixed height. A line
   *  given them scrolls, so while open it takes the focus too, and the keys
   *  scroll it (#2000). */
  openClassName?: string;
  /** Called when it opens or folds. */
  onOpenChange?: (open: boolean) => void;
}

type Phase = "folded" | "open" | "folding";

/**
 * The line and its actions, apart: for a caller that announces the line with
 * more beside it (a halt's label) and must keep the buttons out of what is
 * read. Any other caller renders `<StatusLine>`.
 */
export function useStatusLine({
  text, lead, render, className = "", lines = 1, summary = false, title, copy, copyLabel, role, tour, testId, openClassName = "", onOpenChange,
}: StatusLineOptions): { line: ReactNode; actions: ReactNode } {
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const [phase, setPhase] = useState<Phase>("folded");
  const [cut, setCut] = useState(false);
  // The folded height, which the glide starts from and comes back to.
  const [base, setBase] = useState(0);

  const whole = text.trim();
  // What the fold leaves in the page: every line it can show, so a screen
  // reader hears what is on the screen, and no more than a line or so past it.
  const head = summary ? firstLineOf(whole) : firstLinesOf(whole, lines);
  const more = head !== whole;
  const folded = phase === "folded";
  const open = phase === "open";
  const shown = folded ? head : whole;

  // Whether the folded line is cut: only then is there more to open. Measured
  // while folded; an open line keeps its disclosure, to fold it again.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !folded) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    // Widths change once the web fonts land.
    let alive = true;
    document.fonts?.ready.then(() => alive && measure()).catch(() => {});
    return () => {
      alive = false;
      ro?.disconnect();
    };
  }, [folded, shown, lines, className]);

  // The glide reports its end; in a hidden pane it never runs.
  useEffect(() => {
    if (phase !== "folding") return;
    const t = setTimeout(() => setPhase("folded"), FOLD_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [phase]);

  const toggle = () => {
    if (folded) setBase(ref.current?.offsetHeight ?? 0);
    setPhase(open ? "folding" : "open");
    onOpenChange?.(!open);
  };
  const onGlideEnd = (e: TransitionEvent<HTMLSpanElement>) => {
    if (e.target !== e.currentTarget || e.propertyName !== "grid-template-rows") return;
    setPhase((p) => (p === "folding" ? "folded" : p));
  };
  // Dragging a selection past a cut line's edge scrolls its hidden end into
  // view in WebKit, and leaves it there.
  const stay = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollLeft = 0;
    el.scrollTop = 0;
  }, []);

  const expandable = more || cut || !folded;
  const scrolls = open && openClassName !== "";
  const line = (
    // The grid-rows idiom (design-system §6), from the folded height: the
    // text is one element throughout, so it is read once and a selection in
    // it survives.
    <span
      onTransitionEnd={onGlideEnd}
      className={`grid min-w-0 grid-cols-[minmax(0,1fr)] ${expandable ? "flex-1" : ""}`}
      style={{
        gridTemplateRows: open ? "1fr" : "0fr",
        transition: "grid-template-rows var(--dur-standard) var(--ease-octo)",
      }}
    >
      <span className={`block min-w-0 ${folded ? "" : "overflow-hidden"}`} style={folded ? undefined : { minHeight: base }}>
        <span
          ref={ref}
          id={id}
          role={role}
          data-tour={tour}
          data-testid={testId}
          data-open={open || undefined}
          tabIndex={scrolls ? 0 : undefined}
          title={title ?? whole}
          onScroll={folded ? stay : undefined}
          className={`octo-selectable min-w-0 cursor-text ${
            !folded
              ? `block whitespace-pre-wrap break-words ${openClassName} ${scrolls ? `rounded-control ${FOCUS_RING}` : ""}`
              : lines === 1
                ? "block truncate"
                : "line-clamp-(--lines) whitespace-pre-wrap break-words"
          } ${className}`}
          style={folded && lines > 1 ? ({ "--lines": lines } as React.CSSProperties) : undefined}
        >
          {lead}
          {render ? render(shown) : shown}
        </span>
      </span>
    </span>
  );

  // One line of the text's own height, whatever the buttons' size (the
  // pseudo-element is the strut), so they sit on its first line and never
  // grow the row.
  const actions =
    expandable || copy ? (
      <span className={`relative flex shrink-0 items-center before:whitespace-pre before:content-['_'] ${className}`}>
        {expandable && (
          <LineButton
            icon={ChevronDown}
            title={open ? "Show less" : "Show the whole message"}
            label="Whole message"
            aria-expanded={open}
            aria-controls={id}
            iconClassName={`transition-transform duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${open ? "rotate-180" : ""}`}
            onPress={toggle}
          />
        )}
        {copy && <CopyAction text={copy} label={copyLabel} />}
      </span>
    ) : null;

  return { line, actions };
}

/** A status or error line with its actions beside it. `box` lays it out in
 *  its row. */
export function StatusLine({ box = "", ...options }: StatusLineOptions & { box?: string }) {
  const { line, actions } = useStatusLine(options);
  return (
    <span className={`flex min-w-0 items-start ${box}`}>
      {line}
      {actions}
    </span>
  );
}

/** Copies an error with its context: the icon turns to a tick and the result
 *  is announced; a copy that failed says so in a toast. */
export function CopyAction({ text, label = "Copy this error", className }: { text: () => string; label?: string; className?: string }) {
  const { copied, copy } = useCopyFeedback();
  return (
    <>
      <LineButton
        icon={copied ? Check : Copy}
        title={copied ? "Copied" : label}
        label={label}
        className={className}
        onPress={() => copy(text())}
      />
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}

/** A 24px icon button on a line of text. It sits in rows that are buttons
 *  themselves, so its press stays its own. */
function LineButton({
  icon: Icon, title, label, iconClassName = "", className = "", onPress, ...rest
}: {
  icon: LucideIcon;
  title: string;
  label: string;
  iconClassName?: string;
  className?: string;
  onPress: () => void;
  "aria-expanded"?: boolean;
  "aria-controls"?: string;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={label}
      onClick={(e: MouseEvent) => {
        e.stopPropagation();
        onPress();
      }}
      className={`-my-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING} ${className}`}
      {...rest}
    >
      <Icon size={12} strokeWidth={1.75} aria-hidden className={iconClassName} />
    </button>
  );
}
