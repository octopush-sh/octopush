// The working-tree files Review's diff has no card for (#1407). Git status
// and the diff are read apart: a file can be changed with no lines in the
// diff (the 1 MiB cap cut it, Ignore whitespace hid it, or git status saw it
// before the diff read it). Each still gets a card, saying why it is empty,
// so the count in the Companion and the cards on the canvas agree; a file
// still being read is named apart from the files to review (#1470). Binary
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
  /** No cause is known yet: git status saw the file before the diff read
   *  it, so its lines are taken as still on their way (#1470). Its card
   *  shows a reading state, and the Companion leaves it out of the files
   *  to review, until it has lines or the grace runs out. */
  reading?: boolean;
}

/** How long a file with no known cause reads as still on its way: a little
 *  over three of App's 3 s git reads, so a diff that lagged status has caught
 *  up by then (#1470). */
export const READING_GRACE_MS = 10_000;

/** A file's card while its lines are taken as still on their way. */
export const READING_WHY = "Reading this file's changes…";

/** Past the grace: git still lists the file and the diff still has nothing,
 *  so say just that, plainly, rather than keep a reading state up forever. */
export const NO_LINES_WHY = "Git lists this file as changed, but its diff has no lines.";

/** Git status lists a new untracked folder as one `dir/` entry. Such an
 *  entry is a folder, not a file: there is nothing to open at a line. */
export function isFolderEntry(path: string): boolean {
  return path.endsWith("/");
}

/** Why a changed file has no lines in the diff, as far as the canvas knows.
 *  `ignoreWhitespace` is the option the diff on screen was read with. A
 *  folder entry with no card inside it (the cap cut the diff before it, or
 *  it holds a nested repository) gets copy true for a folder. With no cause
 *  known, its lines are taken as still being read (`READING_WHY`). */
export function unshownWhy(opts: { truncated: boolean; ignoreWhitespace: boolean; folder?: boolean }): string {
  if (opts.truncated) return "Past the diff's 1 MB limit, so its lines aren't shown.";
  if (opts.folder) return "A new folder the diff doesn't list file by file.";
  if (opts.ignoreWhitespace) return "No lines to show while whitespace is ignored.";
  return READING_WHY;
}

/** Settle the files still `reading` once they have read so for the grace:
 *  `since` holds when each path was first seen reading. Pure. */
export function settleUnshown(
  list: UnshownChange[],
  since: ReadonlyMap<string, number>,
  now: number,
  graceMs = READING_GRACE_MS,
): UnshownChange[] {
  return list.map((u) =>
    u.reading && now - (since.get(u.path) ?? now) >= graceMs ? { ...u, reading: false, why: NO_LINES_WHY } : u,
  );
}

/**
 * The changed files with no card in `files`, in git status order. A file
 * only staged was accepted, so it has left the working diff on purpose; a
 * conflicted one is the conflict flow's, not the diff's. Git status lists a
 * new untracked folder as one `dir/` entry while the diff has a card per
 * file in it, so that entry counts as shown once a card's path is inside it;
 * with no card inside it, its card says it is a folder.
 */
export function unshownChanges(
  changed: FileChange[],
  files: DiffFile[],
  opts: { truncated: boolean; ignoreWhitespace: boolean },
): UnshownChange[] {
  const shown = new Set(files.map((f) => f.filePath));
  return changed
    .filter((f) => f.status !== "conflicted" && (f.unstaged || !f.staged) && !isShown(f.path, shown))
    .map((f) => {
      const why = unshownWhy({ ...opts, folder: isFolderEntry(f.path) });
      return why === READING_WHY
        ? { path: f.path, status: f.status, why, reading: true }
        : { path: f.path, status: f.status, why };
    });
}

function isShown(path: string, shown: Set<string>): boolean {
  if (shown.has(path)) return true;
  if (!isFolderEntry(path)) return false;
  for (const p of shown) if (p.startsWith(path)) return true;
  return false;
}
