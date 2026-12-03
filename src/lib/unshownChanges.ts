// The working-tree files Review's diff has no card for (#1407). Git status
// and the diff are read apart: a file can be changed with no lines in the
// diff (the 1 MiB cap cut it, Ignore whitespace hid it, or git status saw it
// before the diff read it). Each still gets a card, saying why it is empty,
// so the count in the Companion and the cards on the canvas agree. Binary
// and mode-only changes are not among them: the diff has a header-only
// section, so a card, for each. Pure, so the matching and the copy are
// unit-tested.

import type { DiffFile } from "./diffParser";
import type { FileChange } from "./types";

export interface UnshownChange {
  path: string;
  status: FileChange["status"];
  /** One sentence: why the diff shows no lines for it. */
  why: string;
}

/** Why a changed file has no lines in the diff, as far as the canvas knows.
 *  `ignoreWhitespace` is the option the diff on screen was read with. With
 *  neither cause known, it names none. */
export function unshownWhy(opts: { truncated: boolean; ignoreWhitespace: boolean }): string {
  if (opts.truncated) return "Past the diff's 1 MB limit, so its lines aren't shown.";
  if (opts.ignoreWhitespace) return "No lines to show while whitespace is ignored.";
  return "The diff has no lines for this file yet.";
}

/**
 * The changed files with no card in `files`, in git status order. A file
 * only staged was accepted, so it has left the working diff on purpose; a
 * conflicted one is the conflict flow's, not the diff's. Git status lists a
 * new untracked folder as one `dir/` entry while the diff has a card per
 * file in it, so that entry counts as shown once a card's path is inside it.
 */
export function unshownChanges(
  changed: FileChange[],
  files: DiffFile[],
  opts: { truncated: boolean; ignoreWhitespace: boolean },
): UnshownChange[] {
  const shown = new Set(files.map((f) => f.filePath));
  const why = unshownWhy(opts);
  return changed
    .filter((f) => f.status !== "conflicted" && (f.unstaged || !f.staged) && !isShown(f.path, shown))
    .map((f) => ({ path: f.path, status: f.status, why }));
}

function isShown(path: string, shown: Set<string>): boolean {
  if (shown.has(path)) return true;
  if (!path.endsWith("/")) return false;
  for (const p of shown) if (p.startsWith(path)) return true;
  return false;
}
