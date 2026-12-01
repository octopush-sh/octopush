/**
 * The Direct run view's and the builder's one grammar (Atelier, refined,
 * #1352 PR 8, spec §4.4 and §3): what the run header, the stage cards, the
 * focus pane, the ledger line, the decision card and the builder share.
 *
 * The canvas sits on the window's ground. What you work on is a `panel` card
 * with a 12px corner and the soft hairline; the stage cards and the builder's
 * nodes are small cards (10px). Labels are the label voice, data is mono, and
 * brass is left for the gate and loop glyphs, the chosen thing and the one
 * beacon.
 */
import { FOCUS_RING } from "../components/controls/Button";

/** A card on the canvas: `panel`, the soft hairline, a 12px corner, the soft
 *  lift (the focus pane, the decision card). */
export const DIRECT_CARD =
  "rounded-card border border-octo-hairline-soft bg-octo-panel shadow-[var(--lift-soft)]";

/** A small card (the stage cards, the builder's nodes and palette): 10px. */
export const DIRECT_SMALL_CARD = "rounded-pop border bg-octo-panel";

/** The spec's icon button (§3.8: 28px, mute, `panel-2` under the pointer)
 *  for a native `<button>` that can be natively disabled (a hidden run
 *  control, a chevron at its scroll edge): no hover while off. `danger`
 *  turns its ink rouge under the pointer (Abort). */
export function iconButtonClass(disabled: boolean, danger = false): string {
  const frame = `inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-octo-mute transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] ${FOCUS_RING}`;
  if (disabled) return `${frame} cursor-not-allowed opacity-45`;
  return `${frame} hover:bg-octo-panel-2 ${danger ? "hover:text-octo-rouge" : "hover:text-octo-ivory"}`;
}

/** A field on a card or in a sheet (a feedback note, an answer, the
 *  inspector's inputs): the control's `border-strong` edge (3:1) on the
 *  window's ground, a 6px corner, brass while focused. */
export const DIRECT_FIELD =
  "rounded-control border border-octo-border-strong bg-octo-bg text-octo-ivory outline-none transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] placeholder:text-octo-mute focus:border-octo-brass";

/** A sheet's panel for a dialog of the run view (abort, discard, keep what
 *  exists, edit a stage): `panel`, the strong hairline, a 14px corner, the
 *  float lift. The caller sets its width. */
export const DIRECT_SHEET =
  "max-w-[calc(100vw-32px)] rounded-sheet border border-octo-hairline bg-octo-panel p-6 shadow-[var(--lift-float)]";

/** A status-tinted ghost button: the ghost geometry, in amber (a caution's
 *  Resume) or rouge (an override past a guard, a destructive confirm). Status
 *  colours only mean status; they never stand in for brass. */
export function toneButtonClass(tone: "warning" | "rouge"): string {
  const ink =
    tone === "warning"
      ? "border-octo-warning text-octo-warning hover:bg-[var(--warning-ghost)]"
      : "border-[var(--rouge-border)] text-octo-rouge hover:bg-[var(--rouge-ghost)]";
  return `inline-flex h-7 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-control border px-2.5 font-sans text-[12.5px] font-medium transition-[color,background-color,border-color] duration-[var(--dur-quick)] ease-[var(--ease-octo)] disabled:cursor-not-allowed disabled:opacity-45 ${FOCUS_RING} ${ink}`;
}
