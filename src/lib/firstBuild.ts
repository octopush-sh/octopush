// The First build (#1318, slice B2): what Direct shows of a run that builds
// on its own inside a proven sandbox. The copy follows the first-run spec
// (docs/superpowers/specs/2026-11-28-first-run-design.md, moment 5).
import type { BoundaryProofEntry, RunDetail } from "./ipc";
import { formatUsd } from "./cost";

/** The decision bar while a First build runs and nothing needs the user. */
export const FIRST_BUILD_IDLE_LINE =
  "Nothing to approve. You can leave this window; Octopush will tell you when there is something to look at.";

/** The run header's first clause when no template says how the build ends. */
export const FIRST_BUILD_ENDS_WITH = "a first working slice";

/** The first clause's tooltip. */
export const FIRST_BUILD_ENDS_WITH_TITLE =
  "Octopush will look for a way to run it and say so plainly if it finds none.";

/** The run is of the First build crew (its posture may have ended). */
export function isFirstBuild(detail: RunDetail | undefined | null): boolean {
  return detail?.firstBuild === true;
}

/** The First build still runs on its own. */
export function firstBuildOnItsOwn(detail: RunDetail | undefined | null): boolean {
  return isFirstBuild(detail) && detail?.posture === "first_build";
}

/** `14:02`, the local time of an RFC 3339 stamp; "" when it doesn't parse. */
export function clockTime(at: string, locale?: string): string {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleTimeString(locale ?? [], { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** The budget clause: `$0.31 of $2.00`, or the spend alone with no budget. */
export function budgetClause(costUsd: number, budgetUsd: number | null): string {
  return budgetUsd != null && budgetUsd > 0 ? `${formatUsd(costUsd)} of ${formatUsd(budgetUsd)}` : formatUsd(costUsd);
}

/** The sandbox clause: `sandbox proven 14:02` while the build runs on its
 *  own under a proof that held, `step by step` once its posture ended, and
 *  nothing before the first proof. */
export function sandboxClause(onItsOwn: boolean, proof: BoundaryProofEntry | null | undefined, locale?: string): string | null {
  if (!onItsOwn) return "step by step";
  if (!proof || !proof.proven) return null;
  const time = clockTime(proof.at, locale);
  return time ? `sandbox proven ${time}` : "sandbox proven";
}

/** The sandbox clause's tooltip: each check of the latest proof and how it
 *  came out, one per line. */
export function proofTitle(proof: BoundaryProofEntry | null | undefined): string | undefined {
  if (!proof || proof.probes.length === 0) return undefined;
  return proof.probes.map((p) => `${p.label} · ${p.outcome}`).join("\n");
}

/** `3 files exist`, for the halt bar; null when the count wasn't read. */
export function filesExist(count: number | null | undefined): string | null {
  if (count == null) return null;
  if (count === 0) return "no files yet";
  return count === 1 ? "1 file exists" : `${count} files exist`;
}

/** The builtin crew a First build runs (`first_build::PIPELINE_NAME`). */
export const FIRST_BUILD_PIPELINE = "First build";

/** The crews a launcher or a Routine may start: every one but the First
 *  build builtin, which runs only as a new project's first build. */
export function launchablePipelines<T extends { pipeline: { name: string; isBuiltin: boolean } }>(list: T[]): T[] {
  return list.filter((p) => !(p.pipeline.isBuiltin && p.pipeline.name === FIRST_BUILD_PIPELINE));
}
