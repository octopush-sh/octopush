import type { ReactNode, RefObject } from "react";
import { ModalShell } from "../ModalShell";
import {
  PALETTE_EMPTY,
  PALETTE_FOOT,
  PALETTE_FRAME,
  PALETTE_INPUT,
  PALETTE_KEY,
  PALETTE_QUERY,
  paletteRowClass,
} from "../../lib/sheetStyles";

interface Props {
  onClose: () => void;
  ariaLabel: string;
  /** The key that opened it, before the query (`⌘⌥K`, `⌘D`), in mono. */
  glyph: string;
  inputRef: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery: (value: string) => void;
  /** The query can't be edited (a step that lists no matches, such as the
   *  pairing switcher's panes); the input keeps the keyboard. */
  readOnly?: boolean;
  onKeyDown: (e: React.KeyboardEvent) => void;
  placeholder: string;
  inputLabel: string;
  inputTestId?: string;
  inputTour?: string;
  /** A line between the query and the list (pairing's "Replaces…"). */
  banner?: ReactNode;
  listLabel: string;
  /** The rows, then the "new" row. */
  children: ReactNode;
  /** The key hints in the foot, one `<span>` each. */
  hints: ReactNode;
}

/** A switcher row, selected or not: the palette's row (`paletteRowClass`),
 *  its keyboard-active one marked by the inset brass edge. */
export function switcherRowClass(selected: boolean, extra = ""): string {
  return paletteRowClass(selected, `py-2 ${extra}`);
}

/** A switcher's line when nothing matches. */
export const SWITCHER_EMPTY = PALETTE_EMPTY;

/** A switcher row's name: sans 13 in ivory (a name, not data). */
export const SWITCHER_NAME = "min-w-0 flex-1 truncate text-[13px] text-octo-ivory";

/** A switcher row's second line: mono 11 in mute (a command, a time). */
export const SWITCHER_META = "mt-0.5 flex min-w-0 items-center font-mono text-[11px] text-octo-mute";

/** The last row that opens a new one: sans 13/500 in ivory, a `Plus` before
 *  it. Everyday, so not brass and not serif. */
export const SWITCHER_NEW = "text-[13px] font-medium text-octo-ivory";

/**
 * The chrome both ⌘⌥K switchers share: Run's sessions and Talk's
 * conversations. A top-anchored ModalShell (scrim, entrance motion, Escape)
 * holding the palette's frame (Atelier, refined, #1352; `lib/sheetStyles.ts`):
 * the query line with its key, the list, and the foot of key hints. Each
 * switcher owns its rows and its keys.
 */
export function SwitcherFrame({
  onClose,
  ariaLabel,
  glyph,
  inputRef,
  query,
  onQuery,
  readOnly = false,
  onKeyDown,
  placeholder,
  inputLabel,
  inputTestId,
  inputTour,
  banner,
  listLabel,
  children,
  hints,
}: Props) {
  return (
    <ModalShell onClose={onClose} align="top" topOffset="pt-[16vh]" ariaLabel={ariaLabel} initialFocus={inputRef}>
      <div className={`${PALETTE_FRAME} w-[470px] max-w-[92vw]`}>
        <div className={PALETTE_QUERY}>
          <span aria-hidden className={PALETTE_KEY}>{glyph}</span>
          <input
            ref={inputRef}
            autoFocus
            data-testid={inputTestId}
            data-tour={inputTour}
            value={query}
            readOnly={readOnly}
            onChange={(e) => onQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            aria-label={inputLabel}
            className={PALETTE_INPUT}
          />
        </div>

        {banner}

        <div role="listbox" aria-label={listLabel} className="max-h-[52vh] overflow-y-auto py-1">
          {children}
        </div>

        {/* The palette's foot: keys in mono, their words in sentence case. */}
        <div className={PALETTE_FOOT}>
          {hints}
          <span>Esc · Dismiss</span>
        </div>
      </div>
    </ModalShell>
  );
}
