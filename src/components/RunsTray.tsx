import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { Activity, Check, Inbox, Square } from "lucide-react";
import { useRunsStore } from "../stores/runsStore";
import { useHandoffStore } from "../stores/handoffStore";
import { fleetCounts, settledCounts } from "../lib/runStatus";
import { runStatusOf, waitingItems } from "../lib/handoffs";
import { FOCUS_RING } from "./controls/Button";

/** The fleet chip's frame (Atelier, refined, #1352): 26px, 6px, sans 12px. */
const CHIP = `octo-pop-in flex h-[26px] flex-none items-center gap-1.5 whitespace-nowrap rounded-control border px-[9px] font-sans text-[12px] font-medium transition-colors duration-[var(--dur-quick)] ${FOCUS_RING}`;

/** The fleet chip — the window bar's entry to Mission Control (sans, 26px,
 *  Atelier, refined, #1352). Attention split,
 *  per Law 2's fleet scope (the chip is the ONE thing outside Mission Control
 *  that may pulse): a run waiting on the director → `{n} needs you` on a
 *  brass-dim edge with a pulsing brass dot, the chip's only pulse trigger; else
 *  a hand-off an outside agent made that waits to begin (#1686) → quiet
 *  hairline `{n} waiting`, no pulse; else a run running with nobody waiting →
 *  quiet hairline `{n} in flight`, no pulse (sage — nothing needs you *yet*);
 *  else runs settled this session or while the app was closed (undismissed) →
 *  verdigris `✓ {n} done` (completed runs only — an aborted or failed run is
 *  never "done", #845), or, with nothing completed, a muted `■ {n} ended`,
 *  so the entry doesn't vanish the moment your background work finishes. Hidden
 *  only when the board is truly empty. Clicking opens Mission Control (which
 *  replaced the old popover — one canonical surface for the fleet). */
export function RunsTray({ onOpen }: { onOpen: () => void }) {
  // One shallow-compared triple: needs-you count (same predicate as Mission
  // Control's Needs-you band), in-flight (running, nobody waiting) count, and
  // settled split (completed vs. aborted/failed).
  const [needsYouCount, inFlightCount, doneCount, endedCount] = useRunsStore(
    useShallow((s): [number, number, number, number] => {
      const runs = Object.values(s.runsByWs).flat();
      const { needsYou, inFlight } = fleetCounts(runs);
      const { done, ended } = settledCounts(runs, s.settledAt);
      return [needsYou, inFlight, done, ended];
    }),
  );
  // Hand-offs waiting to begin (#1686, and through Epiku, #1698), counted as
  // Mission Control lists them.
  const handoffWorkspaces = useHandoffStore((s) => s.workspaces);
  const handoffRuns = useHandoffStore((s) => s.runs);
  const handoffEpiku = useHandoffStore((s) => s.epiku);
  const runsByWs = useRunsStore((s) => s.runsByWs);
  const waitingCount = useMemo(
    () => waitingItems({ workspaces: handoffWorkspaces, runs: handoffRuns, epiku: handoffEpiku }, runStatusOf(runsByWs)).length,
    [handoffWorkspaces, handoffRuns, handoffEpiku, runsByWs],
  );

  if (needsYouCount === 0 && waitingCount === 0 && inFlightCount === 0 && doneCount === 0 && endedCount === 0) return null;

  if (needsYouCount > 0) {
    const label = `${needsYouCount} run${needsYouCount > 1 ? "s" : ""} need${needsYouCount > 1 ? "" : "s"} you — open Mission Control`;
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={label}
        title={label}
        data-tour="fleet-chip"
        className={`${CHIP} border-[var(--brass-dim)] text-octo-ivory hover:bg-octo-panel-2`}
      >
        {/* The fleet's one beacon outside Mission Control (Law 2): a brass
            dot that pulses, a static ring under reduced motion. */}
        <span aria-hidden className="octo-stage-pulse h-1.5 w-1.5 flex-none rounded-full bg-octo-brass" />
        {needsYouCount} needs you
      </button>
    );
  }

  // Work an outside agent handed over waits on you to begin it: quiet (the
  // notification already said so), never a pulse here.
  if (waitingCount > 0) {
    const label = `${waitingCount} hand-off${waitingCount > 1 ? "s" : ""} waiting to begin — open Mission Control`;
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={label}
        title={label}
        data-tour="fleet-chip"
        className={`${CHIP} border-octo-hairline-soft text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory`}
      >
        <Inbox size={13} aria-hidden className="shrink-0" />
        {waitingCount} waiting
      </button>
    );
  }

  if (inFlightCount > 0) {
    const label = `${inFlightCount} run${inFlightCount > 1 ? "s" : ""} in flight — open Mission Control`;
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={label}
        title={label}
        data-tour="fleet-chip"
        className={`${CHIP} border-octo-hairline-soft text-octo-sage hover:bg-octo-panel-2 hover:text-octo-ivory`}
      >
        <Activity size={13} aria-hidden className="shrink-0" />
        {inFlightCount} in flight
      </button>
    );
  }

  if (doneCount > 0) {
    const others = endedCount > 0 ? `, ${endedCount} ended` : "";
    const label = `${doneCount} run${doneCount > 1 ? "s" : ""} done${others} — open Mission Control`;
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={label}
        title={label}
        data-tour="fleet-chip"
        className={`${CHIP} border-transparent text-octo-verdigris hover:bg-octo-panel-2`}
      >
        <Check size={13} aria-hidden className="shrink-0" />
        {doneCount} done
      </button>
    );
  }

  const label = `${endedCount} run${endedCount > 1 ? "s" : ""} ended without completing — open Mission Control`;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={label}
      title={label}
      data-tour="fleet-chip"
      className={`${CHIP} border-transparent text-octo-mute hover:bg-octo-panel-2`}
    >
      <Square size={10} fill="currentColor" strokeWidth={0} className="shrink-0" aria-hidden />
      {endedCount} ended
    </button>
  );
}
