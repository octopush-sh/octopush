import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, GitPullRequest, Plus } from "lucide-react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { cancelNewGroup } from "../lib/groupActions";
import { PALE_TINTS, TINTS } from "../lib/monogram";
import { tourId } from "../lib/tour/ids";
import type { Group } from "../lib/types";
import type { RailDragSubject, RailDropTarget } from "../lib/railGroups";
import { useGroupsStore } from "../stores/groupsStore";
import { useRailGroupUi } from "../stores/railGroupUiStore";
import { HighlightedLabel, matchRange } from "./primitives/HighlightedLabel";
import { RAIL_HOVER, RAIL_ICON_BTN, RAIL_LINE, RAIL_PRIMARY } from "../lib/railStyles";

/**
 * A mission group in the workspace rail: a folder inside one project
 * (design-system §8, "Workspace rail — the index", rule 8).
 *
 * Its signature is two marks and nothing else: a chevron that is always
 * visible, standing in the monogram column, and a 1px guide beside its
 * members, which are indented 14px. The guide starts under the chevron and
 * stops at the last member, so where the group ends is drawn, and the next
 * loose mission returns to the outer alignment. The group's tint colours
 * those two marks only. A mission's monogram is never recoloured, and the
 * rows' 2px state edge stays at the left of their cards, outside the guide.
 * Its name is sans 12.5/500 (Atelier, refined, #1352): a name, not data, and
 * not the caps label a project group wears.
 */

const EASE = "ease-[cubic-bezier(0.2,0.8,0.3,1)]";

/** The colour of a group's two marks: its tint, or `fallback` when it has none.
 *  A pale tint goes through its per-theme ink, which stays visible on a light
 *  ground (`PALE_TINTS`). */
export function groupMarkColor(group: Pick<Group, "tint">, fallback: string): string {
  if (!group.tint) return fallback;
  const { accent } = TINTS[group.tint];
  return PALE_TINTS.includes(group.tint) ? `var(--tint-mark-${group.tint}, ${accent})` : accent;
}

/** What a folded group's header says about the members it hides. */
export type GroupAttention = "beacon" | "dot" | null;

/**
 * The keys a group header answers, at both scopes (a mission group's folder
 * header and a project group's eyebrow): `F2` renames, `←` folds and `→`
 * unfolds as in a tree, `⇧F10` or the context-menu key opens its menu.
 */
export function groupHeaderKeyDown(
  e: React.KeyboardEvent,
  header: { canFold: boolean; folded: boolean; onToggle: () => void; onRename: () => void; onMenu: () => void },
) {
  if (e.key === "F2") {
    e.preventDefault();
    header.onRename();
  } else if (e.key === "ArrowLeft" && header.canFold && !header.folded) {
    e.preventDefault();
    header.onToggle();
  } else if (e.key === "ArrowRight" && header.canFold && header.folded) {
    e.preventDefault();
    header.onToggle();
  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
    e.preventDefault();
    header.onMenu();
  }
}

interface Props {
  group: Group;
  /** Every member of the group (not only the ones a filter shows). */
  memberCount: number;
  /** Folded right now (always false while a filter is typed). */
  folded: boolean;
  /** False while a filter holds everything open: the header stops toggling
   *  and the stored fold is left alone. */
  canFold: boolean;
  /** The live filter query, to wash a hit inside the name. */
  q: string;
  /** A member has an open pull request. */
  hasOpenPr: boolean;
  /** The active mission is a member. While the group is folded its name
   *  reads in ivory, the cue a project's line gives for the same fact. */
  holdsActive: boolean;
  /** Set only while folded: the beacon or a static dot the header carries
   *  for its hidden members. */
  attention: GroupAttention;
  /** Missions can be dropped on this group and its header dragged. */
  dragEnabled: boolean;
  /** What the pointer is dragging in the rail right now, if anything. */
  dragging: RailDragSubject | null;
  hitClassName: string;
  onToggle: () => void;
  /** Open the header's menu. `fromKeyboard`: it was asked for with ⇧F10 or
   *  the context-menu key, so the header wants the focus back when it closes. */
  onContextMenu: (x: number, y: number, fromKeyboard?: boolean) => void;
  /** Start a new mission in this group. Left out where the flow is not wired. */
  onNewMission?: () => void;
  /** The group's mission rows. */
  children: ReactNode;
}

