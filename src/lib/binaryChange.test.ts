import { describe, it, expect } from "vitest";
import { parseFullDiff } from "./diffParser";
import { binaryChange, binarySummary, fileFingerprints, noHunksLabel, noPreviewWhy } from "./binaryChange";
import type { FileVersion } from "./ipc";

const one = (...lines: string[]) => parseFullDiff(lines.join("\n") + "\n")[0];

const CHANGED = one("diff --git a/a.png b/a.png", "index 1111111..2222222 100644", "Binary files a/a.png and b/a.png differ");
const ADDED = one("diff --git a/n.png b/n.png", "new file mode 100644", "index 0000000..2222222", "Binary files /dev/null and b/n.png differ");
const DELETED = one("diff --git a/d.png b/d.png", "deleted file mode 100644", "index 1111111..0000000", "Binary files a/d.png and /dev/null differ");
const RENAMED = one(
  "diff --git a/old.png b/new.png", "similarity index 80%", "rename from old.png", "rename to new.png",
  "index 1111111..2222222 100644", "Binary files a/old.png and b/new.png differ",
);

describe("binaryChange", () => {
  it("names the two versions the diff compares; only the working tree's new side is on disk", () => {
    expect(binaryChange(CHANGED, true)).toEqual({
      old: { path: "a.png", id: "1111111", onDisk: false },
      new: { path: "a.png", id: "2222222", onDisk: true },
    });
    expect(binaryChange(CHANGED, false)?.new).toEqual({ path: "a.png", id: "2222222", onDisk: false });
  });
  it("a new file has no old version, a deleted one no new version", () => {
    expect(binaryChange(ADDED, true)).toEqual({ old: null, new: { path: "n.png", id: "2222222", onDisk: true } });
    expect(binaryChange(DELETED, true)).toEqual({ old: { path: "d.png", id: "1111111", onDisk: false }, new: null });
  });
  it("a new file git gave no id (too large to hash) is the file on disk", () => {
    const huge = one("diff --git a/h.bin b/h.bin", "new file mode 100644", "Binary files /dev/null and /dev/null differ");
    expect(binaryChange(huge, true)).toEqual({ old: null, new: { path: "h.bin", id: null, onDisk: true } });
  });
  it("a renamed file's old version is at its old path", () => {
    expect(binaryChange(RENAMED, false)).toEqual({
      old: { path: "old.png", id: "1111111", onDisk: false },
      new: { path: "new.png", id: "2222222", onDisk: false },
    });
  });
  it("is null for text, for a text file that says the words, and for a file with no content change", () => {
    const text = one("diff --git a/a.txt b/a.txt", "index 1..2 100644", "--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-a", "+Binary files a and b differ");
    expect(binaryChange(text, true)).toBeNull();
    expect(binaryChange(one("diff --git a/x.sh b/x.sh", "old mode 100644", "new mode 100755"), true)).toBeNull();
  });
});

describe("a binary with nothing to compare", () => {
  it("in conflict: no pair, whether or not the attributes call it binary", () => {
    for (const lines of [[], ["Binary files /dev/null and /dev/null differ"]]) {
      const file = one("diff --git a/a.png b/a.png", "old mode 0", "new mode 100644", ...lines);
      expect(binaryChange(file, true)).toBeNull();
      expect(noHunksLabel(file).label).toBe("In conflict");
    }
  });
  // The headers libgit2 writes, held to it by `file_version.rs`'s
  // `a_binary_with_the_same_content_has_no_index_line`.
  it("moved, or made executable, with the same content: said, with no pair of the same image", () => {
    const moved = one(
      "diff --git a/old.png b/new.png", "similarity index 100%", "rename from old.png", "rename to new.png",
      "Binary files a/old.png and b/new.png differ",
    );
    expect(binaryChange(moved, false)).toBeNull();
    expect(noHunksLabel(moved)).toEqual({ label: "Renamed", line: "Renamed from old.png. Its content is the same." });
    const mode = one("diff --git a/run.bin b/run.bin", "old mode 100644", "new mode 100755", "Binary files a/run.bin and b/run.bin differ");
    expect(binaryChange(mode, true)).toBeNull();
    expect(noHunksLabel(mode)).toEqual({ label: "Mode changed", line: "Its content is the same: its mode went from 100644 to 100755." });
  });
  it("the same, for one the attributes call binary, whose ids are there", () => {
    const file = one("diff --git a/a.png b/a.png", "old mode 100644", "new mode 100755", "index 1111111..1111111", "Binary files a/a.png and /dev/null differ");
    expect(binaryChange(file, true)).toBeNull();
    expect(noHunksLabel(file).label).toBe("Mode changed");
  });
});

