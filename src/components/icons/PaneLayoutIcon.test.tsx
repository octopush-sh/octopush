import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { PaneLayoutIcon } from "./PaneLayoutIcon";
import type { PaneLayout } from "../../stores/terminalLayoutStore";

/** The filled cell's box, as `[x, y, width, height]`, or null when none. */
function fill(layout: PaneLayout, slot: number, orientation: "side" | "stacked" = "side") {
  const { container } = render(<PaneLayoutIcon layout={layout} orientation={orientation} slot={slot} />);
  const rect = container.querySelector("rect[data-fill]");
  if (!rect) return null;
  return ["x", "y", "width", "height"].map((a) => Number(rect.getAttribute(a)));
}

describe("PaneLayoutIcon — the slot glyph's fill (slotRect)", () => {
  it("fills each cell 2 units inside its lines (frame 3–21, dividers at 12)", () => {
    expect(fill("one", 0)).toEqual([5, 5, 14, 14]);
    expect(fill("two-side", 0)).toEqual([5, 5, 5, 14]);
    expect(fill("two-side", 1)).toEqual([14, 5, 5, 14]);
    expect(fill("two-stacked", 0)).toEqual([5, 5, 14, 5]);
    expect(fill("two-stacked", 1)).toEqual([5, 14, 14, 5]);
    expect(fill("four", 0)).toEqual([5, 5, 5, 5]);
    expect(fill("four", 1)).toEqual([14, 5, 5, 5]);
    expect(fill("four", 2)).toEqual([5, 14, 5, 5]);
    expect(fill("four", 3)).toEqual([14, 14, 5, 5]);
  });

  it("follows the orientation for three: the large slot on the left, or on top", () => {
    expect(fill("three", 0, "side")).toEqual([5, 5, 5, 14]);
    expect(fill("three", 1, "side")).toEqual([14, 5, 5, 5]);
    expect(fill("three", 2, "side")).toEqual([14, 14, 5, 5]);
    expect(fill("three", 0, "stacked")).toEqual([5, 5, 14, 5]);
    expect(fill("three", 1, "stacked")).toEqual([5, 14, 5, 5]);
    expect(fill("three", 2, "stacked")).toEqual([14, 14, 5, 5]);
  });

  it("fills nothing without a slot, or for a slot the layout doesn't have", () => {
    const { container } = render(<PaneLayoutIcon layout="four" />);
    expect(container.querySelector("rect[data-fill]")).toBeNull();
    expect(container.querySelector("svg")).not.toHaveAttribute("data-slot");
    expect(fill("two-side", 2)).toBeNull();
  });

  it("fills in the glyph's ink, with no stroke of its own", () => {
    const { container } = render(<PaneLayoutIcon layout="four" slot={1} />);
    const rect = container.querySelector("rect[data-fill]");
    expect(rect).toHaveAttribute("fill", "currentColor");
    expect(rect).toHaveAttribute("stroke", "none");
    expect(container.querySelector("svg")).toHaveAttribute("data-slot", "1");
  });
});
