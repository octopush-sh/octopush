// The working-tree files Review's diff has no card for (#1407). Git status
// and the diff are read apart: a file can be changed with no lines in the
// diff (the 1 MiB cap cut it, Ignore whitespace hid it, a binary or
// mode-only change has none). Each still gets a card, saying why it is
// empty, so the count in the Companion and the cards on the canvas agree.
// Pure, so the matching and the copy are unit-tested.

import type { DiffFile } from "./diffParser";
import type { FileChange } from "./types";

export interface UnshownChange {
  path: string;
  status: FileChange["status"];
  /** One sentence: why the diff shows no lines for it. */
  why: string;
}

/** Why a changed file has no lines in the diff, as far as the canvas knows. */
export function unshownWhy(opts: { truncated: boolean; ignoreWhitespace: boolean }): string {
  if (opts.truncated) return "Past the diff's 1 MB limit, so its lines aren't shown.";
  if (opts.ignoreWhitespace) return "No lines to show while whitespace is ignored.";
  return "No lines to show. A binary or mode-only change has none.";
}

/**
 * The changed files with no card in `files`, in git status order. A file
 * only staged was accepted, so it has left the working diff on purpose; a
 * conflicted one is the conflict flow's, not the diff's.
 */
export function unshownChanges(
  changed: FileChange[],
  files: DiffFile[],
  opts: { truncated: boolean; ignoreWhitespace: boolean },
): UnshownChange[] {
  const shown = new Set(files.map((f) => f.filePath));
  const why = unshownWhy(opts);
  return changed
    .filter((f) => f.status !== "conflicted" && (f.unstaged || !f.staged) && !shown.has(f.path))
    .map((f) => ({ path: f.path, status: f.status, why }));
}