export function RailMissionGroup({
  group,
  memberCount,
  folded,
  canFold,
  q,
  hasOpenPr,
  holdsActive,
  attention,
  dragEnabled,
  dragging,
  hitClassName,
  onToggle,
  onContextMenu,
  onNewMission,
  children,
}: Props) {
  const renaming = useRailGroupUi((s) => s.renamingId === group.id);
  const headerRef = useRef<HTMLButtonElement | null>(null);
  const projectId = group.projectId ?? "";

  const drop = useDroppable({
    id: `group:${group.id}`,
    data: { type: "group", groupId: group.id, projectId } satisfies RailDropTarget,
    disabled: !dragEnabled,
  });
  const drag = useDraggable({
    id: `group-drag:${group.id}`,
    data: { type: "group", groupId: group.id, projectId } satisfies RailDragSubject,
    disabled: !dragEnabled || renaming,
  });
  // A drop here would change something: a mission that is not already a
  // member, or a sibling group taking this one's place.
  const accepts =
    drop.isOver &&
    dragging !== null &&
    dragging.projectId === projectId &&
    dragging.groupId !== group.id;

  // After a rename ends, the header gets the focus back (the input held it).
  const wasRenaming = useRef(false);
  useEffect(() => {
    if (wasRenaming.current && !renaming) headerRef.current?.focus({ preventScroll: true });
    wasRenaming.current = renaming;
  }, [renaming]);

  const empty = memberCount === 0;
  const markColor = groupMarkColor(group, "var(--color-octo-mute)");
  const guideColor = groupMarkColor(group, "var(--color-octo-border-strong)");
  const hit = matchRange(group.name, q);
  const startRename = () => useRailGroupUi.getState().startRename(group.id);
  const openMenuAtHeader = () => {
    const r = headerRef.current?.getBoundingClientRect();
    if (r) onContextMenu(r.left + 24, r.bottom, true);
  };

  const chevron = (
    <span
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded ${
        attention === "beacon" ? "rail-beacon animate-attention-pulse" : ""
      }`}
      style={{ color: markColor }}
    >
      <ChevronDown
        size={12}
        aria-hidden
        className={`transition-transform duration-[280ms] ${EASE} ${folded ? "-rotate-90" : ""}`}
      />
    </span>
  );

  return (
    <div
      ref={drop.setNodeRef}
      data-testid={`rail-group-${group.id}`}
      data-rail-group={group.id}
      className={`octo-fade-in relative mb-1.5 mt-0.5 flex flex-col ${drag.isDragging ? "opacity-40" : ""}`}
    >
      <div
        ref={drag.setNodeRef}
        onPointerDown={drag.listeners?.onPointerDown as React.PointerEventHandler<HTMLDivElement> | undefined}
        data-tour="rail-group-header"
        // A line of the rail, aligned with the mission rows: the chevron
        // stands in their monogram column.
        className={`group/ghead relative ml-2.5 flex h-7 items-center gap-2 pl-2.5 pr-2 ${RAIL_LINE} ${
          accepts ? "bg-[var(--brass-ghost)]" : RAIL_HOVER
        }`}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onContextMenu(e.clientX, e.clientY);
        }}
      >
        {renaming ? (
          <>
            {chevron}
            <GroupNameInput group={group} />
          </>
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
            className={`flex h-full min-w-0 flex-1 items-center gap-2 text-left ${RAIL_PRIMARY}`}
          >
            {chevron}
            <span
              data-testid="rail-group-name"
              // Sage at rest. Folded over the active mission it is ivory, as
              // a project's name is for the project that holds it: with the
              // active row out of sight, the header says where you are. Open,
              // the row itself says so and the header stays as designed.
              className={`min-w-0 flex-1 truncate text-[12.5px] font-medium leading-none transition-colors duration-[var(--dur-quick)] group-hover/ghead:text-octo-ivory ${
                folded && holdsActive ? "text-octo-ivory" : "text-octo-sage"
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

        {/* The tail holds the aggregates and the "+". It has no gap of its
            own, so a hidden "+" costs nothing and the aggregates end on the
            same right edge as the rows' meta. */}
        <div className="flex shrink-0 items-center">
        {/* Aggregates — only while folded (a count visible in the list is
            never repeated in a header). `empty` is the exception: there is no
            list to read it from, so it always shows. Kept mounted so folding
            fades them in; they take no width while hidden. */}
        <span
          data-testid="rail-group-aggregates"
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
              <span title={`${memberCount} mission${memberCount === 1 ? "" : "s"}`}>{memberCount}</span>
              {hasOpenPr && (
                <span
                  role="img"
                  aria-label="Open pull request in this group"
                  title="Open pull request in this group"
                  className="flex text-octo-verdigris"
                >
                  <GitPullRequest size={10} aria-hidden />
                </span>
              )}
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

        {/* "+" on hover and focus. Not a tab stop (the header is one stop);
            the header menu offers the same action to the keyboard. */}
        {onNewMission && !renaming && (
          <span
            className={`flex max-w-0 shrink-0 items-center overflow-hidden opacity-0 transition-[max-width,opacity] duration-[220ms] ${EASE} group-focus-within/ghead:max-w-6 group-focus-within/ghead:opacity-100 group-hover/ghead:max-w-6 group-hover/ghead:opacity-100`}
          >
            <button
              type="button"
              tabIndex={-1}
              onClick={onNewMission}
              title="New mission in this group"
              aria-label={`New mission in ${group.name}`}
              className={`${RAIL_ICON_BTN} ml-1 h-5 w-5`}
            >
              <Plus size={12} aria-hidden />
            </button>
          </span>
        )}
        </div>
      </div>

      {/* The run — the grid-rows 0fr↔1fr collapse idiom. */}
      <div
        aria-hidden={folded}
        inert={folded}
        className={`grid overflow-hidden transition-[grid-template-rows,opacity] duration-[280ms] ${EASE}`}
        style={{
          gridTemplateColumns: "minmax(0, 1fr)",
          gridTemplateRows: folded ? "0fr" : "1fr",
          opacity: folded ? 0 : 1,
        }}
      >
        <div className="min-h-0 overflow-hidden">
          <div data-tour={empty ? undefined : tourId("rail-group-members")} className="relative flex flex-col">
            {children}
            {/* The guide: after the rows, so it is drawn over their hover and
                active grounds, under the chevron's centre (the row inset 10,
                its padding 10, half the 20px chevron). It stops 5px short of
                the last row's foot. */}
            {!empty && (
              <span
                aria-hidden
                data-testid="rail-group-guide"
                className="pointer-events-none absolute bottom-[5px] left-[30px] top-0 w-px opacity-50"
                style={{ backgroundColor: guideColor }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The type of a mission group's name in edit: its header's own line. */
const NAME_INPUT = "text-[12.5px] font-medium leading-none";

/** The header's name in inline edit: Enter and blur commit, Escape keeps the
 *  name as it was. Escape on the first name of a group just made around a
 *  project, a mission or a selection cancels the group instead
 *  (`cancelNewGroup`): it goes, and its members return to where they were.
 *  A blank name is not a name, so it changes nothing.
 *  `typeClassName` sets the type the name is edited in: a header edits its
 *  name in the type it is read in. */
export function GroupNameInput({ group, typeClassName = NAME_INPUT }: { group: Group; typeClassName?: string }) {
  const [value, setValue] = useState(group.name);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) void useGroupsStore.getState().rename(group.id, value);
    else void cancelNewGroup(group.id);
    useRailGroupUi.getState().stopRename();
  };

  return (
    <input
      ref={ref}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
      // The header is a drag handle; a press in the input places the caret.
      onPointerDown={(e) => e.stopPropagation()}
      aria-label="Group name"
      spellCheck={false}
      maxLength={80}
      className={`h-5 min-w-0 flex-1 border-b border-octo-brass bg-transparent text-octo-ivory outline-none ${typeClassName}`}
    />
  );
}
