/**
 * The window bar's measured floor and shedding (#1352, #1354 review).
 *
 * The bar's grid is `minmax(var(--bar-left-floor), 1fr) auto minmax(0, 1fr)`:
 * the mode switcher sits at the window's centre while the centred share
 * holds the left track, and moves off centre only as far as the left track's
 * floor needs. The floor is read from the laid-out cluster, not guessed, so a
 * short cluster leaves the switcher centred and a long one never overlaps it.
 *
 * The cluster's optional atoms (`data-bar-optional`) are what the floor
 * leaves out. The room above the floor keeps them in a stated order and sheds
 * them in the reverse one: the **project** first (the status bar names it),
 * then the **ticket key** (the chip keeps its icon), then the word
 * "unstaged" and the **PR number** (**meta**), then the **branch value** (its
 * icon stays), which is kept only while it stays readable. The window-width rungs in styles.css still cap each of them;
 * the room only sheds earlier. What is shed never changes the floor it was
 * shed against, so there is no feedback and no flicker.
 */

/** One in-flow item of a flex row, as the floor sees it. */
export interface FloorItem {
  /** Its least width, in px: its width without its optional atoms, or its
   *  min-width when it is elastic. */
  floor: number;
  /** Its horizontal margins, in px (negative ones too). */
  margin: number;
  /** Room it takes at full reach beyond its width: a control that grows in
   *  on hover (the PR chip's Copy button), so hovering never overlaps. */
  reserve: number;
  /** A nested row (the identity cluster), whose floor is this item's. */
  row?: FloorRow;
}

/** A flex row: its own horizontal padding and borders, its gap, its items. */
export interface FloorRow {
  padding: number;
  gap: number;
  items: FloorItem[];
}

/** The least width a row takes: every item at its floor, every gap (a shed
 *  item still holds its slot) and every margin. */
export function rowFloor(row: FloorRow): number {
  let sum = row.padding + Math.max(0, row.items.length - 1) * row.gap;
  for (const item of row.items) {
    sum += (item.row ? rowFloor(item.row) : item.floor) + item.margin + item.reserve;
  }
  return sum;
}

/** The optional atoms, in the order the room keeps them: the last one is
 *  the first to go. */
export const OPTIONAL_ORDER = ["branch", "meta", "ticket", "project"] as const;
export type Optional = (typeof OPTIONAL_ORDER)[number];

/** Which optional atoms the room keeps. They are kept in `OPTIONAL_ORDER`
 *  while the room holds their needs added up; the first that doesn't fit is
 *  shed with every one after it, so the ladder never skips a rung. A need of
 *  0 is an atom that isn't there. */
export function keptByRoom(room: number, needs: Partial<Record<Optional, number>>): Set<Optional> {
  const kept = new Set<Optional>();
  let used = 0;
  for (const atom of OPTIONAL_ORDER) {
    used += needs[atom] ?? 0;
    // Half a pixel of slack for sub-pixel layout, so a fit doesn't flicker.
    if (room + 0.5 < used) break;
    kept.add(atom);
  }
  return kept;
}

const px = (v: string | null | undefined): number => {
  const n = parseFloat(v ?? "");
  return Number.isFinite(n) ? n : 0;
};

/** An element's layout width, border box, in px. Not its bounding rect: the
 *  atoms enter with a scale (`octo-pop-in`), and a transform resizes the rect
 *  without resizing the box, so the observers would never correct a floor
 *  read mid-entrance. */
function boxWidth(el: Element): number {
  const s = getComputedStyle(el);
  const w = parseFloat(s.width);
  if (!Number.isFinite(w)) return el instanceof HTMLElement ? el.offsetWidth : 0;
  return s.boxSizing === "content-box"
    ? w + px(s.paddingLeft) + px(s.paddingRight) + px(s.borderLeftWidth) + px(s.borderRightWidth)
    : w;
}

/** What an optional atom inside an item takes now: its width, its margins
 *  and the gap before it. A shed rung's negative margin eats that gap, so a
 *  shed atom takes nothing, and the item's width less this is its floor at
 *  every frame of the collapse. */
function optionalTake(atom: Element): number {
  const s = getComputedStyle(atom);
  const gap = atom.parentElement ? px(getComputedStyle(atom.parentElement).columnGap) : 0;
  return boxWidth(atom) + px(s.marginLeft) + px(s.marginRight) + gap;
}

/** Reads a flex row of the bar from the DOM. An optional item counts as
 *  nothing (it keeps its slot); an item holding optional atoms counts
 *  without them; the branch fact counts as its icon box (`factMin`). */
