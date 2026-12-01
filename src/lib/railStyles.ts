/**
 * The rail's own chrome (Atelier, refined, #1352, spec §3.4), shared by the
 * workspace rail, its mission groups and its project groups.
 *
 * Every line of the rail (a project line, a mission row, a group header) is a
 * 6px card on the rail's `bg`: no ground at rest, `panel-2` under the pointer,
 * and `panel` + `--lift-soft` for the active mission. No border anywhere.
 */

/** A line of the rail. The one focus ring (spec §5) is drawn on the line when
 *  its own control (`RAIL_PRIMARY`) has keyboard focus, and inside it: the
 *  rail's folds clip anything drawn outside a line (`.octo-rail-line` in
 *  `styles.css`). */
export const RAIL_LINE =
  "octo-rail-line rounded-control transition-[background-color,box-shadow] duration-[var(--dur-quick)] ease-[var(--ease-octo)]";

/** The control a line stands for (the fold button of a project or group line,
 *  a mission's monogram and name): it draws no ring of its own, the line does. */
export const RAIL_PRIMARY = "octo-rail-primary focus-visible:outline-none";

/** A line under the pointer (and a selected mission row). */
export const RAIL_HOVER = "hover:bg-octo-panel-2";

/** The active mission's row (and the slim rail's active cell): the one raised
 *  card in the rail, with its short brass edge inside its left side
 *  (`IdentityEdge`); nothing in the rail draws across it. */
export const RAIL_ACTIVE = "bg-octo-panel shadow-[var(--lift-soft)]";

/** The rail's quiet icon button, sized per use: mute, ivory under the pointer.
 *  Its focus ring is drawn inside it, for the same reason as the line's. */
export const RAIL_ICON_BTN =
  "flex shrink-0 items-center justify-center rounded-control text-octo-mute transition-[color,background-color,opacity] duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-ivory focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass";
