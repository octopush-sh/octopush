import { PANE_LAYOUT_COUNT, evenRatios, paneGrid, type PaneLayout } from "../../stores/terminalLayoutStore";

interface Props {
  layout: PaneLayout;
  /** For three panes: the large pane on the left (`side`) or on top. */
  orientation?: "side" | "stacked";
  /** A slot to fill: the glyph then says where one pane sits in the layout
   *  (a session tab's slot glyph, the Show in pane picker's rows). */
  slot?: number;
  size?: number;
  className?: string;
}

/** The lines that split the frame, per layout (24×24, lucide's grid). */
function splits(layout: PaneLayout, orientation: "side" | "stacked"): string | null {
  switch (layout) {
    case "one":
      return null;
    case "two-side":
      return "M12 3v18";
    case "two-stacked":
      return "M3 12h18";
    case "three":
      return orientation === "side" ? "M12 3v18M12 12h9" : "M3 12h18M12 12v9";
    case "four":
      return "M12 3v18M3 12h18";
  }
}

/** Grid line → coordinate in the 24×24 box: the frame's edges and its middle. */
const LINE_AT: Record<number, number> = { 1: 3, 2: 12, 3: 21 };
/** How far a filled slot stays inside its cell's lines, in the box's units. */
const SLOT_INSET = 2;

/** The filled cell for `slot`: its area in `paneGrid`'s even layout, so the
 *  glyph and the panes on screen agree on where each slot is. */
function slotRect(layout: PaneLayout, orientation: "side" | "stacked", slot: number) {
  const count = PANE_LAYOUT_COUNT[layout];
  const side = layout === "two-side" ? "side" : layout === "two-stacked" ? "stacked" : orientation;
  const area = paneGrid(count, side, evenRatios(count)).areas[slot];
  if (!area) return null;
  const x0 = LINE_AT[area.column[0]] + SLOT_INSET;
  const x1 = LINE_AT[area.column[1]] - SLOT_INSET;
  const y0 = LINE_AT[area.row[0]] + SLOT_INSET;
  const y1 = LINE_AT[area.row[1]] - SLOT_INSET;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * One glyph per Run layout, drawn as the panes themselves: a frame and the
 * dividers inside it, in lucide's line style so it sits beside the role icons.
 * A single family rather than five unrelated icons, because the session
 * line's layout button shows whichever one is on screen. Given a `slot`, that
 * cell is filled: a mini-map of where one pane sits. Decorative: the button,
 * tab or menu row that holds it carries the name.
 */
export function PaneLayoutIcon({ layout, orientation = "side", slot, size = 13, className }: Props) {
  const d = splits(layout, orientation);
  const fill = slot === undefined ? null : slotRect(layout, orientation, slot);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-layout={layout}
      data-slot={fill ? slot : undefined}
      className={className}
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      {d && <path d={d} />}
      {fill && <rect data-fill {...fill} rx="1" fill="currentColor" stroke="none" />}
    </svg>
  );
}
