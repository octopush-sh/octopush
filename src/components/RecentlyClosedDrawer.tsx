import { Clock } from "lucide-react";
import { ProjectMark } from "./icons/ProjectMark";
import { FOCUS_RING, buttonClass } from "./controls/Button";
import type { ProjectInfo } from "../lib/types";

const PANEL_ID = "recently-closed-panel";

interface ButtonProps {
  /** How many projects are closed (the rail draws the button only with one). */
  count: number;
  open: boolean;
  onToggle: () => void;
}

/** The rail foot's "Recently closed" (Atelier, refined, #1352, spec §3.4): a
 *  quiet button with the count in mono, which opens the drawer above the
 *  foot. The rail draws it only while something is closed (§4.4). */
export function RecentlyClosedButton({ count, open, onToggle }: ButtonProps) {
  return (
    <button
      type="button"
      data-tour="rail-recently-closed"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={PANEL_ID}
      title={open ? "Hide recently closed projects" : "Show recently closed projects"}
      className={`${buttonClass("quiet")} min-w-0 aria-expanded:bg-octo-panel-2 aria-expanded:text-octo-ivory`}
    >
      <Clock size={14} aria-hidden className="shrink-0" />
      <span className="truncate">Recently closed</span>
      <span className="octo-tabular font-mono text-[11px] text-octo-mute">{count}</span>
    </button>
  );
}

interface Props {
  projects: ProjectInfo[];
  /** Opened from the foot's button. */
  open: boolean;
  onReopen: (id: string) => void;
}

/** The drawer of soft-closed projects, rising above the rail's foot: one line
 *  per project (its mark in mute, its name, and Restore on hover and focus).
 *  Folded by default; hidden entirely when nothing is closed (§4.4). The
 *  backend keeps the ten newest. */
export function RecentlyClosedDrawer({ projects, open, onReopen }: Props) {
  if (projects.length === 0) return null;

  return (
    <div
      id={PANEL_ID}
      data-testid="rail-recently-closed"
      aria-hidden={!open}
      inert={!open}
      className="grid shrink-0 overflow-hidden transition-[grid-template-rows,opacity] duration-[280ms] ease-[cubic-bezier(0.2,0.8,0.3,1)]"
      style={{
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: open ? "1fr" : "0fr",
        opacity: open ? 1 : 0,
      }}
    >
      <div className="flex min-h-0 flex-col overflow-hidden">
        <div className="flex flex-col border-t border-octo-hairline-soft px-2 py-1">
          {projects.map((p) => (
            <div
              key={p.id}
              className="group flex h-8 items-center gap-2 rounded-control pl-1.5 pr-1 transition-colors duration-[var(--dur-quick)] hover:bg-octo-panel-2"
            >
              <ProjectMark size={12} className="shrink-0" color="var(--color-octo-mute)" />
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-octo-sage" title={p.name}>
                {p.name}
              </span>
              <button
                type="button"
                onClick={() => onReopen(p.id)}
                aria-label={`Restore ${p.name}`}
                title={`Restore ${p.name}`}
                className={`inline-flex h-6 shrink-0 items-center rounded-control px-2 text-[12px] font-medium text-octo-sage opacity-0 transition-[color,background-color,opacity] duration-[var(--dur-quick)] hover:bg-octo-panel hover:text-octo-ivory group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 ${FOCUS_RING}`}
              >
                Restore
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
