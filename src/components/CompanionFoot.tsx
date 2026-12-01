import { Clock } from "lucide-react";
import { useMissionLogbook } from "../hooks/useMissionLogbook";
import { fmtHours } from "../lib/logbook";
import { formatUsd } from "../lib/cost";

/**
 * The Companion's foot (Atelier, refined, #1352, spec §3.5): the mission line,
 * pinned under every mode's sections. `Worked 2h 10m · saved $1.10 · $3.93`:
 * the mission's worked time, its saving against an all-premium baseline (only
 * when there is one) and its spend, the free per-mission slice of the
 * Logbook, read through `useMissionLogbook` over the mission's life. A click
 * opens the Logbook Room (⌘⇧L), whose teaser it is. It took the place of Run's
 * Mission section, Talk's mission line and Direct's Logbook card, which showed
 * the same three figures. Not drawn for a workspace with no mission; its
 * height is held while the figures load, so nothing shifts.
 */
export function CompanionFoot({
  workspaceId,
  onOpenLogbook,
}: {
  workspaceId: string;
  /** Opens the Logbook Room. Left out, the line is plain text. */
  onOpenLogbook?: () => void;
}) {
  const { missionId, row, loaded } = useMissionLogbook(workspaceId);
  if (!missionId) return null;

  const hasWork = !!row && (row.hoursSecs > 0 || row.costUsd > 0);
  const body = hasWork ? (
    <>
      <span className="octo-fade-in octo-tabular truncate" title="Worked time (activity-span union)">
        Worked {fmtHours(row!.hoursSecs)}
      </span>
      <span className="flex-1" aria-hidden />
      {row!.savingsUsd > 0 && (
        <span className="octo-fade-in octo-tabular shrink-0 text-octo-verdigris" title="Saved vs an all-premium baseline">
          saved {formatUsd(row!.savingsUsd)}
        </span>
      )}
      <span className="octo-fade-in octo-tabular shrink-0 text-octo-ivory" title="Spend on this mission">
        {formatUsd(row!.costUsd)}
      </span>
    </>
  ) : (
    <span className="truncate">{loaded ? "No work recorded yet." : ""}</span>
  );

  const frame =
    "flex h-9 w-full shrink-0 items-center gap-2 border-t border-octo-hairline-soft px-3.5 text-left font-mono text-[10.5px] text-octo-mute";
  if (!onOpenLogbook) {
    return (
      <div data-testid="companion-foot" data-tour="companion-mission-foot" className={frame}>
        <Clock size={13} aria-hidden className="shrink-0" />
        {body}
      </div>
    );
  }
  return (
    <button
      type="button"
      data-testid="companion-foot"
      data-tour="companion-mission-foot"
      onClick={onOpenLogbook}
      // Its name is the line it reads; the title says where it leads.
      title="This mission's logbook. Opens the Logbook ⌘⇧L"
      className={`${frame} transition-colors duration-[var(--dur-quick)] ease-[var(--ease-octo)] hover:bg-octo-panel-2 hover:text-octo-sage focus-visible:outline-[1.5px] focus-visible:outline-offset-[-1.5px] focus-visible:outline-octo-brass`}
    >
      <Clock size={13} aria-hidden className="shrink-0" />
      {body}
    </button>
  );
}