describe("a path git quoted", () => {
  it("is read back: an accent, a macOS screenshot's narrow space", () => {
    const shot = one(
      'diff --git "a/shots/10.11\\342\\200\\257AM.png" "b/shots/10.11\\342\\200\\257AM.png"',
      "index 1111111..2222222 100644",
      'Binary files "a/shots/10.11\\342\\200\\257AM.png" and "b/shots/10.11\\342\\200\\257AM.png" differ',
    );
    expect(shot.filePath).toBe("shots/10.11\u202fAM.png");
    expect(binaryChange(shot, true)?.old?.path).toBe("shots/10.11\u202fAM.png");
    const moved = one(
      'diff --git "a/dise\\303\\261o.png" b/design.png', "similarity index 80%", 'rename from "dise\\303\\261o.png"',
      "rename to design.png", "index 1111111..2222222 100644", 'Binary files "a/dise\\303\\261o.png" and b/design.png differ',
    );
    expect(moved.filePath).toBe("design.png");
    expect(binaryChange(moved, false)?.old?.path).toBe("diseño.png");
  });
});

describe("a file with no hunks that isn't binary", () => {
  it("says why instead of 0 hunks", () => {
    expect(noHunksLabel(one("diff --git a/x.sh b/x.sh", "old mode 100644", "new mode 100755")).label).toBe("Mode changed");
    expect(noHunksLabel(one(
      "diff --git a/a.ts b/b.ts", "old mode 100644", "new mode 100755", "similarity index 100%", "rename from a.ts", "rename to b.ts",
    ))).toEqual({ label: "Renamed", line: "Renamed from a.ts. Its content is the same, and its mode went from 100644 to 100755." });
    expect(noHunksLabel(one("diff --git a/e b/e", "new file mode 100644", "index 0000000..e69de29")).label).toBe("Empty file");
    expect(noHunksLabel({ filePath: "a", changeType: "modified", hunks: [], fileHeader: "" }).label).toBe("No lines");
  });
});

describe("fileFingerprints", () => {
  it("a binary's changes with either version, so a viewed mark can drop", () => {
    const next = one("diff --git a/a.png b/a.png", "index 1111111..3333333 100644", "Binary files a/a.png and b/a.png differ");
    expect(fileFingerprints(CHANGED)).not.toEqual(fileFingerprints(next));
    expect(fileFingerprints(CHANGED)).toHaveLength(1);
  });
});

const version = (v: Partial<FileVersion>): FileVersion => ({
  id: "1", size: 1024, kind: "PNG image", lfs: false, preview: "image", mime: "image/png", width: 10, height: 20, ...v,
});

describe("binarySummary", () => {
  it("shows what differs as old → new, and the rest once", () => {
    expect(binarySummary(version({}), version({ size: 4096, width: 30 }))).toEqual({
      kind: "PNG image", dimensions: "10 × 20 → 30 × 20", size: "1.0 KB → 4.0 KB",
    });
    expect(binarySummary(version({}), version({}))).toEqual({ kind: "PNG image", dimensions: "10 × 20", size: "1.0 KB" });
  });
  it("one side alone, a file that isn't an image, and an LFS pointer", () => {
    const zip = version({ kind: "ZIP archive", preview: "none", mime: null, width: null, height: null });
    expect(binarySummary(null, zip)).toEqual({ kind: "ZIP archive", dimensions: null, size: "1.0 KB" });
    const pointer = version({ lfs: true, preview: "none", width: null, height: null, size: 2048 });
    expect(binarySummary(pointer, version({}))).toEqual({
      kind: "PNG image (LFS pointer) → PNG image", dimensions: "unknown → 10 × 20", size: "2.0 KB → 1.0 KB",
    });
  });
});

describe("noPreviewWhy", () => {
  it("says the size that made it too large", () => {
    expect(noPreviewWhy(version({ preview: "tooLarge", size: 31 * 1024 * 1024 }))).toBe("Too large to preview (31 MB).");
    expect(noPreviewWhy(version({ preview: "tooManyPixels", width: 60000, height: 60000 }))).toBe("Too large to preview (60000 × 60000).");
    expect(noPreviewWhy(version({ preview: "none", lfs: true }))).toMatch(/LFS pointer/);
    expect(noPreviewWhy(version({ preview: "none" }))).toBeNull();
    expect(noPreviewWhy(version({}))).toBeNull();
  });
});
