// The file cards a diff has no lines for (#1890): a binary's two versions, as
// its header names them, and why any other file has no lines. Pure, so the
// matching and the copy are unit-tested.

import { hunkFingerprint, type DiffFile } from "./diffParser";
import { unquoteGitPath } from "./gitPath";
import type { FileVersion, FileVersionRef } from "./ipc";
import { formatBytes } from "./formatBytes";

export interface BinaryChange {
  /** null for a new file. */
  old: FileVersionRef | null;
  /** null for a deleted file. */
  new: FileVersionRef | null;
}

const BINARY = /^Binary files .* differ$/m;
/** Only a file in conflict has no mode of its own: the diff compares nothing. */
const CONFLICT = /^old mode 0$/m;

/**
 * The two versions a binary file's card compares, or null when the file isn't
 * binary. Each is the content its `index old..new` line names, so the images
 * are the versions this diff compared, whatever it compares: the index and the
 * working copy, a merge base and HEAD, two checkpoints. `workingTree` says the
 * new side is the file on disk; every other side is git's.
 */
export function binaryChange(file: DiffFile, workingTree: boolean): BinaryChange | null {
  if (file.hunks.length > 0 || !BINARY.test(file.fileHeader) || CONFLICT.test(file.fileHeader)) return null;
  const [, oldId, newId] = file.fileHeader.match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/m) ?? [];
  // The same content, moved or with another mode: libgit2 leaves the ids out.
  if (oldId === newId && file.changeType === "modified") return null;
  const id = (hex: string | undefined) => (hex && /[^0]/.test(hex) ? hex : null);
  const from = oldPath(file) ?? file.filePath;
  return {
    old: file.changeType !== "new" && id(oldId) ? { path: from, id: id(oldId), onDisk: false } : null,
    new:
      file.changeType !== "deleted" && (id(newId) || workingTree)
        ? { path: file.filePath, id: id(newId), onDisk: workingTree }
        : null,
  };
}

function oldPath(file: DiffFile): string | null {
  const [, from] = file.fileHeader.match(/^rename from (.+)$/m) ?? [];
  return from ? unquoteGitPath(from) : null;
}

/** What the card says of a file with no hunks and no two versions to compare,
 *  in place of "0 hunks": a word for its header, and a line for its body. */
export function noHunksLabel(file: DiffFile): { label: string; line: string } {
  if (CONFLICT.test(file.fileHeader)) return { label: "In conflict", line: "In conflict. Resolve it to see what changed." };
  const [, before] = file.fileHeader.match(/^old mode (\d+)$/m) ?? [];
  const [, after] = file.fileHeader.match(/^new mode (\d+)$/m) ?? [];
  const mode = before && after ? `its mode went from ${before} to ${after}` : null;
  const from = oldPath(file);
  if (from) return { label: "Renamed", line: `Renamed from ${from}. Its content is the same${mode ? `, and ${mode}` : ""}.` };
  if (mode) return { label: "Mode changed", line: `Its content is the same: ${mode}.` };
  return file.changeType === "modified"
    ? { label: "No lines", line: "Git lists this file as changed, with no lines to show." }
    : { label: "Empty file", line: file.changeType === "new" ? "A new file with nothing in it." : "It had nothing in it." };
}

/** What a viewed mark remembers of a file: its hunks, or a binary's header,
 *  whose ids change with either version. */
export function fileFingerprints(file: DiffFile): string[] {
  return file.hunks.length > 0 ? file.hunks.map(hunkFingerprint) : [file.fileHeader];
}

/** A binary's one line: what it is, an image's dimensions, its size, each
 *  `old → new` where the two differ. Dimensions only one side has say so, so
 *  they never read as both sides'. */
export function binarySummary(old: FileVersion | null, now: FileVersion | null): { kind: string; dimensions: string | null; size: string } {
  const arrow = (of: (v: FileVersion) => string) => {
    const [a, b] = [old && of(old), now && of(now)];
    return a !== null && b !== null && a !== b ? `${a} → ${b}` : b ?? a ?? "";
  };
  const sized = (v: FileVersion | null) => !!v?.width && !!v.height;
  return {
    kind: arrow((v) => (v.lfs ? `${v.kind} (LFS pointer)` : v.kind)),
    dimensions: sized(old) || sized(now) ? arrow((v) => (sized(v) ? `${v.width} × ${v.height}` : "unknown")) : null,
    size: arrow((v) => formatBytes(v.size)),
  };
}

/** Why a side's image isn't on screen, or null when it can be (and when it
 *  was never an image: the summary line says what it is). */
export function noPreviewWhy(v: FileVersion): string | null {
  if (v.preview === "tooLarge") return `Too large to preview (${formatBytes(v.size)}).`;
  if (v.preview === "tooManyPixels") return `Too large to preview (${v.width} × ${v.height}).`;
  if (v.preview === "unreadable") return "Its header doesn't say its dimensions, so it isn't shown.";
  if (v.lfs) return "Only its LFS pointer is here, not the file.";
  return null;
}
