import { useState } from "react";
import { Copy, Download, Pencil } from "lucide-react";
import type { PipelineWithStages } from "../../lib/ipc";
import { copyCrewJson, exportCrewFile } from "../../lib/crew";
import { MENU_HEADER, MENU_ITEM } from "../../lib/menuStyles";
import { MenuSurface } from "../MenuSurface";
import { StageDots } from "./StageDots";

interface Props {
  pipeline: PipelineWithStages;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  /** Its tab stop in the crew radiogroup (one stop: the chosen ticket, or
   *  the last one the arrows reached). */
  tabIndex?: number;
  /** The radiogroup's handle on the ticket, for the arrow keys. */
  ticketRef?: (el: HTMLButtonElement | null) => void;
  onFocus?: () => void;
}

/** A compact, always-readable pipeline ticket in the launcher's crew rail
 *  (Atelier, refined, #1352 PR 7, spec §4.4): a 150px `panel` card with a soft
 *  hairline, a radio in the rail's radiogroup; the chosen one takes the
 *  brass-dim edge and the soft lift. Every crew reads at full ink (the
 *  depth-of-field dimming is dropped in the launcher).
 *  The name never collapses (fixed min-width, graceful truncate); the shape line
 *  hints at the flow; an `&` brass seal marks an Octopush original. The full
 *  description lives by the selected pipeline's flow, not crammed in here.
 *  Every row is `w-full min-w-0` and the card clips (`overflow-hidden`): some
 *  WebKit builds don't hand a flex `<button>`'s width down to its rows, so a
 *  long name would otherwise run over the next ticket (#312). The focus ring
 *  is the button's own box-shadow, which the clip doesn't touch. */
export function PipelineTicket({ pipeline, selected, onSelect, onEdit, tabIndex, ticketRef, onFocus }: Props) {
  const { id, name, isBuiltin } = pipeline.pipeline;
  const stages = [...pipeline.stages].sort((a, b) => a.position - b.position);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  return (
    <div
      className="group relative shrink-0"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      {menu && (
        <MenuSurface x={menu.x} y={menu.y} ariaLabel={`${name} options`} onDismiss={() => setMenu(null)}>
          <div className={MENU_HEADER}>{name}</div>
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => {
              setMenu(null);
              void exportCrewFile(id);
            }}
          >
            <Download size={12} aria-hidden /> Export crew…
          </button>
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => {
              setMenu(null);
              void copyCrewJson(id);
            }}
          >
            <Copy size={12} aria-hidden /> Copy crew as JSON
          </button>
        </MenuSurface>
      )}
      <button
        ref={ticketRef}
        type="button"
        role="radio"
        aria-checked={selected}
        tabIndex={tabIndex}
        onFocus={onFocus}
        onClick={onSelect}
        title={name}
        className={`flex w-[150px] flex-col gap-2 overflow-hidden rounded-pop border bg-octo-panel px-3 py-2.5 text-left transition-[color,border-color,box-shadow] duration-[var(--dur-quick)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass ${
          selected
            ? "border-[var(--brass-dim)] text-octo-ivory shadow-[var(--lift-soft)]"
            : "border-octo-hairline-soft text-octo-sage hover:border-octo-border-strong hover:text-octo-ivory"
        }`}
      >
        <div className="flex w-full min-w-0 items-center gap-1.5">
          {isBuiltin && (
            <span className="font-serif text-[13px] leading-none text-octo-brass" title="An Octopush original">
              &amp;
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{name}</span>
        </div>
        {/* Shape line — the universal micro-track in its neutral tone; the dot
            run clips while the stage count always stays legible. */}
        <div className="flex w-full min-w-0 items-center gap-1 font-mono text-[10px] text-octo-mute">
          <StageDots
            tone="shape"
            stages={stages.map((s) => ({ status: "pending", checkpoint: s.checkpoint }))}
            className="min-w-0 flex-1 overflow-hidden"
          />
          <span className="ml-1 shrink-0 whitespace-nowrap">{stages.length} {stages.length === 1 ? "stage" : "stages"}</span>
        </div>
      </button>
      <button
        type="button"
        onClick={onEdit}
        aria-label={`Edit ${name}`}
        title="Edit pipeline"
        className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-control bg-octo-panel text-octo-mute opacity-0 transition-[opacity,color,background-color] duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory focus:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-octo-brass group-hover:opacity-100"
      >
        <Pencil size={13} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}
