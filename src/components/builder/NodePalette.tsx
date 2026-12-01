import { ChevronsDownUp, ChevronsUpDown, Lock, Pencil, Plus } from "lucide-react";
import { useRolesStore } from "../../stores/rolesStore";
import type { Role } from "../../lib/ipc";
import { archetypes } from "./graph";
import { iconForRole } from "../../lib/roleIcons";
import { buttonClass, FOCUS_RING } from "../controls/Button";

/** The palette's small icon button (fold, edit a role): 24px, mute,
 *  `panel-2` and ivory under the pointer. */
const SMALL_ICON_BUTTON = `flex h-6 w-6 shrink-0 items-center justify-center rounded-control text-octo-mute transition-[color,background-color,opacity] duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`;

export const ARCHETYPE_DND_MIME = "application/octopush-archetype";

interface Props {
  /** Whether the palette is expanded (parent-owned so state survives re-renders). */
  open: boolean;
  /** Toggles the palette open/closed. */
  onToggle: () => void;
  /** Click-to-add fallback (drag-and-drop is the primary gesture). */
  onAdd: (role: string) => void;
  /** Opens the Role Editor to create a new role. */
  onNewRole?: () => void;
  /** Opens the Role Editor pre-filled with an existing role (built-ins fork). */
  onEditRole?: (role: Role) => void;
}

/** Group label ordering for the palette. */
const GROUP_ORDER = ["Plan & design", "Build", "Review", "Action", "Your roles"] as const;
type GroupName = (typeof GROUP_ORDER)[number];

function groupFor(role: string, environment: string, isBuiltin: boolean): GroupName {
  if (!isBuiltin) return "Your roles";
  if (environment === "action") return "Action";
  // Classify built-ins by role key convention
  if (["plan", "architect", "refine", "critique"].includes(role)) return "Plan & design";
  if (["implement", "fix", "test"].includes(role)) return "Build";
  return "Review";
}

/** The well of stage archetypes. Drag one onto the canvas, or click to drop it
 *  at the center. Built-in roles are marked with a lock; custom roles show a
 *  "custom" badge. Groups: Plan & design / Build / Review / Action / Your roles.
 *
 *  Atelier, refined (#1352 PR 8): a small `panel` card floating on the
 *  canvas, groups in the label voice, roles in sans; folded, a raised
 *  "Stages" button. */
export function NodePalette({ open, onToggle, onAdd, onNewRole, onEditRole }: Props) {
  const { roles, loaded } = useRolesStore();
  const all = archetypes();

  if (!open) {
    return (
      <button
        type="button"
        aria-label="Show stage palette"
        title="Show stage palette"
        onClick={onToggle}
        className={`octo-fade-in ${buttonClass("raised")}`}
      >
        Stages
        <ChevronsUpDown size={13} strokeWidth={1.75} aria-hidden className="text-octo-mute" />
      </button>
    );
  }

  // Build grouped list. When roles are not yet loaded we render a placeholder.
  const grouped: Record<GroupName, typeof all> = {
    "Plan & design": [],
    Build: [],
    Review: [],
    Action: [],
    "Your roles": [],
  };

  if (loaded && all.length > 0) {
    for (const a of all) {
      const role = roles.find((r) => r.key === a.role);
      const env = role?.environment ?? "worktree";
      const isBuiltin = role?.isBuiltin ?? true;
      const group = groupFor(a.role, env, isBuiltin);
      grouped[group].push(a);
    }
  }

  return (
    <div className="octo-fade-in flex w-[188px] flex-col gap-0.5 rounded-pop border border-octo-hairline-soft bg-octo-panel p-1.5 shadow-[var(--lift-soft)]">
      <div className="flex items-center justify-between pb-0.5 pl-2">
        <p className="octo-label m-0">Stages</p>
        <button
          type="button"
          aria-label="Hide stage palette"
          title="Hide stage palette"
          onClick={onToggle}
          className={SMALL_ICON_BUTTON}
        >
          <ChevronsDownUp size={13} strokeWidth={1.75} aria-hidden />
        </button>
      </div>

      {!loaded && (
        <p className="m-0 px-2 py-2 text-[12px] text-octo-mute">Loading roles…</p>
      )}

      {loaded && (
        <div className="flex max-h-[min(48vh,420px)] flex-col gap-0.5 overflow-y-auto">
          {GROUP_ORDER.map((group) => {
            const items = grouped[group];
            if (items.length === 0) return null;
            return (
              <div key={group}>
                <p className="octo-label m-0 mb-0.5 mt-2.5 px-2 first:mt-1">
                  {group}
                </p>
                {items.map((a) => {
                  const role = roles.find((r) => r.key === a.role);
                  const isBuiltin = role?.isBuiltin ?? true;
                  const Icon = iconForRole(a.role);
                  return (
                    <div key={a.role} className="group flex items-center">
                      <button
                        type="button"
                        title={a.description}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData(ARCHETYPE_DND_MIME, a.role);
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onClick={() => onAdd(a.role)}
                        className="flex h-7 min-w-0 flex-1 cursor-grab items-center gap-1.5 rounded-control px-2 text-left transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass active:cursor-grabbing"
                      >
                        <span className="text-octo-mute transition-colors duration-[var(--dur-quick)] group-hover:text-octo-ivory">
                          <Icon size={14} strokeWidth={1.75} aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[13px] text-octo-ivory">{a.label}</span>
                        {isBuiltin ? (
                          <span className="shrink-0 text-octo-mute" title="Built-in role">
                            <Lock size={10} strokeWidth={1.75} aria-label="Built-in role" />
                          </span>
                        ) : (
                          <span className="shrink-0 font-mono text-[10px] text-octo-mute" title="Custom role">
                            custom
                          </span>
                        )}
                        {a.canLoop && (
                          <span className="ml-0 shrink-0 font-mono text-[11px] text-octo-mute" title="Can loop work back">
                            ⟲
                          </span>
                        )}
                      </button>
                      {onEditRole && role && (
                        <button
                          type="button"
                          title={isBuiltin ? "Fork & edit" : "Edit role"}
                          aria-label={isBuiltin ? `Fork & edit ${a.label}` : `Edit ${a.label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onEditRole(role);
                          }}
                          className={`${SMALL_ICON_BUTTON} opacity-0 focus-visible:opacity-100 group-hover:opacity-100`}
                        >
                          <Pencil size={12} strokeWidth={1.75} aria-hidden />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {/* New role button */}
      <div className="mt-1 border-t border-octo-hairline-soft pt-1">
        <button
          type="button"
          onClick={onNewRole}
          title="Create a custom role"
          className={`flex h-7 w-full items-center gap-1.5 rounded-control px-2 text-[12.5px] font-medium text-octo-sage transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory ${FOCUS_RING}`}
        >
          <Plus size={14} strokeWidth={1.75} aria-hidden />
          New role
        </button>
      </div>
    </div>
  );
}
