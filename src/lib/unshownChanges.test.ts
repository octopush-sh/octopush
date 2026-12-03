import { describe, it, expect } from "vitest";
import { unshownChanges, unshownWhy } from "./unshownChanges";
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
      { path: "src/components/settings/AccountPane.tsx", status: "modified", why: unshownWhy(plain) },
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

  it("says why: the size cap first, then ignored whitespace, else a change with no lines", () => {
    expect(unshownWhy({ truncated: true, ignoreWhitespace: true })).toMatch(/1 MB limit/);
    expect(unshownWhy({ truncated: false, ignoreWhitespace: true })).toMatch(/whitespace is ignored/);
    expect(unshownWhy(plain)).toMatch(/binary or mode-only/);
  });
});