export function readRow(el: Element, factMin: number): FloorRow {
  const style = getComputedStyle(el);
  const items: FloorItem[] = [];
  for (const child of Array.from(el.children)) {
    const s = getComputedStyle(child);
    if (s.display === "none" || s.position === "absolute" || s.position === "fixed") continue;
    const margin = px(s.marginLeft) + px(s.marginRight);
    if (child.classList.contains("octo-header")) {
      items.push({ floor: 0, margin, reserve: 0, row: readRow(child, factMin) });
      continue;
    }
    if (child.hasAttribute("data-bar-optional")) {
      items.push({ floor: 0, margin: 0, reserve: 0 });
      continue;
    }
    if (child.classList.contains("octo-prov")) {
      items.push({ floor: factMin, margin, reserve: 0 });
      continue;
    }
    let width = boxWidth(child);
    for (const atom of Array.from(child.querySelectorAll("[data-bar-optional]"))) width -= optionalTake(atom);
    // An elastic item stops at its min-width; `auto` is its content, so it
    // counts whole.
    const elastic = Number(s.flexShrink) > 0 && s.minWidth !== "auto";
    const floor = elastic ? Math.min(px(s.minWidth), width) : width;
    let reserve = 0;
    for (const grow of Array.from(child.querySelectorAll("[data-bar-reserve]"))) {
      reserve += Math.max(0, px(grow.getAttribute("data-bar-reserve")) - boxWidth(grow));
    }
    items.push({ floor: Math.max(0, floor), margin, reserve });
  }
  return {
    padding: px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth),
    gap: px(style.columnGap),
    items,
  };
}

/** What each optional atom needs to be kept: its whole content (a collapsed
 *  rung's scrollWidth still holds it), the gap before it, and, for the
 *  branch value, its readable minimum read off its hidden probe (8ch, or the
 *  pinned tail, a head character and the ellipsis for a split branch;
 *  `branchFloorChars`). */
function readNeeds(track: Element, projectMax: number): Partial<Record<Optional, number>> {
  const needs: Partial<Record<Optional, number>> = {};
  for (const atom of Array.from(track.querySelectorAll("[data-bar-optional]"))) {
    const kind = atom.getAttribute("data-bar-optional") as Optional;
    const gap = atom.parentElement && !atom.parentElement.classList.contains("octo-header")
      ? px(getComputedStyle(atom.parentElement).columnGap)
      : 0;
    let need: number;
    if (kind === "branch") {
      const probe = atom.closest(".octo-prov")?.querySelector(".octo-bar-branch-probe");
      need = probe ? boxWidth(probe) : 0;
    } else if (kind === "project") {
      const inner = atom.firstElementChild;
      need = inner ? Math.min(inner.scrollWidth, projectMax) : 0;
    } else {
      need = atom.scrollWidth;
    }
    needs[kind] = (needs[kind] ?? 0) + need + gap;
  }
  return needs;
}

/**
 * One pass over the bar: sets the left track's floor on the grid, then sheds
 * the optional atoms the room above it can't hold (`data-shed-<atom>` on the
 * grid) and gives a kept branch value its readable minimum
 * (`--bar-branch-need`, added to the fact's min-width, so flex takes the
 * rest from the name). Returns the floor.
 */
export function measureBar(grid: HTMLElement, track: HTMLElement): number {
  const vars = getComputedStyle(grid);
  const factMin = px(vars.getPropertyValue("--bar-fact-min")) || 32;
  const projectMax = px(vars.getPropertyValue("--bar-project-max")) || Infinity;
  // Rounded up, less a hair of floating noise from the sums of fractional
  // widths, so the same layout always reads the same floor.
  const floor = Math.ceil(rowFloor(readRow(track, factMin)) - 0.05);
  if (grid.style.getPropertyValue("--bar-left-floor") !== `${floor}px`) {
    grid.style.setProperty("--bar-left-floor", `${floor}px`);
  }
  // Read after the floor is set: the track is max(floor, the centred share).
  const room = boxWidth(track) - floor;
  const needs = readNeeds(track, projectMax);
  const kept = keptByRoom(room, needs);
  for (const atom of OPTIONAL_ORDER) grid.toggleAttribute(`data-shed-${atom}`, !kept.has(atom));
  const branchNeed = kept.has("branch") ? `${Math.ceil(needs.branch ?? 0)}px` : "0px";
  if (grid.style.getPropertyValue("--bar-branch-need") !== branchNeed) {
    grid.style.setProperty("--bar-branch-need", branchNeed);
  }
  return floor;
}
