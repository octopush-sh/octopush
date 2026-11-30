import { Check, ListFilter } from "lucide-react";
import { MenuSurface } from "./MenuSurface";
import { MENU_HEADER, MENU_ITEM, MENU_SEP } from "../lib/menuStyles";
import { MISSION_STATES, type MissionState } from "../lib/railState";
import { useAnchoredMenu } from "../lib/useAnchoredMenu";
import { FOCUS_RING } from "./controls/Button";

interface Props {
  /** The state shown, or null for every mission. */
  value: MissionState | null;
  /** How many missions are in each state right now. */
  counts: Record<MissionState, number>;
  onChange: (value: MissionState | null) => void;
}

/**
 * The rail's state filter (#963), at the end of its search line: a quiet
 * icon that opens Every mission · Needs you · Working · Idle. While a state
 * is picked the icon is brass and the state is named beside it, so a narrowed
 * rail never passes for a whole one.
 */
export function RailStateFilter({ value, counts, onChange }: Props) {
  const { menu, close, pick, buttonProps } = useAnchoredMenu((r) => ({ x: r.left, y: r.bottom + 4 }));
  const label = MISSION_STATES.find((s) => s.id === value)?.label ?? null;
  const title = label ? `Showing missions: ${label}` : "Show missions by state";
  const options: { id: MissionState | null; label: string; count: number | null }[] = [
    { id: null, label: "Every mission", count: null },
    ...MISSION_STATES.map((s) => ({ ...s, count: counts[s.id] })),
  ];
  return (
    <>
      <button
        type="button"
        {...buttonProps}
        data-tour="rail-state-filter"
        title={title}
        aria-label={title}
        // The head's icon button (spec §3.8): 28px, mute, `panel-2` under the
        // pointer and while its menu is open. A picked state is the chosen
        // thing: its icon turns brass and its name reads beside it.
        className={`inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-control px-1.5 transition-[color,background-color] duration-[var(--dur-quick)] hover:bg-octo-panel-2 hover:text-octo-ivory aria-expanded:bg-octo-panel-2 aria-expanded:text-octo-ivory ${FOCUS_RING} ${
          value ? "text-octo-ivory" : "text-octo-mute"
        }`}
      >
        <ListFilter size={14} aria-hidden className={value ? "text-octo-brass" : undefined} />
        {label && <span className="octo-pop-in text-[12px]">{label}</span>}
      </button>
      {menu && (
        <MenuSurface x={menu.x} y={menu.y} ariaLabel="Show missions" onDismiss={close} widthClass="w-[184px]">
          <div className={MENU_HEADER}>Show missions</div>
          {options.map((o, i) => (
            <div key={o.id ?? "all"}>
              {i === 1 && <div className={MENU_SEP} />}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={value === o.id}
                className={MENU_ITEM}
                onClick={pick(() => onChange(o.id))}
              >
                <Check size={12} aria-hidden className={`shrink-0 ${value === o.id ? "" : "invisible"}`} />
                <span className="flex-1 text-left">{o.label}</span>
                {o.count !== null && <span className="octo-tabular text-octo-mute">{o.count}</span>}
              </button>
            </div>
          ))}
        </MenuSurface>
      )}
    </>
  );
}
