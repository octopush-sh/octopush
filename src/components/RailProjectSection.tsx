import { useEffect, useRef, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { DRAGGED_BLOCK, useFollowPointer, type RailTopData } from "../lib/railDnd";
import { sectionDragId, sectionHeadId } from "../lib/railGroups";
import { tourId } from "../lib/tour/ids";
import type { Group } from "../lib/types";
import { useRailGroupUi } from "../stores/railGroupUiStore";
import { HighlightedLabel, matchRange } from "./primitives/HighlightedLabel";
import { GroupNameInput, groupHeaderKeyDown, groupMarkColor, type GroupAttention } from "./RailMissionGroup";
import { RAIL_HOVER, RAIL_LINE, RAIL_PRIMARY } from "../lib/railStyles";

/**
 * A project group in the workspace rail: a section of the top level
 * (design-system §8, "Rail groups").
 *
 * Its signature is a label (`.octo-label`: sans caps, the label voice of
 * Atelier, refined, #1352) with air above it, and nothing else: its projects
 * are not indented and it draws no guide, so it can never be read as a
 * mission group (an always-visible chevron, a sans name and an indented run
 * beside a guide). The section's end is drawn by whatever follows it: the
 * next section's label, or the closing hairline a loose project takes when it
 * comes right after a section (`WorkspaceRail`), the one line the rail draws
 * between blocks.
 *
 * The group's tint colours the fold chevron, which shows on hover, on focus
 * and while folded. A project's hexagon takes it too, only when the project
 * has no tint of its own (the rail decides that; see `projectMarkColor`).
 */

const EASE = "ease-[cubic-bezier(0.2,0.8,0.3,1)]";

/** The air above the section's label: the label opens a new block, so it
 *  needs room, not a line. A group above already ends with its own foot; a
 *  project's last row needs a little more. */
const LEAD = {
  first: "mt-0",
  "after-project": "mt-3",
  "after-section": "mt-2",
} as const;

/** The label's type: the label voice (`.octo-label`). Also the type of the
 *  cue a dragged project shows ("Into …" / "Out of …"). */
export const EYEBROW = "octo-label leading-none";

interface Props {
  group: Group;
  /** Every project of the group (not only the ones a filter shows). */
  projectCount: number;
  /** What stands above it in the rail, which sets the air above its label:
   *  nothing (`first`), a loose project (`after-project`) or another group. */
  lead: "first" | "after-project" | "after-section";
  /** Folded right now (always false while a filter is typed). */
  folded: boolean;
  /** False while a filter holds everything open. */
  canFold: boolean;
  /** The live filter query, to wash a hit inside the name. */
  q: string;
  /** The active mission is in one of its projects. While the section is
   *  folded its name reads in ivory, the cue a project's line gives. */
  holdsActive: boolean;
  /** Set only while folded: the beacon or a static dot the header carries
   *  for the missions it hides. */
  attention: GroupAttention;
  /** The section can be dragged as one unit and projects dropped on it. */
  dragEnabled: boolean;
  /** The project being dragged would join this group if dropped now: its
   *  header takes the accepting wash. Decided by the rail from the same
   *  resolution as the drop and as the dragged block's cue. */
  accepting: boolean;
  hitClassName: string;
  onToggle: () => void;
  /** Open the header's menu. `fromKeyboard`: it was asked for with ⇧F10 or
   *  the context-menu key, so the header wants the focus back when it closes. */
  onContextMenu: (x: number, y: number, fromKeyboard?: boolean) => void;
  /** The section's projects. */
  children: ReactNode;
}

export function RailProjectSection({
  group,
  projectCount,
  lead,
  folded,
  canFold,
  q,
  holdsActive,
  attention,
  dragEnabled,
  accepting,
  hitClassName,
  onToggle,
  onContextMenu,
  children,
}: Props) {
  const renaming = useRailGroupUi((s) => s.renamingId === group.id);
  const headerRef = useRef<HTMLButtonElement | null>(null);

  // The whole section is one block of the top-level list: dragged by its
  // header, it moves with its projects.
  const unit = useSortable({
    id: sectionDragId(group.id),
    data: { type: "section", groupId: group.id } satisfies RailTopData,
    disabled: !dragEnabled || renaming,
  });
  const shown = useFollowPointer(sectionDragId(group.id), unit.isDragging, unit.transform);
  // Its header is where a project is dropped to join it.
  const head = useDroppable({
    id: sectionHeadId(group.id),
    data: { type: "section-head", groupId: group.id } satisfies RailTopData,
    disabled: !dragEnabled,
  });
  const { active } = useDndContext();
  const dragged = active?.data.current as Partial<RailTopData> | undefined;

  // One of this group's own projects is being dragged. Its block moves by a
  // transform and may leave the group's box (that is how it is dragged out),
  // so the fold's clipping is lifted meanwhile: clipped, the block would
  // vanish the moment it crossed the group's edge. The group is open then (a
  // folded group's projects cannot be grabbed), so nothing needs the clip.
  // The group is raised too: its entrance (`octo-fade-in`, filled) makes it a
  // stacking context, which would hold its dragged project's `z-10` inside
  // it, and every later block of the rail would paint over the project.
  const holdsDragged = dragged?.type === "project" && dragged.sectionId === group.id;

  // After a rename ends, the header gets the focus back (the input held it).
  const wasRenaming = useRef(false);
  useEffect(() => {
    if (wasRenaming.current && !renaming) headerRef.current?.focus({ preventScroll: true });
    wasRenaming.current = renaming;
  }, [renaming]);

  const empty = projectCount === 0;
  const hit = matchRange(group.name, q);
  const startRename = () => useRailGroupUi.getState().startRename(group.id);
  const openMenuAtHeader = () => {
    const r = headerRef.current?.getBoundingClientRect();
    if (r) onContextMenu(r.left + 24, r.bottom, true);
  };

  return (
    <div
      ref={unit.setNodeRef}
      data-testid={`rail-section-${group.id}`}
      data-rail-section={group.id}
      data-dragging={unit.isDragging || undefined}
      // Dragged, it is an opaque, lifted surface that occludes the blocks it
      // passes, its content at full strength.
      className={`octo-fade-in flex flex-col pb-1 ${LEAD[lead]} ${
        unit.isDragging ? DRAGGED_BLOCK : holdsDragged ? "relative z-10" : ""
      }`}
      style={{
        transform: shown,
        transition: unit.transition,
      }}
    >
      <div
        ref={head.setNodeRef}
        onPointerDown={unit.listeners?.onPointerDown as React.PointerEventHandler<HTMLDivElement> | undefined}
        data-tour="rail-section-header"
        className={`group/shead relative flex h-[26px] items-center gap-2 pl-1.5 pr-1 ${RAIL_LINE} ${
          accepting ? "bg-[var(--brass-ghost)]" : RAIL_HOVER
        }`}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onContextMenu(e.clientX, e.clientY);
        }}
      >
        {renaming ? (
          <GroupNameInput group={group} typeClassName={EYEBROW} />
        ) : (
          <button
            ref={headerRef}
            type="button"
            data-rail-group-header={group.id}
            aria-expanded={!folded}
            title={`${group.name} · double-click to rename · right-click for options`}
            onClick={() => {
              if (canFold) onToggle();
            }}
            onDoubleClick={startRename}
            onKeyDown={(e) =>
              groupHeaderKeyDown(e, { canFold, folded, onToggle, onRename: startRename, onMenu: openMenuAtHeader })
            }
            className={`flex h-full min-w-0 flex-1 items-center text-left ${RAIL_PRIMARY}`}
          >
            <span
              data-testid="rail-section-name"
              // Mute at rest, like every label. Folded over the active
              // mission it is ivory: with the row and its project out of
              // sight, the header says where you are.
              className={`min-w-0 flex-1 truncate ${EYEBROW} transition-colors duration-[var(--dur-quick)] ${
                folded && holdsActive ? "text-octo-ivory" : "text-octo-mute group-hover/shead:text-octo-sage"
              }`}
            >
              {hit ? (
                <HighlightedLabel label={group.name} match={hit} className={hitClassName} testId="rail-hit" />
              ) : (
                group.name
              )}
            </span>
            {attention && <span className="sr-only"> — needs attention</span>}
          </button>
        )}

        {/* Aggregates — only while folded (a count visible in the list is
            never repeated in a header). `empty` always shows: there is no
            list to read it from. Kept mounted so folding fades them in. */}
        <span
          data-testid="rail-section-aggregates"
          aria-hidden={!(folded || empty)}
          inert={!(folded || empty)}
          className={`octo-tabular flex shrink-0 items-center gap-1.5 overflow-hidden whitespace-nowrap font-mono text-[10px] leading-none text-octo-mute transition-[max-width,opacity] duration-[220ms] ${EASE} ${
            folded || empty ? "max-w-[120px] opacity-100" : "pointer-events-none max-w-0 opacity-0"
          }`}
        >
          {empty ? (
            <span>empty</span>
          ) : (
            <>
              <span>
                {projectCount} {projectCount === 1 ? "project" : "projects"}
              </span>
              {attention === "dot" && (
                <span
                  role="img"
                  aria-label="Needs your attention"
                  title="Needs your attention"
                  className="h-[5px] w-[5px] rounded-full bg-octo-brass"
                />
              )}
            </>
          )}
        </span>

        {/* The fold chevron, in the group's tint: decoration for the pointer
            (the header button is the one fold control), shown on hover, on
            focus and while folded. Folded over the beacon's workspace, it
            carries the pulse. */}
        {!renaming && (
          <span
            aria-hidden
            data-testid="rail-section-chevron"
            title={canFold ? `${folded ? "Expand" : "Collapse"} ${group.name}` : undefined}
            onClick={() => {
              if (canFold) onToggle();
            }}
            className={`flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-control transition-opacity duration-[var(--dur-quick)] ${
              attention === "beacon" ? "rail-beacon animate-attention-pulse" : ""
            } ${folded ? "opacity-100" : "opacity-0 group-focus-within/shead:opacity-100 group-hover/shead:opacity-100"}`}
            style={{ color: groupMarkColor(group, "var(--color-octo-mute)") }}
          >
            <ChevronDown
              size={12}
              className={`transition-transform duration-[280ms] ${EASE} ${folded ? "-rotate-90" : ""}`}
            />
          </span>
        )}
      </div>

      {/* The projects — the grid-rows 0fr↔1fr collapse idiom. */}
      <div
        aria-hidden={folded}
        inert={folded}
        data-testid="rail-section-fold"
        className={`grid transition-[grid-template-rows,opacity] duration-[280ms] ${EASE} ${
          holdsDragged ? "overflow-visible" : "overflow-hidden"
        }`}
        style={{
          gridTemplateColumns: "minmax(0, 1fr)",
          gridTemplateRows: folded ? "0fr" : "1fr",
          opacity: folded ? 0 : 1,
        }}
      >
        <div className={`min-h-0 ${holdsDragged ? "overflow-visible" : "overflow-hidden"}`}>
          <div
            data-tour={empty ? undefined : tourId("rail-section-projects")}
            className={`flex flex-col ${empty ? "" : "pb-1"}`}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
