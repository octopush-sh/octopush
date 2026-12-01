/**
 * Sheets, dialogs and palettes (Atelier, refined, #1352, spec §3.6;
 * design-system "Sheets, dialogs and palettes"). One frame for everything
 * that floats over the window in a `ModalShell`: `panel`, the theme's
 * `border`, a 14px corner and `--lift-float`, over the `--scrim`. Inside it,
 * structure comes from the `hairline-soft` lines between head, body and
 * foot, never from boxes within boxes.
 *
 * Three shapes share the frame:
 * - **a sheet** (the PR composer, a crew import, Open it, History, What's
 *   new): a 52px head (a label or a chip, then Close), a body with one serif
 *   headline and a sans line, and a foot on `bg` with the key hints at the
 *   left and the actions at the right;
 * - **a dialog** (one question: confirm, rename, a file name): the frame at
 *   420px with its padding, a sans title, a sans line and the actions under
 *   it, right-aligned, the primary last;
 * - **a palette** (⌘K, ⌘P, ⌘⇧F, the ⌘⌥K switchers): the frame near the top
 *   of the window, the query on one line, the rows, and a foot of key hints.
 *
 * The keyboard-active row of a palette is marked the way the composer's
 * popovers mark theirs (`ACTIVE_ROW`): an inset 2px brass edge with ivory
 * ink, no fill, because a `panel-2` fill on `panel` is about 1.05:1 and
 * brass on `panel` clears 3:1 in every built-in theme.
 */
import { ACTIVE_ROW } from "./menuStyles";

/** The frame of anything in a `ModalShell`. The width is the caller's. */
export const SHEET_FRAME =
  "overflow-hidden rounded-sheet border border-octo-hairline bg-octo-panel shadow-[var(--lift-float)]";

/** A sheet's head: 52px, a `hairline-soft` line under it; a label or a chip
 *  at the left, Close (an `IconAction`) at the right. */
export const SHEET_HEAD =
  "flex h-[52px] shrink-0 items-center gap-2.5 border-b border-octo-hairline-soft pl-5 pr-3";

/** A sheet's body. */
export const SHEET_BODY = "px-5 pb-5 pt-[22px]";

/** A sheet's one headline: upright serif 24px (the one serif of the sheet,
 *  unless its primary is a ceremonial CTA). */
export const SHEET_HEADLINE = "font-serif text-[24px] font-normal leading-[1.2] text-octo-ivory";

/** The one sans line under a sheet's headline. */
export const SHEET_LEAD = "mt-1 text-[13px] leading-[1.5] text-octo-sage";

/** A sheet's foot: on `bg`, a `hairline-soft` line over it; the key hints at
 *  the left, Back as a quiet button, the primary at the right. */
export const SHEET_FOOT =
  "flex shrink-0 items-center gap-2.5 border-t border-octo-hairline-soft bg-octo-onyx px-5 py-3";

/** Key hints (a foot's, a palette's): mono 10.5 in mute, sentence case.
 *  A key is data, so it is mono; its words are not shouted in caps. */
export const SHEET_KEYS = "font-mono text-[10.5px] text-octo-mute";

/** A dialog: the frame with its padding, for one question. Its width is the
 *  caller's (360px for one field, 420px for a sentence and a choice). */
export const DIALOG_SHEET = `${SHEET_FRAME} max-w-[calc(100vw-32px)] p-5`;

/** A dialog's title: sans 15/600. A dialog asks; it is not a surface with a
 *  headline. */
export const DIALOG_TITLE = "text-[15px] font-semibold leading-[1.35] text-octo-ivory";

/** A dialog's sentence under its title. */
export const DIALOG_TEXT = "mt-2 text-[13px] leading-[1.5] text-octo-sage";

/** A dialog's actions: right-aligned, the primary last. */
export const DIALOG_ACTIONS = "mt-5 flex items-center justify-end gap-2";

/** A field's name over it, in a sheet or a dialog: sans 12.5/500. */
export const FIELD_LABEL = "mb-1.5 block text-[12.5px] font-medium text-octo-ivory";

/** A field: `border-strong` (a control's boundary, 3:1) on the room's ground,
 *  brass while focused. Height and type are the caller's. */
export const FIELD =
  "w-full rounded-control border border-octo-border-strong bg-octo-onyx px-2.5 text-[13px] text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] placeholder:font-sans placeholder:text-octo-mute focus:border-octo-brass";

/** A palette: the frame, wrapped in `.octo-palette` (styles.css) so cmdk's
 *  group headings, which no class reaches, take the label voice. */
export const PALETTE_FRAME = `octo-palette ${SHEET_FRAME}`;

/** A palette's query line: 48px, a `hairline-soft` line under it. */
export const PALETTE_QUERY = "flex h-12 shrink-0 items-center gap-2.5 border-b border-octo-hairline-soft px-4";

/** A palette's query input: sans 14, mute placeholder. */
export const PALETTE_INPUT =
  "min-w-0 flex-1 bg-transparent text-[14px] text-octo-ivory outline-none placeholder:text-octo-mute";

/** The key that opened a palette, before its query (`⌘K`, `⌘⌥K`): a chip's
 *  look without being one, mono in mute. */
export const PALETTE_KEY = "shrink-0 font-mono text-[11px] text-octo-mute";

/** A palette's foot of key hints. */
export const PALETTE_FOOT = `flex shrink-0 items-center gap-4 border-t border-octo-hairline-soft px-4 py-2 ${SHEET_KEYS}`;

/** A palette's line when nothing is listed (no match, no files): sans 13. */
export const PALETTE_EMPTY = "px-6 py-8 text-center text-[13px] text-octo-mute";

/** A palette row's frame, without its ink: square, so the active row's inset
 *  edge is a straight line. */
const PALETTE_ROW_FRAME =
  "flex w-full cursor-pointer items-center gap-3 px-4 text-left text-[13px] transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)]";

/** A palette row whose own `aria-selected` says it is the keyboard's (cmdk's
 *  rows, the file finder's): sage at rest; selected, ivory with the inset
 *  brass edge (`ACTIVE_ROW`), and its icon (`PALETTE_ICON`) brass. Variants on
 *  the row, not a rule in styles.css: the components layer sits under the
 *  utilities, so the row's own `text-octo-sage` would beat any rule there. */
export const PALETTE_ROW = `group/palette-row ${PALETTE_ROW_FRAME} text-octo-sage aria-selected:text-octo-ivory aria-selected:shadow-[inset_2px_0_0_var(--color-octo-brass)]`;

/** A hand-rolled palette row (the ⌘⌥K switchers), active or not. One ink
 *  each way, so no two colour utilities meet on one row. */
export function paletteRowClass(active: boolean, extra = ""): string {
  return `${PALETTE_ROW_FRAME} ${extra} ${active ? `${ACTIVE_ROW} text-octo-ivory` : "text-octo-sage hover:text-octo-ivory"}`;
}

/** A `PALETTE_ROW` child that turns brass on the keyboard's row. */
export const PALETTE_ICON_ON_SELECTED = "group-aria-selected/palette-row:text-octo-brass";

/** A palette row's leading icon: 15px, mute, brass on the keyboard's row. */
export const PALETTE_ICON = `shrink-0 text-octo-mute ${PALETTE_ICON_ON_SELECTED}`;

/** A key binding at the end of a row: mono 10.5 on `panel-2`, the chip's
 *  look (a key binding is data). */
export const PALETTE_KBD = "shrink-0 rounded-control bg-octo-panel-2 px-1.5 py-px font-mono text-[10.5px] text-octo-mute";

