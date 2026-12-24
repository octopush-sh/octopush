import type { Routine } from "./ipc";
import { formatRelTime } from "./relTime";
import { WORKSPACE_KEPT_NOTE } from "./repoHooks";
import { firstLineOf, reportTime, type ReportFact } from "./statusReport";

/** The `lastOutcome`s of a fire that did what it should, or had nothing to do
 *  (`routines::FireOutcome::last_outcome_label` in Rust). Anything else says
 *  why a fire that should have run didn't, and gets a Copy. */
const CALM = new Set([
  "dispatched",
  "condition not met",
  "workspace busy",
  "condition still running",
  "workspace still being made",
  "setup still running",
  "crew still launching",
  "last fire still starting",
  "turned off before it launched",
  "interrupted: Octopush quit",
]);

export function isRoutineError(lastOutcome: string): boolean {
  const what = lastOutcome.replace(WORKSPACE_KEPT_NOTE, "");
  return !CALM.has(what) && !what.startsWith("plan limit · ");
}

/** The last evaluation, legible in the list row ("dispatched · 5m ago" /
 *  "condition not met · 2m ago") so a routine that keeps skipping doesn't look
 *  dead; what a failed command printed follows on its own lines. Null when the
 *  routine has never been evaluated. */
export function lastCheckLabel(r: Routine): string | null {
  if (!r.lastCheckedAt || !r.lastOutcome) return null;
  const first = firstLineOf(r.lastOutcome);
  const rest = r.lastOutcome.trim().slice(first.length);
  return `${first} · ${formatRelTime(new Date(r.lastCheckedAt).getTime())}${rest}`;
}

/** What a routine's error is about, for its Copy: which routine, in which
 *  repo, when. */
export function routineFacts(
  r: Pick<Routine, "name">,
  project: { name: string; path?: string | null } | undefined,
  at: string | number | null | undefined,
): ReportFact[] {
  return [
    ["Routine", r.name],
    ["Repo", project && (project.path ? `${project.name} (${project.path})` : project.name)],
    ["Time", reportTime(at)],
  ];
}
