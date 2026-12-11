import { slotName, type PaneLayout } from "../../stores/terminalLayoutStore";
import { MENU_ITEM } from "../../lib/menuStyles";
import { tourId } from "../../lib/tour/ids";
import { PaneLayoutIcon } from "../icons/PaneLayoutIcon";
import { switcherRowClass } from "./SwitcherFrame";

/** A menu row's right-hand hint: a shortcut, or how else to get there. */
export const MENU_HINT = "ml-auto shrink-0 pl-3 text-[10.5px] text-octo-mute";

/** What a pane pick does, in a line under (or over) the rows. */
export function paneNote(sessionLabel: string): string {
  return `${sessionLabel} takes the pane you pick; the session there keeps running.`;
}

interface Props {
  /** The name of the session that takes the pane. */
  sessionLabel: string;
  /** The grid's panes, in slot order (empty seats are null). */
  slots: readonly (string | null)[];
  layout: PaneLayout;
  orientation: "side" | "stacked";
  labelOf: (id: string) => string;
  onPick: (slot: number) => void;
  /** The switcher's step: rows are listbox options and this one is the
   *  keyboard's. Absent, they are menu items (Show in pane…). */
  selected?: number;
  onSelect?: (slot: number) => void;
}

/**
 * Which pane of the grid a session takes: one row per slot, in reading order,
 * each a mini-map of the layout with that slot filled, the session the pane
 * shows now (or *Empty seat*) and where the pane is. Shared by Show in pane…
 * (a menu under a tab) and the pairing switcher's second step (⌘D, ⌥⏎ with
 * four panes full), so the two ask the same question the same way.
 */
export function PaneRows({ sessionLabel, slots, layout, orientation, labelOf, onPick, selected, onSelect }: Props) {
  const listed = selected !== undefined;
  return (
    <>
      {slots.map((id, i) => {
        const where = slotName(slots.length, orientation, i) ?? "";
        const name = id === null ? "Empty seat" : labelOf(id);
        return (
          <button
            key={i}
            type="button"
            role={listed ? "option" : "menuitem"}
            aria-selected={listed ? i === selected : undefined}
            data-testid={`pane-picker-slot-${i}`}
            data-tour={listed && i === 0 ? tourId("run-pair-pane") : undefined}
            title={
              id === null
                ? `Show ${sessionLabel} in the empty ${where} seat`
                : `Show ${sessionLabel} in the ${where} pane · ${name} keeps running`
            }
            className={listed ? switcherRowClass(i === selected) : MENU_ITEM}
            onMouseEnter={onSelect ? () => onSelect(i) : undefined}
            onClick={() => onPick(i)}
          >
            <PaneLayoutIcon layout={layout} orientation={orientation} slot={i} className="shrink-0" />
            <span className="min-w-0 truncate">{name}</span>
            <span className={MENU_HINT}>{where}</span>
          </button>
        );
      })}
    </>
  );
}
