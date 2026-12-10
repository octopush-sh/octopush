import { describe, it, expect } from "vitest";
import {
  NO_LINES_WHY,
  READING_GRACE_MS,
  READING_WHY,
  isFolderEntry,
  settleUnshown,
  unshownChanges,
  unshownWhy,
} from "./unshownChanges";
import type { DiffFile } from "./diffParser";
import type { FileChange } from "./types";

const change = (path: string, over: Partial<FileChange> = {}): FileChange =>
  ({ path, status: "modified", staged: false, unstaged: true, conflicted: false, ...over }) as FileChange;
const card = (filePath: string): DiffFile => ({ filePath, changeType: "modified", hunks: [], fileHeader: "" });
const plain = { truncated: false, ignoreWhitespace: false };

describe("unshownChanges (#1407)", () => {
  it("lists the changed files the diff has no card for, in status order", () => {
    const changed = [change("src/components/settings/AccountPane.tsx"), change("src-tauri/src/sync.rs")];
    expect(unshownChanges(changed, [card("src-tauri/src/sync.rs")], plain)).toEqual([
      { path: "src/components/settings/AccountPane.tsx", status: "modified", why: READING_WHY, reading: true },
    ]);
    expect(unshownChanges(changed, changed.map((c) => card(c.path)), plain)).toEqual([]);
  });

  it("leaves out an accepted (staged only) file and a conflicted one, keeps a partly staged one", () => {
    const changed = [
      change("accepted.ts", { staged: true, unstaged: false }),
      change("conflict.ts", { status: "conflicted", conflicted: true }),
      change("partly.ts", { staged: true, unstaged: true }),
      change("untracked.ts", { status: "new" }),
    ];
    expect(unshownChanges(changed, [], plain).map((u) => u.path)).toEqual(["partly.ts", "untracked.ts"]);
  });

  it("counts an untracked folder entry as shown once the diff has a card inside it", () => {
    // Git status lists a new folder as `dir/`; the diff has a card per file in it.
    const changed = [change("newdir/", { status: "new" }), change("other/", { status: "new" })];
    const cards = [card("newdir/a.ts"), card("newdir/b.ts"), card("other-file.ts")];
    expect(unshownChanges(changed, cards, plain).map((u) => u.path)).toEqual(["other/"]);
    // Without the slash it is a file: a card inside "newdir/" doesn't show "newdir".
    expect(unshownChanges([change("newdir")], cards, plain).map((u) => u.path)).toEqual(["newdir"]);
  });

  it("gives a folder entry with no card inside it folder copy, keeping the size cap's", () => {
    // The cap cut the diff before the folder's files, or it holds a nested repository.
    const changed = [change("vendor/", { status: "new" })];
    expect(unshownChanges(changed, [card("src/a.ts")], plain)).toEqual([
      { path: "vendor/", status: "new", why: "A new folder the diff doesn't list file by file." },
    ]);
    expect(unshownChanges(changed, [], { truncated: false, ignoreWhitespace: true })[0].why).toBe(
      "A new folder the diff doesn't list file by file.",
    );
    expect(unshownChanges(changed, [], { truncated: true, ignoreWhitespace: false })[0].why).toMatch(/1 MB limit/);
    expect(isFolderEntry("vendor/")).toBe(true);
    expect(isFolderEntry("vendor")).toBe(false);
  });

  it("says why: the size cap first, then ignored whitespace, else takes its lines as still being read", () => {
    expect(unshownWhy({ truncated: true, ignoreWhitespace: true })).toMatch(/1 MB limit/);
    expect(unshownWhy({ truncated: false, ignoreWhitespace: true })).toMatch(/whitespace is ignored/);
    expect(unshownWhy(plain)).toBe("Reading this file's changes…");
    // Only the no-cause case reads as on its way; a known cause never does.
    expect(unshownChanges([change("a.ts")], [], { truncated: true, ignoreWhitespace: false })[0].reading).toBeUndefined();
    expect(unshownChanges([change("a.ts")], [], { truncated: false, ignoreWhitespace: true })[0].reading).toBeUndefined();
  });
});

describe("settleUnshown (#1470)", () => {
  const reading = { path: "a.ts", status: "modified" as const, why: READING_WHY, reading: true };
  const capped = { path: "big.ts", status: "modified" as const, why: "Past the diff's 1 MB limit, so its lines aren't shown." };

  it("keeps a file reading within the grace, then says plainly it has no lines", () => {
    const since = new Map([["a.ts", 1_000]]);
    expect(settleUnshown([reading, capped], since, 1_000 + READING_GRACE_MS - 1)).toEqual([reading, capped]);
    expect(settleUnshown([reading, capped], since, 1_000 + READING_GRACE_MS)).toEqual([
      { ...reading, reading: false, why: NO_LINES_WHY },
      capped,
    ]);
  });

  it("treats a file with no start yet as just seen", () => {
    expect(settleUnshown([reading], new Map(), 99_999)).toEqual([reading]);
  });
});
