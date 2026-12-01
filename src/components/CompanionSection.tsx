import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Reveal } from "./primitives/Reveal";
import { SECTION_META, SECTION_SPACE } from "../lib/companionStyles";

/** Storage prefix for a section's remembered open/closed state. */
const STORAGE_PREFIX = "octo.companion.section.";

function readOpen(storageKey: string | undefined, fallback: boolean): boolean {
  if (!storageKey) return fallback;
  try {
    const v = localStorage.getItem(STORAGE_PREFIX + storageKey);
    return v == null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function writeOpen(storageKey: string | undefined, open: boolean) {
  if (!storageKey) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + storageKey, open ? "1" : "0");
  } catch {
    /* private mode, blocked storage — the state just doesn't persist */
  }
}

interface Props {
  /** The section's title: sans 12.5/600 in ivory (Atelier, refined, #1352),
   *  one style for every Companion section. */
  title: string;
  /** A count or short figure after the title (`· 3`), in mono. */
  count?: number | string | null;
  /** What the section is about right now, at the right of the title: a
   *  session's name, `3 files · +84 −12`. Mono, mute, and the part that
   *  truncates when the line is short. */
  meta?: string | null;
  /** Tooltip on the title. */
  hint?: string;
  /** A single control at the right of the title (a `+`, an open-room glyph). */
  action?: ReactNode;
  defaultOpen?: boolean;
  /** Remember the open/closed state across sessions under this key. */
  storageKey?: string;
  /** Brass title — for the section the user is looking at right now. */
  accent?: boolean;
  children: ReactNode;
  testId?: string;
  /** A `data-tour` id on the section (What's new tours point at it). */
  tourId?: string;
  className?: string;
}

/**
 * The one section chrome of the Companion (Atelier, refined, #1352, spec
 * §3.5): a title line that folds its body (grid-rows 0fr↔1fr), and 22px of
 * space under it, nothing else: no rule between sections, nothing framed
 * inside. The fold chevron sits at the line's right end, shown under the
 * pointer, on focus and while folded. Every Talk and Run section hangs on
 * this; the others share its classes (`lib/companionStyles.ts`).
 */
export function CompanionSection({
  title,
  count,
  meta,
  hint,
  action,
  defaultOpen = true,
  storageKey,
  accent = false,
  children,
  testId,
  tourId,
  className = "",
}: Props) {
  const [open, setOpen] = useState(() => readOpen(storageKey, defaultOpen));
  const toggle = () => {
    setOpen((v) => {
      writeOpen(storageKey, !v);
      return !v;
    });
  };

  return (
    <section data-testid={testId} data-tour={tourId} className={`${SECTION_SPACE} ${className}`}>
      <div className="group/sec flex min-h-8 shrink-0 items-center gap-1 px-3.5">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          title={hint}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-control text-left focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass"
        >
          <span
            data-testid="companion-section-title"
            className={`${meta ? "shrink-0" : "min-w-0 truncate"} text-[12.5px] font-semibold ${
              accent ? "text-octo-brass" : "text-octo-ivory"
            }`}
          >
            {title}
          </span>
          {count != null && count !== "" && (
            <span className="octo-tabular shrink-0 font-mono text-[10.5px] text-octo-mute">· {count}</span>
          )}
          {meta && (
            <span data-testid="companion-section-meta" className={SECTION_META}>
              {meta}
            </span>
          )}
          <ChevronRight
            size={12}
            aria-hidden
            data-testid="companion-section-chevron"
            className={`shrink-0 text-octo-mute transition-[transform,opacity] duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${
              meta ? "" : "ml-auto"
            } ${open ? "rotate-90 opacity-0 group-hover/sec:opacity-100 group-focus-within/sec:opacity-100" : "opacity-100"}`}
          />
        </button>
        {action}
      </div>
      <Reveal open={open}>{children}</Reveal>
    </section>
  );
}
