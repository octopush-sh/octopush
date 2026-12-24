// Stages at work side by side in one worktree (#1944). The orchestrator
// records on each stage which others could write there while it ran, or since
// (`parallel::CoWriter`); these are the words the app says it in. What each
// of them changed is never told apart.
import type { CoWriter, RunStage } from "./ipc";
import { stageTitle } from "./stageMeta";

/** `Build the API (stage 2) and implement (stage 3)`; "" for nobody. */
export function coWriterNames(list: readonly CoWriter[]): string {
  return nameList(list.map((c) => `${c.name} (stage ${c.position + 1})`));
}

/** `a`, `a and b`, `a, b and c`. */
export function nameList(each: readonly string[]): string {
  return each.length < 2 ? (each[0] ?? "") : `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}`;
}

/** The names of the stages that wrote while this one ran; null when none did. */
export function besideNames(s: { coWriters?: CoWriter[] }): string | null {
  return coWriterNames((s.coWriters ?? []).filter((c) => c.beside)) || null;
}

/** The stages of a run still at work, by name. */
export function siblingsAtWork(stages: readonly RunStage[]): string[] {
  return stages.filter((s) => s.status === "running").map(stageTitle);
}

/** What a finished attempt's pane says of its diff, commits and checks. */
export function sideBySideNote(s: { coWriters?: CoWriter[] }): string | null {
  const names = besideNames(s);
  return names && `Ran side by side with ${names} in one worktree: its diff, commits and checks may include that work.`;
}

/** Discard on a halted stage: `offered`, or why it isn't (`why`, null when
 *  there is nothing to say: it never started, or has no baseline and wrote
 *  alone). */
export function discardOffer(s: Pick<RunStage, "baselineCommit" | "startedAt" | "coWriters">): { offered: boolean; why: string | null } {
  if (!s.startedAt) return { offered: false, why: null };
  const names = coWriterNames(s.coWriters ?? []);
  if (!names) return { offered: !!s.baselineCommit, why: null };
  return {
    offered: false,
    why: `Discard isn't offered: ${names} worked in the same worktree since this stage started, and it would delete that work too. Undo what you don't want in Review.`,
  };
}
