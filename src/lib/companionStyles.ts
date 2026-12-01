/**
 * The Companion's one grammar (Atelier, refined, #1352, spec §3.5), shared by
 * every mode's sections.
 *
 * The Companion sits on the window's ground. Sections are split by 22px of
 * space, never by rules, and hold no framed cards. A section's title is sans
 * 12.5/600 with its meta in mono at its right; its rows are 26px label/value
 * pairs (a sans label in sage, a mono value in ivory).
 */

/** The Companion's side padding: its header, sections and foot line up. */
export const COMPANION_X = "px-3.5";

/** The air under every section: 22px, the only thing between two sections. */
export const SECTION_SPACE = "pb-[22px]";

/** A section's title line: the title, then its meta at the right. */
export const SECTION_HEAD = "flex min-h-8 items-center gap-2 px-3.5";

/** A section's title: sans 12.5/600 in ivory. A label is not data, so not mono. */
export const SECTION_TITLE = "min-w-0 truncate text-[12.5px] font-semibold text-octo-ivory";

/** What a section is about right now, at its title's right: mono, mute, the
 *  part that truncates when the line is short. */
export const SECTION_META = "octo-tabular ml-auto min-w-0 truncate pl-2 font-mono text-[10.5px] text-octo-mute";

/** A section's body, padded like its title. */
export const SECTION_BODY = "px-3.5";

/** A 26px label/value row: the label in sans sage. */
export const ROW = "flex min-h-[26px] items-center gap-2 text-[12.5px] text-octo-sage";

/** A row's value: mono ivory at the right, truncating. */
export const ROW_VALUE = "octo-tabular ml-auto min-w-0 truncate font-mono text-[11.5px] text-octo-ivory";

/** A row that is a link: a quiet full-width button, `panel-2` under the
 *  pointer, its focus ring drawn inside it. */
export const ROW_BUTTON =
  "-mx-1.5 w-[calc(100%+12px)] rounded-control px-1.5 text-left transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass";

/** The current row of a list (the open chat, the viewed run): the raised
 *  `panel` card. */
export const ROW_CURRENT = "bg-octo-panel text-octo-ivory shadow-[var(--lift-soft)]";

/** The Companion's quiet icon button (a section's `+`, its open-room glyph). */
export const COMPANION_ICON_BTN =
  "flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass";
